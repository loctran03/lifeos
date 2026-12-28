// Đồng bộ LifeOS qua Firebase (Google Auth + Firestore).
// Mỗi mục (công việc, mục tiêu, giao dịch...) là một document: users/{uid}/items/{kind:id}
// "shadow" = bản đã giao cho Firestore gần nhất. So state với shadow để biết mục nào vừa đổi.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import {
    getAuth, GoogleAuthProvider, signInWithPopup, reauthenticateWithPopup, signOut, onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import {
    initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
    collection, doc, setDoc, updateDoc, deleteDoc, deleteField, FieldPath,
    onSnapshot, getDocsFromServer, waitForPendingWrites, terminate, clearIndexedDbPersistence
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';
import { createCalendar, CALENDAR_SCOPES } from './gcal.js';

const LINK_KEY = 'lifeos_sync';
const METAS = ['user', 'budgetSettings', 'settings'];
// Danh mục đứng trước giao dịch để lúc gộp còn đổi mã danh mục cho giao dịch
const CATEGORY_LISTS = ['expenseCategories', 'incomeCategories'];
const LISTS = [...CATEGORY_LISTS, 'goals', 'tasks', 'habits', 'transactions', 'notes', 'events', 'focusSessions'];
const app = window.LifeOSApp;

// ---------- Hàm thuần: chuyển đổi và so sánh ----------
const clone = v => JSON.parse(JSON.stringify(v));
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const stable = v => Array.isArray(v) ? `[${v.map(stable).join()}]`
    : isObj(v) ? `{${Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join()}}`
    : JSON.stringify(v);

// settings.updatedAt đổi sau mỗi lần lưu nên không đồng bộ
const syncable = state => {
    const { updatedAt, ...settings } = state.settings || {};
    return { ...state, settings };
};
const sameState = (a, b) => stable(syncable(a)) === stable(syncable(b));

function toDocs(state, shadow) {
    state = syncable(state);
    const docs = {};
    for (const name of METAS) docs[`meta:${name}`] = { kind: 'meta', order: 0, data: clone(state[name] || {}) };
    for (const kind of LISTS) {
        const items = state[kind] || [];
        items.forEach(it => { if (!it.id) it.id = 'x_' + crypto.randomUUID(); });
        const ids = items.map(it => `${kind}:${encodeURIComponent(it.id)}`);
        // Mục cũ giữ số thứ tự; mục mới lấy số nằm giữa hai mục cạnh nó.
        const orders = ids.map(id => shadow[id]?.order);
        let nextKnown = null;
        const after = [];
        for (let i = ids.length - 1; i >= 0; i--) {
            after[i] = nextKnown;
            if (orders[i] !== undefined) nextKnown = orders[i];
        }
        ids.forEach((id, i) => {
            if (orders[i] === undefined) {
                const prev = i ? orders[i - 1] : null;
                orders[i] = prev === null ? (after[i] === null ? 0 : after[i] - 1)
                    : (after[i] === null || after[i] <= prev) ? prev + 1 : (prev + after[i]) / 2;
            }
            docs[id] = { kind, order: orders[i], data: clone(items[i]) };
        });
    }
    return docs;
}

function toState(docs) {
    const state = {};
    for (const name of METAS) if (docs[`meta:${name}`]) state[name] = clone(docs[`meta:${name}`].data);
    for (const kind of LISTS) {
        state[kind] = Object.entries(docs).filter(([, d]) => d.kind === kind)
            .sort(([a, x], [b, y]) => x.order - y.order || (a < b ? -1 : 1))
            .map(([, d]) => clone(d.data));
    }
    return app.normalize(state);
}

// Gộp dữ liệu máy này vào dữ liệu trên mạng. Trùng id thì lấy bản trên mạng.
function merge(cloud, local) {
    const renamed = {};
    for (const kind of LISTS) {
        const seen = new Set(cloud[kind].map(x => x.id));
        for (const item of local[kind] || []) {
            if (seen.has(item.id)) continue;
            if (CATEGORY_LISTS.includes(kind)) {
                const twin = cloud[kind].find(c => c.name.toLowerCase() === item.name.toLowerCase());
                if (twin) { renamed[item.id] = twin; continue; }
            }
            const twin = kind === 'transactions' && renamed[item.categoryId];
            cloud[kind].push(twin ? { ...item, categoryId: twin.id, category: twin.name } : item);
        }
    }
    cloud.budgetSettings.monthlyOverrides = {
        ...local.budgetSettings?.monthlyOverrides, ...cloud.budgetSettings.monthlyOverrides
    };
    return cloud;
}

// Trả về từng trường thay đổi, để hai máy sửa hai trường khác nhau không đè nhau.
function diffFields(from, to, path = ['data'], out = []) {
    for (const k of new Set([...Object.keys(from), ...Object.keys(to)])) {
        const p = [...path, k];
        if (!(k in to)) out.push([p, undefined]);
        else if (isObj(from[k]) && isObj(to[k])) diffFields(from[k], to[k], p, out);
        else if (stable(from[k]) !== stable(to[k])) out.push([p, to[k]]);
    }
    return out;
}

// ---------- Trạng thái ----------
let auth, db, user = null, items = null, shadow = null, stopListening = null, ready = false, leaving = false, fresh = false;
let status = 'local', detail = '';

const STATUS = {
    synced: 'Đã đồng bộ', connecting: 'Đang kết nối…', saving: 'Đang lưu lên mạng…',
    offline: 'Mất mạng, sẽ tự lưu sau', relogin: 'Cần đăng nhập lại', error: 'Lỗi đồng bộ'
};

function setStatus(s, d = '') {
    status = s; detail = d;
    app.setSync(s === 'local' ? (app.hasLocalCopy() ? 'synced' : 'pending_init') : s,
        { on: !!user, email: user?.email || '', detail: d });
    renderPanel();
}

const readLink = () => { try { return JSON.parse(localStorage.getItem(LINK_KEY)); } catch { return null; } };
const saveLink = () => {
    try { localStorage.setItem(LINK_KEY, JSON.stringify({ uid: user.uid, shadow })); }
    catch { app.toast('Bộ nhớ trình duyệt đã đầy', 'error'); }
};

function explain(e) {
    if (e?.code === 'permission-denied') return 'Tài khoản này chưa được phép. Kiểm tra email trong quy tắc Firestore.';
    if (e?.code === 'resource-exhausted') return 'Đã hết hạn mức miễn phí hôm nay, dữ liệu sẽ tự lưu lại sau.';
    return e?.message || String(e);
}
function fail(e) {
    if (leaving) return;
    console.error('LifeOS sync:', e);
    setStatus(e?.code === 'unavailable' ? 'offline' : 'error', explain(e));
}

// ---------- Ghi lên ----------
function push() {
    if (!ready) return;               // chưa sẵn sàng: shadow giữ nguyên nên lần kết nối sau vẫn so ra
    const next = toDocs(app.getState(), shadow);
    const jobs = [];
    for (const id in next) {
        const ref = doc(items, id);
        if (!shadow[id]) { jobs.push(setDoc(ref, next[id])); continue; }
        const changes = diffFields(shadow[id].data, next[id].data);
        if (changes.length) {
            const args = changes.flatMap(([p, v]) => [new FieldPath(...p), v === undefined ? deleteField() : v]);
            // not-found = máy khác đã xoá mục này: giữ nguyên việc xoá
            jobs.push(updateDoc(ref, ...args).catch(e => { if (e?.code !== 'not-found') throw e; }));
        }
    }
    for (const id in shadow) if (!next[id]) jobs.push(deleteDoc(doc(items, id)));
    shadow = next;
    saveLink();
    if (jobs.length) {
        setStatus(navigator.onLine ? 'saving' : 'offline');
        Promise.all(jobs).catch(fail);
    }
    calendar.push();
}

// ---------- Nhận về ----------
function readDocs(snap) {
    const docs = {};
    snap.forEach(d => { docs[d.id] = d.data(); });
    return docs;
}

function listen() {
    stopListening = onSnapshot(items, { includeMetadataChanges: true }, snap => {
        // Bản lấy từ bộ nhớ đệm có thể thiếu: không bao giờ dùng để thay dữ liệu đang có.
        if (snap.metadata.fromCache) {
            fresh = false;
            if (!navigator.onLine) setStatus('offline');
            else if (status === 'synced') setStatus('connecting');
            return;
        }
        const docs = readDocs(snap);
        shadow = docs;
        const incoming = toState(docs);
        if (!sameState(incoming, app.getState())) app.replaceState(incoming);
        saveLink();
        setStatus(snap.metadata.hasPendingWrites ? 'saving' : 'synced');
        fresh = true;
        calendar.resume();
    }, fail);
}

// ---------- Đăng nhập ----------
async function start(u) {
    user = u;
    items = collection(db, 'users', u.uid, 'items');
    setStatus('connecting');
    const link = readLink();

    // Bản lưu trên máy bị mất thì không tin shadow cũ, tránh hiểu nhầm là đã xoá hết dữ liệu trên mạng.
    if (link?.uid === u.uid && link.shadow && app.hasLocalCopy()) {
        shadow = link.shadow;
        ready = true;
        push();
        listen();
        return;
    }

    const cloud = readDocs(await getDocsFromServer(items));
    if (user !== u) return;
    if (!Object.keys(cloud).length) {
        if (app.hasUserData()) {
            const pick = await choose('Bật đồng bộ lần đầu', 'Chưa có dữ liệu nào trên mạng. Bạn muốn bắt đầu từ đâu?',
                [['keep', 'Đưa dữ liệu trên máy này lên'], ['empty', 'Bắt đầu trống (bỏ dữ liệu trên máy này)']], true);
            if (user !== u) return;
            if (!pick) return signOut(auth);
            if (pick === 'empty') { app.backup('Trước khi bật đồng bộ'); app.replaceState(app.emptyState()); }
        } else if (!app.hasLocalCopy()) app.replaceState(app.emptyState());
    } else {
        let next = toState(cloud);
        if (app.hasUserData() && !sameState(next, app.getState())) {
            const pick = await choose('Máy này đang có dữ liệu riêng',
                'Tài khoản của bạn cũng đã có dữ liệu trên mạng. Mục nào trùng nhau thì lấy bản trên mạng.',
                [['merge', 'Gộp cả hai'], ['cloud', 'Chỉ dùng dữ liệu trên mạng (bỏ dữ liệu máy này)']], true);
            if (user !== u) return;
            if (!pick) return signOut(auth);
            app.backup('Trước khi bật đồng bộ');
            if (pick === 'merge') next = merge(next, clone(app.getState()));
        }
        app.replaceState(next);
    }
    shadow = cloud;
    ready = true;
    push();
    listen();
}

function stop() {
    stopListening?.();
    stopListening = null; ready = false; fresh = false; user = null; items = null; shadow = null;
}

async function login() {
    try {
        await signInWithPopup(auth, new GoogleAuthProvider());
    } catch (e) {
        if (['auth/popup-closed-by-user', 'auth/cancelled-popup-request'].includes(e.code)) return;
        const msg = {
            'auth/popup-blocked': 'Trình duyệt chặn cửa sổ đăng nhập. Hãy cho phép popup rồi thử lại.',
            'auth/unauthorized-domain': 'Địa chỉ web này chưa nằm trong Authorized domains của Firebase.',
            'auth/operation-not-allowed': 'Chưa bật đăng nhập Google trong Firebase.',
            'auth/network-request-failed': 'Không có mạng, chưa đăng nhập được.'
        }[e.code] || explain(e);
        app.toast(msg, 'error');
    }
}

// Xin thêm quyền lịch cho đúng tài khoản đang đăng nhập. Trả về quyền tạm khoảng 1 giờ.
async function requestCalendarToken() {
    const provider = new GoogleAuthProvider();
    CALENDAR_SCOPES.forEach(s => provider.addScope(s));
    provider.setCustomParameters({ login_hint: user.email });
    try {
        const result = await reauthenticateWithPopup(auth.currentUser, provider);
        return GoogleAuthProvider.credentialFromResult(result)?.accessToken;
    } catch (e) {
        if (['auth/popup-closed-by-user', 'auth/cancelled-popup-request'].includes(e.code)) return null;
        throw new Error({
            'auth/popup-blocked': 'Trình duyệt chặn cửa sổ Google. Hãy cho phép popup rồi thử lại.',
            'auth/user-mismatch': `Hãy chọn đúng tài khoản ${user.email}.`,
            'auth/network-request-failed': 'Không có mạng, chưa nối được lịch.'
        }[e.code] || explain(e));
    }
}
const calendar = createCalendar({ app, requestToken: requestCalendarToken, getUser: () => user, isFresh: () => fresh });

async function logout() {
    const linked = ready;
    if (linked) {
        const saved = await Promise.race([
            waitForPendingWrites(db).then(() => true, () => false),
            new Promise(r => setTimeout(() => r(false), 4000))
        ]);
        const pick = await choose('Đăng xuất khỏi máy này?', saved
            ? 'Dữ liệu trên mạng vẫn còn nguyên. Bản lưu và các bản sao dự phòng trên máy này sẽ được xoá.'
            : 'Còn thay đổi CHƯA lưu lên mạng. Đăng xuất bây giờ sẽ mất các thay đổi đó.',
            [['out', saved ? 'Đăng xuất' : 'Vẫn đăng xuất, chấp nhận mất']], !saved);
        if (!pick) return;
    }
    leaving = true;
    stop();
    await signOut(auth);
    if (linked) {
        localStorage.removeItem(LINK_KEY);
        calendar.forget();
        app.localKeys.forEach(k => localStorage.removeItem(k));
        try { await terminate(db); await clearIndexedDbPersistence(db); } catch (e) { console.warn(e); }
    }
    location.reload();
}

// ---------- Giao diện ----------
function choose(title, message, options, offerExport = false) {
    return new Promise(resolve => {
        const wrap = document.createElement('div');
        wrap.className = 'fixed inset-0 z-[65] flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4';
        wrap.innerHTML = `<div role="dialog" aria-modal="true" class="bg-white dark:bg-[#1E293B] border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl w-full max-w-sm p-6 animate-view">
            <h3 class="text-base font-bold text-slate-900 dark:text-white mb-2"></h3>
            <p class="text-sm text-slate-500 dark:text-slate-400 mb-5 leading-relaxed"></p>
            <div class="space-y-2"></div></div>`;
        wrap.querySelector('h3').textContent = title;
        wrap.querySelector('p').textContent = message;
        const box = wrap.querySelector('.space-y-2');
        const add = (label, cls, fn) => {
            const b = document.createElement('button');
            b.className = `w-full px-4 py-2.5 rounded-xl text-sm font-semibold ${cls}`;
            b.textContent = label;
            b.onclick = fn;
            box.append(b);
        };
        const done = v => { wrap.remove(); resolve(v); };
        const plain = 'text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800';
        options.forEach(([value, label], i) =>
            add(label, i ? plain : 'bg-indigo-600 hover:bg-indigo-700 text-white', () => done(value)));
        if (offerExport) add('Xuất file JSON dự phòng trước', plain, () => app.exportJSON());
        add('Huỷ', 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800', () => done(null));
        document.body.append(wrap);
        box.querySelector('button').focus();
    });
}

function renderPanel() {
    calendar.renderPanel();
    const el = document.getElementById('sync-panel');
    if (!el) return;
    const btn = 'w-full px-4 py-2.5 rounded-xl text-sm font-semibold';
    el.innerHTML = '<p class="text-sm text-slate-600 dark:text-slate-300"></p>';
    const text = el.querySelector('p:last-child');
    if (!auth) { text.textContent = 'Đồng bộ chưa bật: trang này chưa có cấu hình Firebase. Dữ liệu chỉ lưu trên trình duyệt này.'; return; }
    const b = document.createElement('button');
    if (user) {
        text.textContent = `${user.email} · ${STATUS[status]}${detail ? '. ' + detail : ''}`;
        b.className = `${btn} border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300`;
        b.textContent = 'Đăng xuất';
        b.onclick = logout;
    } else {
        text.textContent = 'Đăng nhập cùng một tài khoản Google trên mọi máy để dùng chung dữ liệu.';
        b.className = `${btn} bg-indigo-600 hover:bg-indigo-700 text-white`;
        b.textContent = 'Đăng nhập bằng Google';
        b.onclick = login;
    }
    if (status === 'error') {
        const retry = document.createElement('button');
        retry.className = `${btn} bg-indigo-600 hover:bg-indigo-700 text-white`;
        retry.textContent = 'Thử lại';
        retry.onclick = () => location.reload();
        el.append(retry);
    }
    el.append(b);
}

// ---------- Khởi động ----------
window.lifeosSync = { push, renderPanel, isOn: () => ready, calendar };

if (window.LIFEOS_FIREBASE) {
    const fb = initializeApp(window.LIFEOS_FIREBASE);
    db = initializeFirestore(fb, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
    auth = getAuth(fb);
    setStatus('connecting');
    onAuthStateChanged(auth, u => {
        if (leaving) return;
        stop();
        if (u) start(u).catch(fail);
        else setStatus(readLink() ? 'relogin' : 'local');
    });
    window.addEventListener('offline', () => user && setStatus('offline'));
    window.addEventListener('online', () => {
        if (!user) return;
        if (ready) setStatus('connecting');
        else start(user).catch(fail);
    });
    // Tab khác vừa đăng xuất: tải lại để không giữ dữ liệu trên màn hình.
    window.addEventListener('storage', e => { if (e.key === LINK_KEY && e.newValue === null && !leaving) location.reload(); });
} else {
    renderPanel();
}
