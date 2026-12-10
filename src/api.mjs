// HTTP API（node:http）：金鑰驗證、聊天代跑、借還帳號、用量回報、帳號狀態。
// 公開回應不含 privateDetail／privateText、任何路徑或 home；console 只印單行且不含提示與金鑰。
import http from 'node:http';
import { createAdmin } from './admin.mjs';
import { isBlocked, providerOf } from './models.mjs';

const MAX_BODY = 1024 * 1024; // 請求本體上限 1 MB（/v1/chat 另見 MAX_CHAT_BODY）
const MAX_PROMPT = 1024 * 1024; // 提示最多 1 MB 字元
const MAX_IMAGE = 2 * 1024 * 1024; // 附圖解碼後最多 2 MB
const MAX_CHAT_BODY = 4 * 1024 * 1024; // /v1/chat 可帶圖：2 MB 圖的 base64 約 2.7 MB，加提示留餘裕
// 附圖型別白名單：檔頭要對得上，不信呼叫端說的型別
const IMAGE_TYPES = {
  png: { mediaType: 'image/png', ok: (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  jpeg: { mediaType: 'image/jpeg', ok: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  webp: { mediaType: 'image/webp', ok: (b) => b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
};
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

// prefer／only：帳號名稱清單，最多 10 個非空字串；undefined／null 當空陣列；格式不對回 null
const nameList = (v) => {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) && v.length <= 10 && v.every((n) => typeof n === 'string' && n.trim()) ? v : null;
};

// 驗 /v1/chat 的 image 欄位：沒帶（undefined／null）回 { none:true }；
// 好的回 { image: { data, mediaType }, type, bytes }；壞的回 { reason: 'bad_image'|'image_too_large' }
export function parseImage(v) {
  if (v === undefined || v === null) return { none: true };
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { reason: 'bad_image' };
  const t = typeof v.type === 'string' ? v.type.trim().toLowerCase() : '';
  const spec = IMAGE_TYPES[t === 'jpg' ? 'jpeg' : t];
  if (!spec || typeof v.data !== 'string' || !v.data) return { reason: 'bad_image' };
  const data = v.data.replace(/\s+/g, '');
  if (data.length > Math.ceil(MAX_IMAGE / 3) * 4 + 4) return { reason: 'image_too_large' };
  if (data.length % 4 !== 0 || !B64.test(data)) return { reason: 'bad_image' };
  const buf = Buffer.from(data, 'base64');
  if (buf.length > MAX_IMAGE) return { reason: 'image_too_large' };
  if (!spec.ok(buf)) return { reason: 'bad_image' };
  return { image: { data, mediaType: spec.mediaType }, type: t === 'jpg' ? 'jpeg' : t, bytes: buf.length };
}
// minWeek：0 到 100 的整數；undefined／null 當 0（不擋）；格式不對回 null
const minWeekOf = (v) => (v === undefined || v === null ? 0 : Number.isInteger(v) && v >= 0 && v <= 100 ? v : null);
// respectReserve:true：priority 金鑰這一次也照保留線排除（挑帳號時當 normal），被擋回 429 reserve、不硬用；不帶照舊
const pickClass = (id, body) => (body.respectReserve === true ? 'normal' : id.class);
const DEFAULT_WAIT = 60;
const MAX_WAIT = 120;
const DEFAULT_TIMEOUT = 180;
const MAX_TIMEOUT = 300;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const clamp = (v, lo, hi, def) => { const n = num(v); return n === null ? def : Math.min(hi, Math.max(lo, n)); };
const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : null);

// providers：{ agy, claude }，每個帶自己的 bin；只給 provider 時當成 { agy: provider }。
export function createApi({ config, db, pool, providers, provider, now = Date.now }) {
  const provs = providers ?? { agy: provider };
  const blockedExtra = config.blockedModels ?? [];
  const admin = createAdmin({ config, db, pool, now });

  function send(res, status, obj) {
    if (res.writableEnded || res.destroyed) return;
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  }

  // 讀 JSON 本體；超過 1 MB 回 'too_large'，壞 JSON 回 'bad_json'，空本體視為 {}
  function readBody(req, max = MAX_BODY) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0, over = false;
      req.on('data', (c) => {
        size += c.length;
        if (over) return;
        if (size > max) { over = true; chunks.length = 0; resolve({ error: 'too_large' }); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        if (over) return;
        const t = Buffer.concat(chunks).toString('utf8');
        if (!t.trim()) return resolve({ body: {} });
        try {
          const b = JSON.parse(t);
          resolve(b && typeof b === 'object' && !Array.isArray(b) ? { body: b } : { error: 'bad_json' });
        } catch { resolve({ error: 'bad_json' }); }
      });
      req.on('error', () => resolve({ error: 'aborted' }));
      req.on('close', () => resolve({ error: 'aborted' })); // 已 resolve 則無效
    });
  }

  // 閘道自己決定的結果：一律 429
  const gatewayReason = (r) => ({ ok: false, reason: r.reason, ...(r.why ? { why: r.why } : {}), ...(r.retryAt !== undefined && r.retryAt !== null ? { retryAt: r.retryAt } : {}) });
  const isGatewayReason = (x) => x === 'reserve' || x === 'unavailable' || x === 'busy';

  function log(row) {
    try { db.requests.add(row); } catch { console.error('[api] 寫入請求紀錄失敗'); }
  }

  // 金鑰設為「不存內文」時，提示與回應（含錯誤細節）一律不寫進紀錄
  function logK(id, row) {
    log(id?.noContent ? { ...row, prompt: null, response: null } : row);
  }

  async function chat(req, res, id, body, signal) {
    const { prompt, model } = body;
    if (typeof prompt === 'string' && prompt.length > MAX_PROMPT) { res.setHeader('connection', 'close'); return send(res, 413, { ok: false, reason: 'too_large' }); }
    if (typeof prompt !== 'string' || !prompt || typeof model !== 'string' || !model.trim()) return send(res, 400, { ok: false, reason: 'bad_request' });
    const task = str(body.task) ?? 'chat';
    // 附圖：先驗資料，壞的直接 400、不碰帳號；請求紀錄只寫「附圖 型別 N KB」，不存 base64
    const img = parseImage(body.image);
    if (img.reason) return send(res, 400, { ok: false, reason: img.reason });
    const image = img.image;
    const logPrompt = image ? `${prompt}\n[附圖 ${img.type} ${Math.max(1, Math.round(img.bytes / 1024))} KB]` : prompt;
    // prefer：只調順序；only：只在這些帳號裡挑（嚴格指定）。都同 /v1/lease
    const prefer = nameList(body.prefer), only = nameList(body.only), minWeek = minWeekOf(body.minWeek);
    if (!prefer || !only || minWeek === null) return send(res, 400, { ok: false, reason: 'bad_request' });
    // 封鎖的模型（含 fable 各種寫法）在決定供應商之前就擋掉：記一筆，不碰帳號池
    if (isBlocked(model, blockedExtra)) {
      logK(id, { key_id: id.id, task, provider: null, kind: 'chat', ms: 0, ok: 0, reason: 'bad_model', prompt: logPrompt });
      return send(res, 400, { ok: false, reason: 'bad_model' });
    }
    // provider（選填）：'agy' 或 'claude'，蓋過照名稱的分流（例如 agy 裡的 claude-sonnet-5-5-low 要帶 provider:'agy'）；不帶照舊
    if (body.provider != null && !['agy', 'claude'].includes(body.provider)) return send(res, 400, { ok: false, reason: 'bad_request' });
    const prov = body.provider ?? providerOf(model);
    // 只有 claude 讀得了圖；agy 回清楚的錯誤，不把圖靜默丟掉
    if (image && prov !== 'claude') {
      logK(id, { key_id: id.id, task, provider: prov, kind: 'chat', ms: 0, ok: 0, reason: 'image_unsupported', prompt: logPrompt });
      return send(res, 400, { ok: false, reason: 'image_unsupported' });
    }
    const timeoutSec = clamp(body.timeoutSec, 1, MAX_TIMEOUT, DEFAULT_TIMEOUT);
    const waitSec = clamp(body.waitSec, 0, MAX_WAIT, DEFAULT_WAIT);
    // lean（選填）：true＝純聊天走精簡 agent（agy 不帶預設工具與系統說明、claude 換短系統提示）；只收布林值
    if (body.lean != null && typeof body.lean !== 'boolean') return send(res, 400, { ok: false, reason: 'bad_request' });
    const lean = body.lean === true;
    const schema = body.schema == null ? undefined : typeof body.schema === 'string' ? body.schema : JSON.stringify(body.schema);
    const t0 = now();
    const r = await pool.withAccount({
      keyClass: pickClass(id, body), task, waitSec, signal, provider: prov, model, prefer, only, minWeek,
      run: (acc) => { const p = provs[acc.provider ?? prov]; return p.chat({ bin: p.bin, home: acc.home, model, prompt, schema, ...(image ? { image } : {}), timeoutSec, mcpOff: acc.mcpOff, mcpStateFile: acc.mcpStateFile, signal: acc.signal, ...(lean ? { lean: true, leanWorkspace: p.leanWorkspace } : {}) }); },
    });
    const ms = now() - t0;
    const base = { key_id: id.id, task, provider: prov, kind: 'chat', ms, prompt: logPrompt, lean: lean ? 1 : 0 };
    if (r.reason === 'aborted') { logK(id, { ...base, account: r.account, ok: 0, reason: 'aborted' }); return; }
    if (r.ok) {
      logK(id, { ...base, account: r.account, ok: 1, response: r.text });
      return send(res, 200, { ok: true, text: r.text, ...(r.json !== undefined ? { json: r.json } : {}), account: r.account, ms });
    }
    // all_failed：把每個帳號失敗的原因（含私有細節）寫進私有紀錄，排查用；回給呼叫端的仍只有 reason
    const failDetail = r.reason === 'all_failed' && Array.isArray(r.attempts) ? JSON.stringify(r.attempts) : null;
    logK(id, { ...base, account: r.account, ok: 0, reason: r.reason, response: r.privateText ?? r.privateDetail ?? failDetail ?? r.detail ?? null });
    if (r.reason === 'bad_output') return send(res, 200, { ok: false, reason: 'bad_output' });
    // 模型名稱失效：呼叫端帶的 model 不對（例如被下架），換帳號也一樣，回 400 讓呼叫端知道要改名稱
    if (r.reason === 'bad_model') return send(res, 400, { ok: false, reason: 'bad_model' });
    // no_account：only 指定的帳號都不存在或不允許這個 model（設定錯，等多久都一樣）
    if (r.reason === 'no_account') return send(res, 400, { ok: false, reason: 'no_account' });
    if (isGatewayReason(r.reason)) return send(res, 429, gatewayReason(r));
    if (r.reason === 'all_failed') return send(res, 502, { ok: false, reason: 'all_failed' });
    return send(res, 500, { ok: false, reason: r.reason === 'lock_error' ? 'lock_error' : 'internal' });
  }

  async function lease(req, res, id, body, signal) {
    const task = str(body.task) ?? 'lease';
    const minutes = clamp(body.minutes, 1, 24 * 60, 30);
    const waitSec = clamp(body.waitSec, 0, MAX_WAIT, DEFAULT_WAIT);
    const where = str(body.where);
    const prov = body.provider === undefined || body.provider === null ? 'agy' : body.provider;
    if (!['agy', 'claude'].includes(prov)) return send(res, 400, { ok: false, reason: 'bad_request' });
    const model = body.model === undefined || body.model === null ? undefined : body.model;
    if (model !== undefined && (typeof model !== 'string' || !model.trim())) return send(res, 400, { ok: false, reason: 'bad_request' });
    if (model !== undefined && isBlocked(model, blockedExtra)) {
      logK(id, { key_id: id.id, task, provider: prov, kind: 'lease', ok: 0, reason: 'bad_model' });
      return send(res, 400, { ok: false, reason: 'bad_model' });
    }
    // prefer：帳號名稱清單（最多 10 個非空字串）；只調順序，不認得的名字由 pool 忽略
    const prefer = nameList(body.prefer), only = nameList(body.only), minWeek = minWeekOf(body.minWeek);
    if (!prefer || !only || minWeek === null) return send(res, 400, { ok: false, reason: 'bad_request' });
    const r = await pool.lease({ keyClass: pickClass(id, body), task, minutes, where, keyId: id.id, waitSec, signal, provider: prov, model, strict: body.strict === true, prefer, only, minWeek });
    const base = { key_id: id.id, task, provider: prov, kind: 'lease', account: r.account };
    if (r.reason === 'aborted') { logK(id, { ...base, ok: 0, reason: 'aborted' }); return; }
    if (r.leaseId !== undefined) {
      if (signal.aborted) { pool.returnLease(r.leaseId, { ok: false }); logK(id, { ...base, ok: 0, reason: 'aborted' }); return; }
      logK(id, { ...base, ok: 1 });
      return send(res, 200, { leaseId: r.leaseId, account: r.account, provider: prov, homes: r.homes });
    }
    logK(id, { ...base, ok: 0, reason: r.reason });
    if (r.reason === 'bad_model') return send(res, 400, { ok: false, reason: 'bad_model' });
    // no_home：where 要的 home 沒有任何候選帳號有，設定錯，回 400 讓呼叫端馬上失敗（429 會被當成晚點再試）
    if (r.reason === 'no_home') return send(res, 400, { ok: false, reason: 'no_home' });
    if (r.reason === 'no_account') return send(res, 400, { ok: false, reason: 'no_account' });
    if (isGatewayReason(r.reason)) return send(res, 429, gatewayReason(r));
    return send(res, 500, { ok: false, reason: r.reason === 'lock_error' ? 'lock_error' : 'internal' });
  }

  function returnLease(req, res, id, body, leaseId) {
    // 只有借出時用的那把金鑰能歸還，別的金鑰回 403 not_owner
    const r = pool.returnLease(leaseId, { ok: body.ok !== false, ms: body.ms, keyId: id.id });
    logK(id, { key_id: id.id, task: `return:${leaseId}`, kind: 'lease', ms: num(body.ms), ok: r.ok ? 1 : 0, reason: r.ok ? 'return' : r.reason });
    if (r.ok) return send(res, 200, { ok: true });
    return send(res, r.reason === 'not_found' ? 404 : r.reason === 'not_owner' ? 403 : 409, { ok: false, reason: r.reason });
  }

  function report(req, res, id, body) {
    logK(id, { key_id: id.id, task: str(body.task), provider: str(body.provider, 50), account: str(body.account, 50), kind: 'report', ms: num(body.ms), ok: body.ok === false ? 0 : 1 });
    send(res, 200, { ok: true });
  }

  async function accounts(res) {
    const st = await pool.status();
    const t = now();
    send(res, 200, st.map((s) => ({
      name: s.name,
      provider: s.provider,
      enabled: s.enabled,
      five: s.usage?.five ?? null,
      week: s.usage?.week ?? null,
      fiveReset: s.usage?.fiveReset ?? null,
      weekReset: s.usage?.weekReset ?? null,
      usageAgeMin: s.usageAt ? Math.round((t - s.usageAt) / 60000) : null,
      cooling: !!(s.coolUntil && s.coolUntil > t),
      coolUntil: s.coolUntil ?? null,
      // agy 帳號另一條獨立額度（Claude and GPT models）；沒有就是 null
      cgFive: s.usage?.cg?.five ?? null,
      cgWeek: s.usage?.cg?.week ?? null,
      cgWeekReset: s.usage?.cg?.weekReset ?? null,
      cgCoolUntil: s.cgCoolUntil ?? null,
      leased: s.leased,
      leaseTask: s.leaseTask,
    })));
  }

  const inflight = new Set(); // 進行中的請求：{ ac, done }
  const server = http.createServer((req, res) => {
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const entry = { ac };
    entry.done = handle(req, res, ac).finally(() => inflight.delete(entry));
    inflight.add(entry);
  });

  // 關機：不再收新連線、中止所有進行中的呼叫、最多等 waitMs 讓子程序被殺、MCP 還原
  async function shutdown(waitMs = 10000) {
    server.close();
    for (const e of inflight) e.ac.abort();
    let timer;
    await Promise.race([
      Promise.allSettled([...inflight].map((e) => e.done)),
      new Promise((r) => { timer = setTimeout(r, waitMs); }),
    ]);
    clearTimeout(timer);
    server.closeAllConnections?.();
  }

  async function handle(req, res, ac) {
    try {
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;
      if (req.method === 'GET' && p === '/health') return send(res, 200, { status: 'ok' });
      if (p === '/admin' || p.startsWith('/admin/')) return await admin.handle(req, res, p);
      if (!p.startsWith('/v1/')) return send(res, 404, { ok: false, reason: 'not_found' });
      const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
      const id = m ? db.keys.lookup(m[1].trim()) : null;
      if (!id) return send(res, 401, { ok: false, reason: 'unauthorized' });

      if (req.method === 'GET' && p === '/v1/accounts') return await accounts(res);

      const ret = /^\/v1\/lease\/(\d+)\/return$/.exec(p);
      const known = req.method === 'POST' && (p === '/v1/chat' || p === '/v1/lease' || p === '/v1/usage/report' || ret);
      if (!known) return send(res, 404, { ok: false, reason: 'not_found' });

      const b = await readBody(req, p === '/v1/chat' ? MAX_CHAT_BODY : MAX_BODY);
      if (b.error === 'aborted') return;
      if (b.error === 'too_large') { res.setHeader('connection', 'close'); return send(res, 413, { ok: false, reason: 'too_large' }); }
      if (b.error) return send(res, 400, { ok: false, reason: 'bad_json' });

      if (p === '/v1/chat') return await chat(req, res, id, b.body, ac.signal);
      if (p === '/v1/lease') return await lease(req, res, id, b.body, ac.signal);
      if (p === '/v1/usage/report') return report(req, res, id, b.body);
      return returnLease(req, res, id, b.body, Number(ret[1]));
    } catch {
      console.error('[api] 內部錯誤');
      send(res, 500, { ok: false, reason: 'internal' });
    }
  }

  return { server, shutdown, close: () => server.closeAllConnections?.() };
}
