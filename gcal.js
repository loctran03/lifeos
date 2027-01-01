// Nối LifeOS với Google Calendar.
// Chiều đi: việc có ngày và hạn mục tiêu -> lịch riêng "LifeOS". Chỉ đụng tới sự kiện do LifeOS tạo.
// Chiều về: lịch hẹn ở các lịch khác -> chỉ để xem trong tab Tập trung & Lịch, không lưu lại.
const API = 'https://www.googleapis.com/calendar/v3';
const AUTH = 'https://www.googleapis.com/auth/calendar.';
export const CALENDAR_SCOPES = ['app.created', 'events.readonly', 'calendarlist.readonly'].map(s => AUTH + s);

const LINK_KEY = 'lifeos_gcal';           // máy này đã bật nối lịch
const TOKEN_KEY = 'lifeos_gcal_token';    // quyền tạm, mất khi đóng thẻ
const MARK = '[lifeos-sync]';
const TOKEN_LIFE = 55 * 60e3;             // Google cấp khoảng 1 giờ, dừng sớm một chút
const FRESH = 5 * 60e3;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const pad = n => String(n).padStart(2, '0');
const isDay = s => /^\d{4}-\d\d-\d\d$/.test(s || '');
const isTime = s => /^\d\d:\d\d$/.test(s || '');
const read = (store, key) => { try { return JSON.parse(store.getItem(key)); } catch { return null; } };

function addDays(day, n) {
    const d = new Date(day + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}
function addMinutes(stamp, n) {
    return new Date(Date.parse(stamp + ':00Z') + n * 60e3).toISOString().slice(0, 16);
}
function hash(text) {
    let a = 0xdeadbeef, b = 0x41c6ce57;
    for (const ch of text) {
        a = Math.imul(a ^ ch.codePointAt(0), 2654435761);
        b = Math.imul(b ^ ch.codePointAt(0), 1597334677);
    }
    return (a >>> 0).toString(16) + (b >>> 0).toString(16);
}
// Mã sự kiện suy ra từ mã của mục, nên hai máy cùng đẩy cũng không tạo trùng. Google chỉ nhận 0-9 a-v.
const eventId = (kind, id) => 'lifeos' + kind + [...new TextEncoder().encode(String(id))]
    .map(b => b.toString(16).padStart(2, '0')).join('');

// ---------- Hàm thuần: LifeOS -> sự kiện ----------
function taskSpan(t) {
    const days = [t.startDate, t.dueDate].filter(isDay).sort();
    if (!days.length) return null;
    const first = days[0], last = days.at(-1);
    const from = isTime(t.startTime) && t.startTime, to = isTime(t.endTime) && t.endTime;
    if (from && to && `${last}T${to}` > `${first}T${from}`) return { start: `${first}T${from}`, end: `${last}T${to}` };
    if (first === last && from) return { start: `${first}T${from}`, end: addMinutes(`${first}T${from}`, 60) };
    if (first === last && to) return { start: addMinutes(`${first}T${to}`, -30), end: `${first}T${to}` };
    return { start: first, end: addDays(last, 1) };   // Google tính ngày kết thúc là ngày kế tiếp
}

export function toEvents(state) {
    const out = new Map();
    const goals = new Map((state.goals || []).map(g => [g.id, g]));
    const add = (id, title, span, done, lines, paused = false) => {
        const timed = span.start.length > 10;
        const ev = {
            summary: (done ? '✓ ' : paused ? '⏸ ' : '') + (title || 'Không tên'),
            description: [...lines.filter(Boolean), 'Sửa mục này trong LifeOS.'].join('\n').slice(0, 4000),
            ...span,
            transparency: timed && !done && !paused ? 'opaque' : 'transparent',
            remind: done || paused ? 'none' : timed ? 'timed' : 'day'
        };
        out.set(id, { ...ev, hash: hash(JSON.stringify(ev)) });
    };
    for (const t of state.tasks || []) {
        const span = taskSpan(t);
        if (!span) continue;
        const goal = goals.get(t.goalId);
        add(eventId('t', t.id), t.title, span, t.status === 'done',
            [t.note, goal && `Mục tiêu: ${goal.title}`, t.tag && `Nhãn: ${t.tag}`], t.status === 'paused');
    }
    for (const g of state.goals || []) {
        if (!isDay(g.deadline)) continue;
        add(eventId('g', g.id), `Hạn mục tiêu: ${g.title}`, { start: g.deadline, end: addDays(g.deadline, 1) }, false, []);
    }
    return out;
}

const REMINDERS = {
    none: [],
    timed: [{ method: 'popup', minutes: 30 }],
    day: [{ method: 'popup', minutes: 240 }]          // 20:00 tối hôm trước
};
function toBody(ev, timeZone, { patch = false, remind = true } = {}) {
    const point = v => v.length > 10
        ? { dateTime: v + ':00', timeZone, ...(patch && { date: null }) }
        : { date: v, ...(patch && { dateTime: null, timeZone: null }) };
    return {
        summary: ev.summary, description: ev.description, transparency: ev.transparency,
        start: point(ev.start), end: point(ev.end),
        extendedProperties: { private: { lifeos: '1', hash: ev.hash, remind: ev.remind } },
        // Chỉ đặt lại nhắc nhở khi loại việc đổi, để giữ nhắc nhở người dùng tự chỉnh trên Google
        ...(remind && { reminders: { useDefault: false, overrides: REMINDERS[ev.remind] } })
    };
}
const stamp = p => p?.date || (p?.dateTime || '').slice(0, 16);

// ---------- Hàm thuần: sự kiện -> dòng để xem ----------
function toRow(ev, cal) {
    const start = stamp(ev.start), end = stamp(ev.end);
    const timed = start.length > 10;
    const from = start.slice(0, 10);
    let to = end.slice(0, 10) || from;
    if (to > from && (!timed || end.endsWith('T00:00'))) to = addDays(to, -1);
    return {
        id: cal.id + ev.id, title: ev.summary || '(Không có tiêu đề)', from, to,
        time: timed ? `${start.slice(11)} – ${end.slice(11)}` : 'Cả ngày',
        calendar: cal.summaryOverride || cal.summary || '',
        link: /^https:\/\/(www|calendar)\.google\.com\//.test(ev.htmlLink || '') ? ev.htmlLink : ''
    };
}

// ---------- Kết nối ----------
export function createCalendar({ app, requestToken, getUser, isFresh }) {
    let token = null, status = 'off', detail = '', expiry = null;
    let own = null, others = [];
    let finding = null, running = null, again = false, lastPushed = null, timer = null;
    const months = new Map();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Ho_Chi_Minh';

    const linked = () => { const l = read(localStorage, LINK_KEY); return !!l && l.uid === getUser()?.uid; };
    const active = () => !!token && !!getUser();

    function setStatus(s, d = '') {
        if (s === status && d === detail) return;
        const before = needsConnect();
        status = s; detail = d;
        renderPanel();
        if (needsConnect() !== before) app.refreshCalendar?.();
    }
    function dropToken() {
        token = null;
        clearTimeout(expiry);
        sessionStorage.removeItem(TOKEN_KEY);
    }
    function useToken(t) {
        token = t;
        clearTimeout(expiry);
        expiry = setTimeout(() => { dropToken(); setStatus('expired'); }, Math.max(0, t.until - Date.now()));
    }
    function fail(e) {
        if (e.kind === 'expired') { dropToken(); return setStatus('expired'); }
        if (e.kind === 'offline') return setStatus('offline');
        console.error('LifeOS calendar:', e);
        if (e.kind === 'scope') { dropToken(); return setStatus('error', 'Chưa đủ quyền. Hãy nối lại và tích chọn mọi ô về lịch.'); }
        setStatus('error', e.message);
    }

    async function call(method, path, { query = {}, body } = {}) {
        const url = API + path + (Object.keys(query).length ? '?' + new URLSearchParams(query) : '');
        for (let tries = 0; ; tries++) {
            if (!token) throw Object.assign(new Error('Hết quyền'), { kind: 'expired' });
            let res;
            try {
                res = await fetch(url, {
                    method, body: body && JSON.stringify(body),
                    headers: { Authorization: 'Bearer ' + token.value, ...(body && { 'Content-Type': 'application/json' }) }
                });
            } catch (e) { throw Object.assign(new Error('Mất mạng'), { kind: 'offline' }); }
            if (res.status === 204) return null;
            const data = await res.json().catch(() => ({}));
            if (res.ok) return data;
            const reason = data.error?.errors?.[0]?.reason || '';
            const busy = res.status === 429 || res.status >= 500 || /rateLimitExceeded/i.test(reason);
            if (busy && tries < 4) { await sleep(500 * 2 ** tries + Math.random() * 300); continue; }
            const kind = res.status === 401 ? 'expired'
                : res.status === 403 && /insufficient/i.test(reason + data.error?.status + data.error?.message) ? 'scope' : 'api';
            throw Object.assign(new Error(data.error?.message || `Google trả lỗi ${res.status}`), { kind, status: res.status });
        }
    }
    async function list(path, query) {
        const items = [];
        let pageToken;
        do {
            const page = await call('GET', path, { query: { ...query, ...(pageToken && { pageToken }) } });
            items.push(...(page.items || []));
            pageToken = page.nextPageToken;
        } while (pageToken);
        return items;
    }
    const events = id => `/calendars/${encodeURIComponent(id)}/events`;

    // Hai chỗ cùng gọi một lúc thì dùng chung một lượt, để không tạo hai lịch "LifeOS"
    const findCalendars = () => finding ??= loadCalendars().finally(() => { finding = null; });
    async function loadCalendars() {
        const all = await list('/users/me/calendarList', { maxResults: 250, showHidden: true });
        own = all.find(c => c.accessRole === 'owner' && (c.description || '').includes(MARK));
        if (!own) {
            own = await call('POST', '/calendars', { body: {
                summary: 'LifeOS', timeZone: zone,
                description: `Việc và hạn mục tiêu lấy từ LifeOS. Hãy sửa trong LifeOS, đừng xoá dòng này. ${MARK}`
            } });
            all.push({ ...own, selected: true });
        }
        others = all.filter(c => c.selected && !c.hidden);
    }

    async function pushOnce() {
        const want = toEvents(app.getState());
        const key = [...want].map(([id, e]) => id + e.hash).join();
        if (key === lastPushed) return;
        setStatus('syncing');
        if (!own) await findCalendars();
        const timeZone = own.timeZone || zone;
        const have = new Map((await list(events(own.id), {
            maxResults: 2500, privateExtendedProperty: 'lifeos=1', timeZone
        })).map(e => [e.id, e]));
        for (const [id, ev] of want) {
            const old = have.get(id);
            if (!old) {
                try { await call('POST', events(own.id), { body: { id, ...toBody(ev, timeZone) } }); }
                catch (e) {
                    if (e.status !== 409) throw e;
                    // Mã đã dùng cho sự kiện vừa xoá: dựng lại chính sự kiện đó
                    await call('PATCH', `${events(own.id)}/${id}`, { body: { status: 'confirmed', ...toBody(ev, timeZone, { patch: true }) } });
                }
                continue;
            }
            const props = old.extendedProperties?.private || {};
            if (props.hash === ev.hash && old.summary === ev.summary
                && stamp(old.start) === ev.start && stamp(old.end) === ev.end) continue;
            await call('PATCH', `${events(own.id)}/${id}`, { body: toBody(ev, timeZone, { patch: true, remind: props.remind !== ev.remind }) });
        }
        for (const id of have.keys()) {
            if (want.has(id)) continue;
            try { await call('DELETE', `${events(own.id)}/${id}`); }
            catch (e) { if (![404, 410].includes(e.status)) throw e; }
        }
        lastPushed = key;
    }

    // Chỉ đẩy khi dữ liệu trên máy đã khớp với bản trên mạng, tránh máy cũ xoá nhầm sự kiện mới.
    async function run() {
        try {
            do {
                again = false;
                try { await pushOnce(); }
                catch (e) {
                    if (e.status !== 404 || !own) throw e;
                    own = null; lastPushed = null;      // lịch LifeOS vừa bị xoá trên Google: tạo lại
                    await pushOnce();
                }
            } while (again && active() && isFresh());
            if (active()) setStatus('on');
        } catch (e) { fail(e); }
        finally { running = null; }
    }
    function push(delay = 2500) {
        if (!active() || !isFresh()) return;
        if (running) { again = true; return; }
        clearTimeout(timer);
        timer = setTimeout(() => { if (active() && isFresh() && !running) running = run(); }, delay);
    }

    // ---------- Xem lịch hẹn ----------
    async function show(year, month) {
        if (!active()) return;
        const key = `${year}-${pad(month + 1)}`;
        const old = months.get(key);
        if (old && (old.loading || Date.now() - old.at < FRESH)) return;
        const entry = { rows: old?.rows || [], at: Date.now(), loading: true };
        months.set(key, entry);
        try {
            while (running) await running;               // chờ xong bước tìm hoặc tạo lịch LifeOS
            if (!own) await findCalendars();
            const query = {
                singleEvents: true, orderBy: 'startTime', maxResults: 2500, timeZone: zone,
                timeMin: new Date(year, month, 1).toISOString(), timeMax: new Date(year, month + 1, 1).toISOString()
            };
            const parts = await Promise.all(others.map(async cal => {
                try { return (await list(events(cal.id), query)).filter(keep).map(e => toRow(e, cal)); }
                catch (e) { if (e.status === 404 || e.status === 403 && e.kind === 'api') return []; throw e; }
            }));
            const rows = parts.flat().sort((a, b) => (a.from + a.time < b.from + b.time ? -1 : 1));
            const changed = JSON.stringify(rows) !== JSON.stringify(entry.rows);
            entry.rows = rows;
            if (changed) app.refreshCalendar?.();
        } catch (e) { fail(e); }
        finally { entry.loading = false; }
    }
    const keep = e => e.status !== 'cancelled' && !e.extendedProperties?.private?.lifeos
        && e.eventType !== 'workingLocation'
        && !e.attendees?.some(a => a.self && a.responseStatus === 'declined');
    const on = day => (months.get(day.slice(0, 7))?.rows || []).filter(r => r.from <= day && day <= r.to);

    // ---------- Nút bấm ----------
    async function connect() {
        let value;
        try { value = await requestToken(); }            // mở cửa sổ Google, phải gọi ngay trong lúc bấm nút
        catch (e) { if (e.message) app.toast(e.message, 'error'); return; }
        const user = getUser();
        if (!value || !user) return;
        const t = { uid: user.uid, value, until: Date.now() + TOKEN_LIFE };
        sessionStorage.setItem(TOKEN_KEY, JSON.stringify(t));
        localStorage.setItem(LINK_KEY, JSON.stringify({ uid: user.uid }));
        own = null; lastPushed = null; months.clear();
        useToken(t);
        setStatus('syncing');
        push(0);
    }
    function forget() {
        dropToken();
        clearTimeout(timer);
        localStorage.removeItem(LINK_KEY);
        own = null; others = []; lastPushed = null; months.clear();
    }
    function disconnect() {
        forget();
        setStatus('off');
        app.toast('Đã ngắt nối lịch trên máy này. Lịch "LifeOS" trên Google vẫn còn.', 'info');
    }
    // Gọi khi đăng nhập xong hoặc dữ liệu đổi
    function resume() {
        const user = getUser();
        if (!user) { dropToken(); return setStatus('off'); }
        if (!token) {
            const t = read(sessionStorage, TOKEN_KEY);
            if (linked() && t?.uid === user.uid && t.until > Date.now()) { useToken(t); setStatus('syncing'); }
            else if (status === 'off' && linked()) setStatus('expired');
        }
        push();
    }

    const TEXT = {
        off: 'Đẩy việc và hạn mục tiêu sang Google Calendar, đồng thời xem lịch hẹn ngay trong LifeOS.',
        on: 'Đã nối Google Calendar. Việc và hạn mục tiêu nằm ở lịch "LifeOS".',
        syncing: 'Đang cập nhật Google Calendar…',
        offline: 'Mất mạng, lịch sẽ cập nhật khi có mạng lại.',
        expired: 'Quyền vào lịch đã hết hạn. Bấm nối lại để cập nhật tiếp.',
        error: 'Lỗi nối lịch.'
    };
    const needsConnect = () => ['off', 'expired', 'error'].includes(status);

    function renderPanel() {
        const el = document.getElementById('gcal-panel');
        if (!el) return;
        el.classList.toggle('hidden', !getUser());
        el.innerHTML = '<p class="text-sm text-slate-600 dark:text-slate-300"></p>';
        el.firstChild.textContent = TEXT[status] + (detail ? ' ' + detail : '');
        const add = (label, cls, fn) => {
            const b = document.createElement('button');
            b.className = `w-full px-4 py-2.5 rounded-xl text-sm font-semibold ${cls}`;
            b.textContent = label; b.onclick = fn; el.append(b);
        };
        if (needsConnect()) add(status === 'off' ? 'Kết nối Google Calendar' : 'Nối lại lịch', 'bg-indigo-600 hover:bg-indigo-700 text-white', connect);
        if (status !== 'off') add('Ngắt nối lịch', 'border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300', disconnect);
    }

    return { connect, disconnect, forget, resume, push, show, on, renderPanel, needsConnect,
        status: () => status, available: () => !!getUser() };
}
