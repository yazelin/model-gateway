// 管理頁：登入、session cookie、CSRF、各頁路由。HTML 在伺服器端組好，所有值都跳脫。
import { makeTrustMatcher } from './cidr.mjs';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { layout, esc } from './views/layout.mjs';
import * as V from './views/pages.mjs';

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1 };
const SESSION_MS = 12 * 3600e3;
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
  const sessions = new Map(); // sid → 簽發時間；重啟後全部登出
  const isTrusted = makeTrustMatcher(config.trustedProxies ?? ['127.0.0.1', '::1']);
  const norm = (a) => String(a ?? '?').replace(/^::ffff:/, '');

  const headers = (extra = {}) => ({ 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', ...extra });
  const html = (res, status, body) => {
    res.writeHead(status, headers({ 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) }));
    res.end(body);
  };
  const redirect = (res, to, extra = {}) => { res.writeHead(302, headers({ location: base + to, ...extra })); res.end(); };
  const cookieAttrs = `Path=${cookiePath}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

  // cookie 內容：<時間>.<sid>.<簽章>
  function newSession() {
    const ts = String(now()), sid = crypto.randomBytes(12).toString('base64url');
    const t = now();
    for (const [k, v] of sessions) if (t - v >= SESSION_MS) sessions.delete(k);
    sessions.set(sid, t);
    return `${ts}.${sid}.${hmac(secret, `${ts}.${sid}`)}`;
  }
  function readSession(req) {
    if (!secret) return null;
    const m = /(?:^|;\s*)mg_session=([^;]+)/.exec(req.headers.cookie ?? '');
    const parts = m?.[1].split('.');
    if (!parts || parts.length !== 3) return null;
    const [ts, sid, sig] = parts;
    if (!safeEq(sig, hmac(secret, `${ts}.${sid}`))) return null;
    const age = now() - Number(ts);
    if (!(age >= 0 && age < SESSION_MS) || !sessions.has(sid)) { sessions.delete(sid); return null; }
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
    return redirect(res, '/admin', { 'set-cookie': `mg_session=${newSession()}; ${cookieAttrs}; Max-Age=${SESSION_MS / 1000}` });
  }

  const keyNames = () => new Map(db.keys.list().map((k) => [k.id, k.name]));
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
    return db.requests.countByKeySince(dayStart(now())).map(({ key_id: id, count }) => ({ name: names.get(id)?.name ?? `#${id}`, class: names.get(id)?.class ?? '', count }));
  }

  async function authed(req, res, p, s) {
    const wrap = (title, page, body) => html(res, 200, layout({ base, title, page, csrf: s.csrf, body }));
    const bad = (msg = '參數錯誤') => html(res, 400, layout({ base, title: '錯誤', page: null, csrf: s.csrf, body: `<p class="warn">${esc(msg)}</p>` }));
    const keysView = (created) => wrap('金鑰', '/keys', V.keysPage({ base, csrf: s.csrf, keys: db.keys.list(), tz, created }));

    if (req.method === 'GET') {
      if (p === '/admin') return wrap('總覽', '', V.overviewPage({ status: pool.status(), leases: db.leases.open(), today: todayUsage(), tz, now: now() }));
      if (p === '/admin/keys') return keysView();
      if (p === '/admin/accounts') return wrap('帳號與門檻', '/accounts', V.accountsPage({ base, csrf: s.csrf, status: pool.status(), thresholds: thresholds() }));
      if (p === '/admin/requests') return wrap('請求紀錄', '/requests', V.requestsPage({ rows: db.requests.list(200), keyNames: keyNames(), tz }));
      if (p === '/admin/leases') return wrap('借出紀錄', '/leases', V.leasesPage({ rows: db.leases.list(200), keyNames: keyNames(), tz }));
      return html(res, 404, layout({ base, title: '找不到', csrf: s.csrf, body: '' }));
    }
    if (req.method !== 'POST') { res.writeHead(405, headers()); return res.end(); }

    const f = await readForm(req);
    if (!f) return tooBig(req, res);
    if (!safeEq(f.csrf ?? '', s.csrf)) { res.writeHead(403, headers({ 'content-type': 'text/plain; charset=utf-8' })); return res.end('CSRF 驗證失敗'); }

    if (p === '/admin/logout') sessions.delete(s.sid);
    if (p === '/admin/logout') return redirect(res, '/admin/login', { 'set-cookie': `mg_session=; ${cookieAttrs}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT` });
    if (p === '/admin/keys') {
      const id = Number(f.id);
      if (f.action === 'create') {
        const name = (f.name ?? '').trim();
        if (!name || name.length > 60 || !['priority', 'normal'].includes(f.class)) return bad();
        const { key } = db.keys.create(name, f.class);
        return keysView({ name, key }); // 明文只在這次回應出現，不轉址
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
    return html(res, 404, layout({ base, title: '找不到', csrf: s.csrf, body: '' }));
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
