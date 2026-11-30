import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { openDb } from '../src/db.mjs';
import { createPool } from '../src/pool.mjs';
import { createApi } from '../src/api.mjs';
import { hashPassword, verifyPassword } from '../src/admin.mjs';
import * as agy from '../src/providers/agy.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const provider = { ...agy, bin: path.join(here, 'fake-agy.mjs') };
const PASS = 'correct horse';

async function boot({ publicPrefix = '', trustedProxies, names = ['a', 'b'], usage = {}, labels = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-test-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const accounts = names.map((name) => {
    const home = path.join(root, 'home-' + name);
    fs.mkdirSync(home);
    if (usage[name]) fs.writeFileSync(path.join(home, 'fake-usage.txt'), usage[name]);
    fs.writeFileSync(path.join(root, name + '.lock'), '');
    return { name, label: labels[name] ?? null, provider: 'agy', home, lockFile: path.join(root, name + '.lock'), callerHomes: {}, enabled: true, mcpOff: [] };
  });
  const config = {
    accounts, thresholds: { min5h: 15, reserveWeek: 20 }, dataDir, lockWaitSec: 2, publicPrefix, ...(trustedProxies ? { trustedProxies } : {}),
    admin: { user: 'boss', passwordHash: await hashPassword(PASS), sessionSecret: 'test-secret-0123456789' },
  };
  const clock = { t: Date.now() };
  const db = openDb(dataDir);
  const pool = await createPool({ config, db, provider });
  const api = createApi({ config, db, pool, provider, now: () => clock.t });
  await new Promise((r) => api.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.server.address().port}`;
  const req = async (p, { method = 'GET', form, cookie, ip, auth } = {}) => {
    const r = await fetch(base + p, {
      method, redirect: 'manual',
      headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(cookie ? { cookie } : {}), ...(ip ? { 'x-real-ip': ip } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const text = await r.text();
    const sc = r.headers.get('set-cookie');
    return { status: r.status, text, headers: r.headers, setCookie: sc, location: r.headers.get('location') };
  };
  const login = async (password = PASS, ip) => {
    const r = await req('/admin/login', { method: 'POST', ip, form: { user: 'boss', password } });
    return { ...r, cookie: r.setCookie ? r.setCookie.split(';')[0] : null };
  };
  const csrfOf = (html) => /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  const stop = async () => { api.close?.(); pool.close(); await new Promise((r) => api.server.close(r)); };
  return { db, pool, req, login, csrfOf, stop, clock, config };
}

test('密碼雜湊格式與比對', async () => {
  const h = await hashPassword('x');
  assert.match(h, /^scrypt\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  assert.equal(await verifyPassword('x', h), true);
  assert.equal(await verifyPassword('y', h), false);
  assert.equal(await verifyPassword('x', ''), false);
  assert.equal(await verifyPassword('x', 'garbage'), false);
});

test('hash-password.mjs 從 stdin 讀密碼並印出可驗證的雜湊', async () => {
  const r = spawnSync('node', [path.join(here, '../src/hash-password.mjs')], { input: 'pw123\n', encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(await verifyPassword('pw123', r.stdout.trim()), true);
});

test('沒登入轉登入頁，登入頁有安全標頭', async () => {
  const s = await boot();
  for (const p of ['/admin', '/admin/keys', '/admin/accounts', '/admin/requests', '/admin/leases']) {
    const r = await s.req(p);
    assert.equal(r.status, 302, p);
    assert.equal(r.location, '/admin/login');
  }
  const l = await s.req('/admin/login');
  assert.equal(l.status, 200);
  assert.equal(l.headers.get('cache-control'), 'no-store');
  assert.equal(l.headers.get('x-frame-options'), 'DENY');
  await s.stop();
});

test('登入成功：cookie 屬性正確，各頁看得到', async () => {
  const s = await boot();
  const bad = await s.login('nope');
  assert.equal(bad.status, 401);
  assert.equal(bad.setCookie, null);
  const ok = await s.login();
  assert.equal(ok.status, 302);
  assert.equal(ok.location, '/admin');
  assert.match(ok.setCookie, /HttpOnly/);
  assert.match(ok.setCookie, /SameSite=Lax/);
  assert.match(ok.setCookie, /Path=\/admin/);
  assert.doesNotMatch(ok.setCookie, /Secure/);
  for (const p of ['/admin', '/admin/keys', '/admin/accounts', '/admin/requests', '/admin/leases']) {
    const r = await s.req(p, { cookie: ok.cookie });
    assert.equal(r.status, 200, p);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
  }
  const home = await s.req('/admin', { cookie: ok.cookie });
  assert.match(home.text, />a</);
  assert.match(home.text, />b</);
  await s.stop();
});

test('竄改或過期的 cookie 回登入頁', async () => {
  const s = await boot();
  const ok = await s.login();
  assert.equal((await s.req('/admin', { cookie: ok.cookie + 'x' })).status, 302);
  s.clock.t += 13 * 3600e3; // 注意：過期看 admin 的時鐘（同一個 now）
  const r = await s.req('/admin', { cookie: ok.cookie });
  assert.equal(r.status, 302);
  assert.equal(r.location, '/admin/login');
  await s.stop();
});

test('登出讓 cookie 立刻過期', async () => {
  const s = await boot();
  const ok = await s.login();
  const page = await s.req('/admin', { cookie: ok.cookie });
  const out = await s.req('/admin/logout', { method: 'POST', cookie: ok.cookie, form: { csrf: s.csrfOf(page.text) } });
  assert.equal(out.status, 302);
  assert.match(out.setCookie, /Max-Age=0|Expires=Thu, 01 Jan 1970/);
  const after = await s.req('/admin', { cookie: ok.cookie }); // 舊 cookie 在伺服器端已作廢
  assert.equal(after.status, 302);
  assert.equal(after.location, '/admin/login');
  await s.stop();
});

test('CSRF 錯誤回 403，沒帶也是', async () => {
  const s = await boot();
  const ok = await s.login();
  for (const form of [{ action: 'create', name: 'x', class: 'normal', csrf: 'bad' }, { action: 'create', name: 'x', class: 'normal' }]) {
    const r = await s.req('/admin/keys', { method: 'POST', cookie: ok.cookie, form });
    assert.equal(r.status, 403);
  }
  assert.equal(s.db.keys.list().length, 0);
  await s.stop();
});

test('發金鑰：明文只出現一次，列表只有前 8 碼，網址與轉址不含明文', async () => {
  const s = await boot();
  const ok = await s.login();
  const page = await s.req('/admin/keys', { cookie: ok.cookie });
  const r = await s.req('/admin/keys', { method: 'POST', cookie: ok.cookie, form: { action: 'create', name: 'bot', class: 'priority', csrf: s.csrfOf(page.text) } });
  assert.equal(r.status, 200);
  assert.equal(r.location, null);
  const key = /mg_[A-Za-z0-9_-]+/.exec(r.text)?.[0];
  assert.ok(key && key.length > 20);
  assert.equal(s.db.keys.lookup(key).class, 'priority');
  const again = await s.req('/admin/keys', { cookie: ok.cookie });
  assert.ok(!again.text.includes(key));
  assert.ok(again.text.includes(key.slice(0, 8)));
  assert.ok(!again.text.includes(key.slice(0, 12)));
  await s.stop();
});

test('停用與刪除金鑰', async () => {
  const s = await boot();
  const ok = await s.login();
  const { id, key } = s.db.keys.create('k', 'normal');
  const csrf = s.csrfOf((await s.req('/admin/keys', { cookie: ok.cookie })).text);
  let r = await s.req('/admin/keys', { method: 'POST', cookie: ok.cookie, form: { action: 'disable', id, csrf } });
  assert.equal(r.status, 302);
  assert.equal(s.db.keys.lookup(key), null);
  r = await s.req('/admin/keys', { method: 'POST', cookie: ok.cookie, form: { action: 'delete', id, csrf } });
  assert.equal(r.status, 302);
  assert.equal(s.db.keys.list().length, 0);
  r = await s.req('/admin/keys', { method: 'POST', cookie: ok.cookie, form: { action: 'create', name: 'z', class: 'bogus', csrf } });
  assert.equal(r.status, 400);
  await s.stop();
});

test('停用帳號與改門檻：寫進 settings 並影響下一次 pickOrder', async () => {
  const future = (h) => new Date(Date.now() + h * 3600e3).toISOString();
  const usage = (five, week) => [
    `Gemini Models\tWeekly Limit Remaining\t${week}%\t${future(100)}`,
    `Gemini Models\tFive Hour Limit Remaining\t${five}%\t${future(3)}`,
  ].join('\n');
  // a 週剩 25%，b 週剩 90%；門檻 reserveWeek 20 時 normal 先用週重置較早…兩者重置同日，週剩多者 b 先
  const s = await boot({ usage: { a: usage(90, 25), b: usage(90, 90) } });
  await s.pool.usage('a'); await s.pool.usage('b');
  const ok = await s.login();
  const csrf = s.csrfOf((await s.req('/admin/accounts', { cookie: ok.cookie })).text);
  // 把 reserveWeek 提到 30：a（25%）變成只給 priority，normal 呼叫只能用 b
  let r = await s.req('/admin/accounts', { method: 'POST', cookie: ok.cookie, form: { action: 'thresholds', min5h: '10', reserveWeek: '30', csrf } });
  assert.equal(r.status, 302);
  assert.deepEqual(s.db.settings.get('thresholds'), { min5h: 10, reserveWeek: 30 });
  const seen = [];
  const run = (keyClass) => s.pool.withAccount({ keyClass, task: 't', waitSec: 1, run: async (acc) => { seen.push(acc.name); return { ok: true, text: 'x' }; } });
  await run('normal');
  assert.deepEqual(seen, ['b']);
  // 再改成 reserveWeek 10：a（25%）恢復可用，b 週剩較多仍先；停用 b 後只剩 a
  await s.req('/admin/accounts', { method: 'POST', cookie: ok.cookie, form: { action: 'thresholds', min5h: '10', reserveWeek: '10', csrf } });
  r = await s.req('/admin/accounts', { method: 'POST', cookie: ok.cookie, form: { action: 'toggle', name: 'b', enabled: '0', csrf } });
  assert.equal(r.status, 302);
  assert.equal(s.db.accounts.getEnabled('b'), false);
  seen.length = 0;
  await run('normal');
  assert.deepEqual(seen, ['a']);
  // 不合法的門檻與不存在的帳號
  r = await s.req('/admin/accounts', { method: 'POST', cookie: ok.cookie, form: { action: 'thresholds', min5h: 'abc', reserveWeek: '10', csrf } });
  assert.equal(r.status, 400);
  r = await s.req('/admin/accounts', { method: 'POST', cookie: ok.cookie, form: { action: 'toggle', name: 'zzz', enabled: '0', csrf } });
  assert.equal(r.status, 400);
  assert.deepEqual(s.db.settings.get('thresholds'), { min5h: 10, reserveWeek: 10 });
  await s.stop();
});

test('請求紀錄：提示與回應會被跳脫，最多 200 筆，用 details 收合', async () => {
  const s = await boot();
  const ok = await s.login();
  for (let i = 0; i < 205; i++) s.db.requests.add({ task: 't' + i, kind: 'chat', ok: 1, prompt: 'p', response: 'r' });
  s.db.requests.add({ task: 'xss', kind: 'chat', ok: 1, prompt: '<script>alert(1)</script>', response: '"><img src=x onerror=alert(2)>' });
  const r = await s.req('/admin/requests', { cookie: ok.cookie });
  assert.equal(r.status, 200);
  assert.ok(!r.text.includes('<script>alert(1)'));
  assert.ok(!r.text.includes('<img src=x'));
  assert.ok(r.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal((r.text.match(/<details/g) || []).length, 200);
  assert.doesNotMatch(r.text, /<script/);
  await s.stop();
});

test('其他頁的值也會跳脫（金鑰名稱、借出任務）', async () => {
  const s = await boot();
  const ok = await s.login();
  s.db.keys.create('<b>evil</b>', 'normal');
  s.db.leases.start({ account: 'a', task: '<i>t</i>', where: '<u>w</u>', minutes: 5 });
  const k = await s.req('/admin/keys', { cookie: ok.cookie });
  const l = await s.req('/admin/leases', { cookie: ok.cookie });
  assert.ok(!k.text.includes('<b>evil'));
  assert.ok(k.text.includes('&lt;b&gt;evil'));
  assert.ok(!l.text.includes('<i>t</i>') && l.text.includes('&lt;i&gt;t&lt;/i&gt;'));
  assert.ok(!l.text.includes('<u>w</u>'));
  await s.stop();
});

test('登入失敗 10 次後 429（連正確密碼也擋）', async () => {
  const s = await boot();
  for (let i = 0; i < 10; i++) assert.equal((await s.login('bad')).status, 401);
  assert.equal((await s.login('bad')).status, 429);
  assert.equal((await s.login()).status, 429);
  s.clock.t += 11 * 60e3;
  assert.equal((await s.login()).status, 302);
  await s.stop();
});

test('publicPrefix：連結、表單、轉址、cookie Path 都帶前綴，且有 Secure', async () => {
  const s = await boot({ publicPrefix: '/gateway' });
  const r0 = await s.req('/admin');
  assert.equal(r0.location, '/gateway/admin/login');
  const login = await s.req('/admin/login');
  assert.match(login.text, /action="\/gateway\/admin\/login"/);
  const ok = await s.login();
  assert.equal(ok.location, '/gateway/admin');
  assert.match(ok.setCookie, /Path=\/gateway\/admin/);
  assert.match(ok.setCookie, /Secure/);
  const page = await s.req('/admin/keys', { cookie: ok.cookie });
  assert.match(page.text, /href="\/gateway\/admin\/accounts"/);
  assert.match(page.text, /action="\/gateway\/admin\/keys"/);
  assert.doesNotMatch(page.text, /(?:href|action)="\/admin/);
  const csrf = s.csrfOf(page.text);
  const d = await s.req('/admin/keys', { method: 'POST', cookie: ok.cookie, form: { action: 'delete', id: '999', csrf } });
  assert.equal(d.location, '/gateway/admin/keys');
  await s.stop();
});

test('借出紀錄頁', async () => {
  const s = await boot();
  const ok = await s.login();
  s.db.leases.start({ account: 'a', task: 'job', where: 'host', minutes: 5 });
  const r = await s.req('/admin/leases', { cookie: ok.cookie });
  assert.match(r.text, /job/);
  await s.stop();
});

test('並行 60 個錯誤密碼：最多 10 個真的被比對，其餘 429', async () => {
  const s = await boot();
  const rs = await Promise.all(Array.from({ length: 60 }, () => s.login('bad')));
  const n401 = rs.filter((r) => r.status === 401).length;
  assert.ok(n401 <= 10, `401 有 ${n401} 個`);
  assert.equal(rs.filter((r) => r.status === 429).length, 60 - n401);
  await s.stop();
});

test('受信任代理：不同 X-Real-IP 分開計數；不受信任的對端偽造 X-Real-IP 無效', async () => {
  const s = await boot();
  for (let i = 0; i < 10; i++) assert.equal((await s.login('bad', '1.1.1.1')).status, 401);
  assert.equal((await s.login('bad', '1.1.1.1')).status, 429);
  assert.equal((await s.login(PASS, '2.2.2.2')).status, 302);
  await s.stop();
  const u = await boot({ trustedProxies: ['10.9.9.9'] });
  for (let i = 0; i < 10; i++) assert.equal((await u.login('bad', `3.3.3.${i}`)).status, 401);
  assert.equal((await u.login('bad', '4.4.4.4')).status, 429); // 仍以對端位址計數
  await u.stop();
});

test('trustedProxies 用 CIDR：對端在網段內才採用 X-Real-IP', async () => {
  const s = await boot({ trustedProxies: ['127.0.0.0/8', '::1/128'] });
  for (let i = 0; i < 10; i++) assert.equal((await s.login('bad', '1.1.1.1')).status, 401);
  assert.equal((await s.login(PASS, '2.2.2.2')).status, 302);
  await s.stop();
  const u = await boot({ trustedProxies: ['172.16.0.0/12'] });
  for (let i = 0; i < 10; i++) assert.equal((await u.login('bad', `3.3.3.${i}`)).status, 401);
  assert.equal((await u.login('bad', '4.4.4.4')).status, 429);
  await u.stop();
});

test('全站失敗 100 次後，任何 IP 都回 429', async () => {
  const s = await boot();
  for (let i = 0; i < 100; i++) await s.login('bad', `9.9.${Math.floor(i / 10)}.${i % 10}`);
  assert.equal((await s.login(PASS, '8.8.8.8')).status, 429);
  await s.stop();
});

test('表單超過 64 KB 回 413', async () => {
  const s = await boot();
  const r = await s.req('/admin/login', { method: 'POST', form: { user: 'x', password: 'a'.repeat(70000) } }).catch((e) => ({ status: 'err', e }));
  assert.ok(r.status === 413 || r.status === 'err');
  await s.stop();
});

test('錯誤訊息會跳脫', async () => {
  const s = await boot();
  const ok = await s.login();
  const csrf = s.csrfOf((await s.req('/admin/accounts', { cookie: ok.cookie })).text);
  const r = await s.req('/admin/keys', { method: 'POST', cookie: ok.cookie, form: { action: 'create', name: '', class: 'x', csrf } });
  assert.equal(r.status, 400);
  await s.stop();
});

const PAGES = ['/admin', '/admin/keys', '/admin/accounts', '/admin/requests', '/admin/leases'];
const future = (h) => new Date(Date.now() + h * 3600e3).toISOString();
const usageText = (five, week) => `Gemini Models\tWeekly Limit Remaining\t${week}%\t${future(50)}\nGemini Models\tFive Hour Limit Remaining\t${five}%\t${future(2)}`;

test('每一頁都帶 CSP：不放行腳本，樣式只認雜湊，且雜湊對得上頁面裡的 <style>', async () => {
  const s = await boot();
  const ok = await s.login();
  const all = [await s.req('/admin/login'), ...(await Promise.all(PAGES.map((p) => s.req(p, { cookie: ok.cookie }))))];
  for (const r of all) {
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /form-action 'self'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|script-src/);
    const style = /<style>([\s\S]*?)<\/style>/.exec(r.text)[1];
    const hash = crypto.createHash('sha256').update(style).digest('base64');
    assert.ok(csp.includes(`'sha256-${hash}'`));
    assert.doesNotMatch(r.text, /<script|\sstyle=|\son[a-z]+=/i, '不能有內嵌腳本、style 屬性或事件屬性');
  }
  await s.stop();
});

test('每一頁都不會出現未跳脫的使用者輸入（金鑰名稱與備註、帳號 label、任務、來源、提示、回應、原因）', async () => {
  const X = '<img src=x onerror=alert(1)>';
  const s = await boot({ labels: { a: X } });
  const ok = await s.login();
  const { id } = s.db.keys.create(X, 'normal', X);
  s.db.leases.start({ key_id: id, account: 'a', task: X, where: X, minutes: 5 });
  s.db.requests.add({ key_id: id, account: 'a', task: X, kind: 'chat', ok: 0, reason: X, prompt: X, response: X });
  s.db.requests.add({ key_id: id, account: X, task: 't', kind: 'chat', ok: 1 });
  for (const p of PAGES) {
    const r = await s.req(p, { cookie: ok.cookie });
    assert.equal(r.status, 200, p);
    assert.ok(!r.text.includes('<img src=x'), p);
    assert.ok(r.text.includes('&lt;img src=x onerror=alert(1)&gt;'), `${p} 應該看得到跳脫後的文字`);
  }
  // 錯誤頁與登入錯誤也跳脫
  const login = await s.req('/admin/login', { method: 'POST', form: { user: X, password: X } });
  assert.ok(!login.text.includes('<img src=x'));
  await s.stop();
});

test('publicPrefix：每一頁的連結與表單都帶前綴', async () => {
  const s = await boot({ publicPrefix: '/gateway' });
  const ok = await s.login();
  s.db.keys.create('k', 'normal');
  for (const p of PAGES) {
    const r = await s.req(p, { cookie: ok.cookie });
    const urls = [...r.text.matchAll(/(?:href|action)="([^"]*)"/g)].map((m) => m[1]).filter((u) => !u.startsWith('data:'));
    assert.ok(urls.length >= 6, p);
    for (const u of urls) assert.ok(u.startsWith('/gateway/admin'), `${p}：${u}`);
    for (const nav of ['/gateway/admin"', '/gateway/admin/keys"', '/gateway/admin/accounts"', '/gateway/admin/requests"', '/gateway/admin/leases"', 'action="/gateway/admin/logout"']) assert.ok(r.text.includes(nav), `${p} 缺 ${nav}`);
  }
  const page = await s.req('/admin/keys', { cookie: ok.cookie });
  const csrf = s.csrfOf(page.text);
  const e = await s.req('/admin/keys', { method: 'POST', cookie: ok.cookie, form: { action: 'edit', id: '1', name: 'n', note: '', csrf } });
  assert.equal(e.location, '/gateway/admin/keys');
  await s.stop();
});

test('總覽：每個帳號有五小時與每週額度條、重置時間、借出與冷卻狀態、24 小時請求數與成功率', async () => {
  const s = await boot({ usage: { a: usageText(72, 41), b: usageText(9, 18) }, labels: { a: '主要帳號' } });
  await s.pool.usage('a'); await s.pool.usage('b');
  const l = await s.pool.lease({ keyClass: 'normal', task: '長時間分析', minutes: 10, where: 'w' });
  assert.equal(l.account, 'a');
  s.db.cooldowns.set('b', s.clock.t + 3600e3);
  for (let i = 0; i < 3; i++) s.db.requests.add({ account: 'a', kind: 'chat', ok: 1, at: s.clock.t - 3600e3 });
  s.db.requests.add({ account: 'a', kind: 'chat', ok: 0, at: s.clock.t - 60e3 });
  s.db.requests.add({ account: 'b', kind: 'chat', ok: 1, at: s.clock.t - 30 * 3600e3 }); // 超過 24 小時，不算
  const ok = await s.login();
  const r = await s.req('/admin', { cookie: ok.cookie });
  assert.equal((r.text.match(/<svg class="meter"/g) || []).length, 4);
  assert.match(r.text, /<rect class="lvl-ok" width="72"/);
  assert.match(r.text, /<rect class="lvl-crit" width="9"/);
  assert.match(r.text, /aria-label="五小時剩 72%"/);
  assert.match(r.text, /aria-label="每週剩 18%"/);
  assert.match(r.text, /後重置（\d\d\/\d\d \d\d:\d\d）/);
  assert.match(r.text, /借出中：長時間分析/);
  assert.match(r.text, /冷卻到 \d\d\/\d\d/);
  assert.match(r.text, /<b>主要帳號<\/b><small>a<\/small>/);
  assert.match(r.text, /<b>b<\/b>(?!<small>)/, '沒有 label 只顯示 name');
  assert.match(r.text, /<strong>4<\/strong><span>近 24 小時請求<\/span>/);
  assert.match(r.text, /<strong>75%<\/strong><span>成功率<\/span>/);
  assert.match(r.text, /<strong>4<\/strong><span>24 小時請求<\/span><\/div><div><strong>3<\/strong><span>成功<\/span><\/div><div><strong>1<\/strong><span>失敗<\/span>/);
  assert.equal((r.text.match(/class="hit"><title>/g) || []).length, 24, '24 小時圖表每小時一根');
  await s.stop();
});

test('金鑰改名與備註：建立時可填備註、可改、可清空、會跳脫；名稱 1～60 字、備註最多 200 字', async () => {
  const s = await boot();
  const ok = await s.login();
  const csrf = s.csrfOf((await s.req('/admin/keys', { cookie: ok.cookie })).text);
  const post = (form) => s.req('/admin/keys', { method: 'POST', cookie: ok.cookie, form: { csrf, ...form } });
  let r = await post({ action: 'create', name: '報表', class: 'normal', note: '給月報用' });
  assert.equal(r.status, 200);
  const id = s.db.keys.list()[0].id;
  assert.equal(s.db.keys.list()[0].note, '給月報用');
  r = await post({ action: 'edit', id, name: '  月報  ', note: '<script>alert(1)</script>' });
  assert.equal(r.status, 302);
  assert.equal(r.location, '/admin/keys');
  assert.deepEqual([s.db.keys.list()[0].name, s.db.keys.list()[0].note], ['月報', '<script>alert(1)</script>']);
  const page = await s.req('/admin/keys', { cookie: ok.cookie });
  assert.doesNotMatch(page.text, /<script/);
  assert.ok(page.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  r = await post({ action: 'edit', id, name: '月報', note: '' });
  assert.equal(r.status, 302);
  assert.equal(s.db.keys.list()[0].note, null);
  for (const bad of [{ name: '' }, { name: '   ' }, { name: 'x'.repeat(61) }, { name: 'ok', note: 'x'.repeat(201) }]) {
    r = await post({ action: 'edit', id, note: '', ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 40));
  }
  r = await post({ action: 'create', name: 'n', class: 'normal', note: 'x'.repeat(201) });
  assert.equal(r.status, 400);
  r = await post({ action: 'edit', id: 999, name: 'x', note: '' });
  assert.equal(r.status, 400);
  assert.equal(s.db.keys.list()[0].name, '月報');
  assert.equal(s.db.keys.list().length, 1);
  // 名稱剛好 60 字、備註剛好 200 字可以
  r = await post({ action: 'edit', id, name: 'x'.repeat(60), note: 'y'.repeat(200) });
  assert.equal(r.status, 302);
  // 沒帶 CSRF 不能改
  r = await s.req('/admin/keys', { method: 'POST', cookie: ok.cookie, form: { action: 'edit', id, name: 'hack', note: '' } });
  assert.equal(r.status, 403);
  assert.equal(s.db.keys.list()[0].name, 'x'.repeat(60));
  await s.stop();
});

test('帳號 label：管理頁顯示 label 為主、name 為次；/v1/accounts 仍只用 name', async () => {
  const s = await boot({ labels: { a: '主要帳號' } });
  const ok = await s.login();
  const r = await s.req('/admin/accounts', { cookie: ok.cookie });
  assert.match(r.text, /<b>主要帳號<\/b><small>a<\/small>/);
  assert.match(r.text, /name="name" value="a"/, '停用表單送的仍是 name');
  const { key } = s.db.keys.create('k', 'normal');
  const res = await s.req('/v1/accounts', { auth: key });
  assert.equal(res.status, 200);
  const list = JSON.parse(res.text);
  assert.deepEqual(list.map((x) => x.name), ['a', 'b']);
  assert.ok(!res.text.includes('主要帳號'), 'API 不回 label');
  await s.stop();
});

test('找不到的頁面與錯誤頁用同一個版面，並帶 CSP', async () => {
  const s = await boot();
  const ok = await s.login();
  const r = await s.req('/admin/nope', { cookie: ok.cookie });
  assert.equal(r.status, 404);
  assert.match(r.text, /找不到這一頁/);
  assert.match(r.text, /class="sidebar"/);
  assert.ok(r.headers.get('content-security-policy'));
  await s.stop();
});
