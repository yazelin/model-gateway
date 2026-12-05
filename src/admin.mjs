// 管理頁：登入、session cookie、CSRF、各頁路由。HTML 在伺服器端組好，所有值都跳脫。
import { makeTrustMatcher } from './cidr.mjs';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { layout, esc, CSP, SERIES_COLORS } from './views/layout.mjs';
import * as V from './views/pages.mjs';

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1 };
const SESSION_MS = 24 * 3600e3; // 沒勾「記住我」：1 天
const REMEMBER_MS = 30 * 86400e3; // 勾了：30 天
const FAIL_LIMIT = 10;
const FAIL_WINDOW_MS = 10 * 60e3;
const MAX_FORM = 64 * 1024;
const GLOBAL_FAIL_LIMIT = 100; // 全站 10 分鐘內失敗上限（最後防線）
const MAX_SCRYPT = 4; // 同時比對密碼的上限
const MAX_TRACKED_IPS = 10000;

// 雜湊格式：scrypt$<salt base64>$<hash base64>
export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = await scrypt(String(pw), salt, 64, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${h.toString('base64')}`;
}

export async function verifyPassword(pw, stored) {
  const m = /^scrypt\$([A-Za-z0-9+/]+=*)\$([A-Za-z0-9+/]+=*)$/.exec(stored ?? '');
  if (!m) return false;
  const want = Buffer.from(m[2], 'base64');
  const got = await scrypt(String(pw), Buffer.from(m[1], 'base64'), want.length, SCRYPT);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

const hmac = (secret, s) => crypto.createHmac('sha256', secret).update(s).digest('base64url');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export function createAdmin({ config, db, pool, now = Date.now }) {
  const base = config.publicPrefix ?? '';
  const secret = config.admin?.sessionSecret ?? '';
  const tz = config.tz ?? 'Asia/Taipei';
  const cookiePath = `${base}/admin`;
  const secure = base !== '';
  const fails = new Map(); // IP → [{ t }]（含尚在比對中的暫記失敗）
  let globalFails = []; // 全站的暫記／失敗紀錄 [{ t }]
  let scrypting = 0;
  const isTrusted = makeTrustMatcher(config.trustedProxies ?? ['127.0.0.1', '::1']);
  const norm = (a) => String(a ?? '?').replace(/^::ffff:/, '');

  const headers = (extra = {}) => ({ 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', ...extra });
  const html = (res, status, body) => {
    res.writeHead(status, headers({ 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP, 'content-length': Buffer.byteLength(body) }));
    res.end(body);
  };
  const redirect = (res, to, extra = {}) => { res.writeHead(302, headers({ location: base + to, ...extra })); res.end(); };
  const cookieAttrs = `Path=${cookiePath}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

  // cookie 內容：<時間>.<sid>.<簽章>。session 存在資料庫（只存 sid 的雜湊與到期時間），重啟後仍有效
  function newSession(ttl) {
    const t = now(), ts = String(t), sid = crypto.randomBytes(12).toString('base64url');
    db.sessions.purge(t);
    db.sessions.create(sid, t + ttl);
    return `${ts}.${sid}.${hmac(secret, `${ts}.${sid}`)}`;
  }
  function readSession(req) {
    if (!secret) return null;
    const m = /(?:^|;\s*)mg_session=([^;]+)/.exec(req.headers.cookie ?? '');
    const parts = m?.[1].split('.');
    if (!parts || parts.length !== 3) return null;
    const [ts, sid, sig] = parts;
    if (!safeEq(sig, hmac(secret, `${ts}.${sid}`))) return null;
    const t = now(), age = t - Number(ts);
    const exp = db.sessions.expiresAt(sid);
    if (!(age >= 0 && age < REMEMBER_MS) || exp === null || exp <= t) { db.sessions.delete(sid); return null; }
    return { sid, csrf: hmac(secret, 'csrf.' + sid) };
  }

  // 回傳表單物件；太大回 null（呼叫端要用 tooBig 回 413 並斷線）
  function readForm(req) {
    return new Promise((resolve) => {
      const chunks = []; let size = 0, done = false;
      const fin = (v) => { if (!done) { done = true; resolve(v); } };
      req.on('data', (c) => { size += c.length; if (size > MAX_FORM) fin(null); else if (!done) chunks.push(c); });
      req.on('end', () => fin(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))));
      req.on('error', () => fin(null));
      req.on('close', () => fin(null));
    });
  }
  function tooBig(req, res) {
    res.writeHead(413, headers({ 'content-type': 'text/plain; charset=utf-8', connection: 'close' }));
    res.end('表單太大');
    res.on('finish', () => req.destroy());
  }

  // 只有來自受信任代理的連線才採用 X-Real-IP，否則用連線對端位址
  function ipOf(req) {
    const peer = norm(req.socket.remoteAddress);
    if (isTrusted(peer)) {
      const x = req.headers['x-real-ip'];
      if (typeof x === 'string' && x.length <= 64 && x.trim()) return norm(x.trim());
    }
    return peer;
  }
  const prune = (list) => { const t = now(); return list.filter((x) => t - x.t < FAIL_WINDOW_MS); };
  function recentFails(ip) {
    const l = prune(fails.get(ip) ?? []);
    if (l.length) fails.set(ip, l); else fails.delete(ip);
    return l;
  }
  function pruneAll() {
    for (const ip of [...fails.keys()]) recentFails(ip);
    globalFails = prune(globalFails);
  }

  async function login(req, res) {
    const page = (status, error) => html(res, status, layout({ base, title: '登入', body: V.loginPage({ base, error }) }));
    const f = await readForm(req);
    if (!f) return tooBig(req, res);
    const ip = ipOf(req);
    pruneAll();
    if (scrypting >= MAX_SCRYPT || recentFails(ip).length >= FAIL_LIMIT || globalFails.length >= GLOBAL_FAIL_LIMIT) {
      return page(429, '嘗試次數太多，請稍後再試');
    }
    // 先同步記一筆暫記失敗，再去比對密碼；成功時才拿掉，否則並行請求會繞過計數
    const mark = { t: now() };
    if (!fails.has(ip) && fails.size >= MAX_TRACKED_IPS) fails.delete(fails.keys().next().value);
    fails.set(ip, [...(fails.get(ip) ?? []), mark]);
    globalFails.push(mark);
    scrypting++;
    let ok = false;
    try {
      const a = config.admin ?? {};
      const userOk = safeEq(f.user ?? '', a.user ?? '');
      const passOk = await verifyPassword(f.password ?? '', a.passwordHash); // 帳號錯也照樣算，避免時間差
      ok = userOk && passOk && !!secret;
    } finally { scrypting--; }
    if (!ok) return page(401, '帳號或密碼錯誤');
    const l = (fails.get(ip) ?? []).filter((x) => x !== mark);
    if (l.length) fails.set(ip, l); else fails.delete(ip);
    globalFails = globalFails.filter((x) => x !== mark);
    const ttl = f.remember === 'on' ? REMEMBER_MS : SESSION_MS;
    return redirect(res, '/admin', { 'set-cookie': `mg_session=${newSession(ttl)}; ${cookieAttrs}; Max-Age=${ttl / 1000}` });
  }

  const keyMap = () => new Map(db.keys.list().map((k) => [k.id, k]));
  const labels = () => new Map((config.accounts ?? []).filter((a) => a.label).map((a) => [a.name, a.label]));
  const colors = () => new Map((config.accounts ?? []).map((a, i) => [a.name, `s${i % SERIES_COLORS.length}`]));
  const thresholds = () => ({ ...config.thresholds, ...(db.settings.get('thresholds') || {}) });

  function dayStart(t) {
    const d = new Date(t);
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    const asUtc = Date.parse(p + 'T00:00:00Z');
    const off = Date.parse(new Date(t).toLocaleString('en-US', { timeZone: 'UTC' })) - Date.parse(new Date(t).toLocaleString('en-US', { timeZone: tz }));
    return asUtc + off;
  }

  function todayUsage() {
    const names = new Map(db.keys.list().map((k) => [k.id, k]));
    return db.requests.countByKeySince(dayStart(now())).map(({ key_id: id, count }) => ({ id, name: names.get(id)?.name ?? `#${id}`, class: names.get(id)?.class ?? '', count }));
  }

  // 總覽的統計：近 24 小時合計、各帳號成敗、每小時各帳號筆數（只用 COUNT，不讀提示與回應）
  function overviewStats() {
    const t = now(), HOUR = 3600e3;
    const first = Math.floor(t / HOUR) - 23; // 最左邊那一根的小時編號；最右邊是目前這個小時
    const hours = Array.from({ length: 24 }, (_, i) => (first + i) * HOUR);
    const names = (config.accounts ?? []).map((a) => a.name);
    const lab = labels(), col = colors();
    const per = new Map(names.map((nm) => [nm, Array(24).fill(0)]));
    const other = Array(24).fill(0);
    const byAccount = new Map();
    let ok = 0, fail = 0;
    for (const r of db.requests.summarySince(t - 24 * HOUR)) {
      const c = Number(r.count), i = Math.max(0, Number(r.h) - first);
      if (r.ok === 1) ok += c; else fail += c;
      const key = r.account ?? '';
      const a = byAccount.get(key) ?? { ok: 0, fail: 0 };
      if (r.ok === 1) a.ok += c; else a.fail += c;
      byAccount.set(key, a);
      if (i < 24) (per.get(key) ?? other)[i] += c;
    }
    const series = names.map((nm) => ({ label: lab.get(nm) || nm, cls: col.get(nm), values: per.get(nm) }));
    if (other.some((v) => v)) series.push({ label: '沒分到帳號', cls: 'sx', values: other });
    return { total: ok + fail, ok, fail, byAccount, hours, series, keysOn: db.keys.list().filter((k) => k.enabled).length };
  }

  async function authed(req, res, p, s) {
    const wrap = (title, page, sub, body) => html(res, 200, layout({ base, title, page, sub, csrf: s.csrf, body }));
    const bad = (msg = '參數錯誤') => html(res, 400, layout({ base, title: '錯誤', page: null, csrf: s.csrf, body: V.errorPage({ message: msg }) }));
    const notFound = () => html(res, 404, layout({ base, title: '找不到', page: null, csrf: s.csrf, body: V.errorPage({ message: '找不到這一頁' }) }));
    const keysView = (created) => wrap('金鑰', '/keys', '呼叫 API 用的金鑰。明文只在建立時顯示一次，之後只看得到開頭。', V.keysPage({ base, csrf: s.csrf, keys: db.keys.list(), tz, created }));

    if (req.method === 'GET') {
      if (p === '/admin') return wrap('總覽', '', '各帳號剩多少額度、誰借出去了、近 24 小時的請求量。', V.overviewPage({ status: await pool.status(), labels: labels(), colors: colors(), leases: db.leases.open(), today: todayUsage(), stats: overviewStats(), thresholds: thresholds(), keys: keyMap(), tz, now: now() }));
      if (p === '/admin/keys') return keysView();
      if (p === '/admin/accounts') return wrap('帳號與門檻', '/accounts', '停用或啟用帳號，調整挑帳號時的額度門檻。', V.accountsPage({ base, csrf: s.csrf, status: await pool.status(), labels: labels(), colors: colors(), thresholds: thresholds() }));
      if (p === '/admin/requests') return wrap('請求紀錄', '/requests', '代跑、借出與回報的紀錄，含完整提示與回應，請當成私人資料。', V.requestsPage({ rows: db.requests.list(200), keys: keyMap(), labels: labels(), tz }));
      if (p === '/admin/leases') return wrap('借出紀錄', '/leases', '帳號借給呼叫端的紀錄與歸還結果。', V.leasesPage({ rows: db.leases.list(200), keys: keyMap(), labels: labels(), tz }));
      return notFound();
    }
    if (req.method !== 'POST') { res.writeHead(405, headers()); return res.end(); }

    const f = await readForm(req);
    if (!f) return tooBig(req, res);
    if (!safeEq(f.csrf ?? '', s.csrf)) { res.writeHead(403, headers({ 'content-type': 'text/plain; charset=utf-8' })); return res.end('CSRF 驗證失敗'); }

    if (p === '/admin/logout') db.sessions.delete(s.sid);
    if (p === '/admin/logout') return redirect(res, '/admin/login', { 'set-cookie': `mg_session=; ${cookieAttrs}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT` });
    if (p === '/admin/keys') {
      const id = Number(f.id);
      const name = (f.name ?? '').trim(), note = (f.note ?? '').trim();
      const nameOk = name.length >= 1 && name.length <= 60, noteOk = note.length <= 200;
      if (f.action === 'create') {
        if (!nameOk || !noteOk || !['priority', 'normal'].includes(f.class)) return bad('名稱要 1 到 60 字，備註最多 200 字');
        const { key } = db.keys.create(name, f.class, note, { noContent: f.no_content === '1' });
        return keysView({ name, key }); // 明文只在這次回應出現，不轉址
      }
      if (f.action === 'edit' && Number.isInteger(id)) {
        if (!nameOk || !noteOk) return bad('名稱要 1 到 60 字，備註最多 200 字');
        if (!db.keys.rename(id, name)) return bad('找不到這把金鑰');
        db.keys.setNote(id, note);
        return redirect(res, '/admin/keys');
      }
      if (['nocontent_on', 'nocontent_off'].includes(f.action) && Number.isInteger(id)) {
        db.keys.setNoContent(id, f.action === 'nocontent_on');
        return redirect(res, '/admin/keys');
      }
      if (['disable', 'enable', 'delete'].includes(f.action) && Number.isInteger(id)) {
        if (f.action === 'delete') db.keys.delete(id); else db.keys.setEnabled(id, f.action === 'enable');
        return redirect(res, '/admin/keys');
      }
      return bad();
    }
    if (p === '/admin/accounts') {
      if (f.action === 'toggle') {
        if (!config.accounts.some((a) => a.name === f.name)) return bad();
        db.accounts.setEnabled(f.name, f.enabled === '1');
        return redirect(res, '/admin/accounts');
      }
      if (f.action === 'thresholds') {
        const ok = (v) => /^\d{1,3}$/.test(v ?? '') && Number(v) <= 100;
        if (!ok(f.min5h) || !ok(f.reserveWeek)) return bad('門檻必須是 0 到 100 的整數');
        db.settings.set('thresholds', { min5h: Number(f.min5h), reserveWeek: Number(f.reserveWeek) });
        return redirect(res, '/admin/accounts');
      }
      return bad();
    }
    return notFound();
  }

  // 處理 /admin 底下的請求；回傳 Promise
  async function handle(req, res, p) {
    if (p === '/admin/login') {
      if (req.method === 'POST') return login(req, res);
      if (req.method === 'GET') return html(res, 200, layout({ base, title: '登入', body: V.loginPage({ base }) }));
      res.writeHead(405, headers()); return res.end();
    }
    const s = readSession(req);
    if (!s) return redirect(res, '/admin/login');
    return authed(req, res, p, s);
  }

  return { handle };
}
