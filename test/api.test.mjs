import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { createPool } from '../src/pool.mjs';
import { createApi } from '../src/api.mjs';
import * as agy from '../src/providers/agy.mjs';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agy.mjs');
const provider = { ...agy, bin };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const usageText = (five, week, fiveReset, weekReset) => [
  `Gemini Models\tWeekly Limit Remaining\t${week}%\t${new Date(weekReset).toISOString()}`,
  `Gemini Models\tFive Hour Limit Remaining\t${five}%\t${new Date(fiveReset).toISOString()}`,
].join('\n');

// 暫存環境＋隨機埠的伺服器；回傳 call(path, {method, key, body}) 與清理函式
async function boot({ names = ['a'], usage = {}, mode = {}, extra = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'api-test-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const accounts = names.map((name) => {
    const home = path.join(root, 'home-' + name);
    fs.mkdirSync(home);
    if (usage[name]) fs.writeFileSync(path.join(home, 'fake-usage.txt'), usage[name]);
    if (mode[name]) fs.writeFileSync(path.join(home, 'fake-mode'), mode[name]);
    fs.writeFileSync(path.join(root, name + '.lock'), '');
    return { name, provider: 'agy', home, lockFile: path.join(root, name + '.lock'), callerHomes: { caller: '/caller/' + name }, enabled: true, mcpOff: [], mcpStateFile: '/x/secret-state' };
  });
  const config = { accounts, thresholds: { min5h: 15, reserveWeek: 20 }, dataDir, lockWaitSec: 2, ...extra };
  const db = openDb(dataDir);
  const pool = await createPool({ config, db, provider });
  const api = createApi({ config, db, pool, provider });
  await new Promise((r) => api.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.server.address().port}`;
  const keys = { priority: db.keys.create('p', 'priority').key, normal: db.keys.create('n', 'normal').key };
  const call = async (p, { method = 'GET', key, body, raw } = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), 'content-type': 'application/json' },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await r.text();
    return { status: r.status, text, json: text ? JSON.parse(text) : null };
  };
  const stop = async () => { api.close?.(); pool.close(); await new Promise((r) => api.server.close(r)); };
  return { root, db, pool, api, base, keys, call, stop, accounts };
}

const chatBody = (extra = {}) => ({ task: 't', model: 'm', prompt: 'SECRET-PROMPT', timeoutSec: 10, ...extra });

test('沒帶或錯的金鑰回 401，health 不用金鑰', async () => {
  const s = await boot();
  assert.equal((await s.call('/v1/accounts')).status, 401);
  assert.equal((await s.call('/v1/accounts', { key: 'wrong' })).status, 401);
  assert.equal((await s.call('/v1/chat', { method: 'POST', body: chatBody() })).status, 401);
  const h = await s.call('/health');
  assert.equal(h.status, 200);
  assert.deepEqual(h.json, { status: 'ok' });
  assert.equal(s.db.requests.list().length, 0);
  await s.stop();
});

test('chat 成功：記一筆請求，帳號正確，存提示與回應，不存金鑰', async () => {
  const s = await boot();
  process.env.FAKE_AGY_RESPONSE = 'ANSWER-X';
  try {
    const r = await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody() });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.text, 'ANSWER-X');
    assert.equal(r.json.account, 'a');
    assert.equal(typeof r.json.ms, 'number');
    const rows = s.db.requests.list();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'chat');
    assert.equal(rows[0].account, 'a');
    assert.equal(rows[0].prompt, 'SECRET-PROMPT');
    assert.equal(rows[0].response, 'ANSWER-X');
    assert.equal(rows[0].ok, 1);
    assert.ok(!JSON.stringify(rows).includes(s.keys.normal));
  } finally { delete process.env.FAKE_AGY_RESPONSE; await s.stop(); }
});

test('normal 在保留線外回 429 reserve；priority 照用', async () => {
  const t0 = Date.now();
  const u = usageText(80, 10, t0 + 3600e3, t0 + 3 * 86400e3); // 週剩 10% < 20%
  const s = await boot({ usage: { a: u } });
  const n = await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody() });
  assert.equal(n.status, 429);
  assert.deepEqual(n.json, { ok: false, reason: 'reserve' });
  const p = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody() });
  assert.equal(p.status, 200);
  assert.equal(p.json.ok, true);
  await s.stop();
});

test('normal 只有 5 小時窗口不足：429 unavailable 帶 retryAt', async () => {
  const t0 = Date.now();
  const reset = t0 + 2 * 3600e3;
  const s = await boot({ usage: { a: usageText(5, 90, reset, t0 + 3 * 86400e3) } });
  const r = await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody() });
  assert.equal(r.status, 429);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.reason, 'unavailable');
  assert.equal(r.json.retryAt, reset);
  await s.stop();
});

test('bad_output 回 200 且不含 privateText；日誌存 privateText', async () => {
  const s = await boot({ mode: { a: 'badjson' } });
  const r = await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody() });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: false, reason: 'bad_output' });
  assert.ok(!r.text.includes('not json'));
  assert.equal(s.db.requests.list()[0].response, 'not json at all');
  await s.stop();
});

test('全部帳號失敗回 502 all_failed，不含私有欄位與路徑', async () => {
  const s = await boot({ mode: { a: 'error' } });
  const r = await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody() });
  assert.equal(r.status, 502);
  assert.deepEqual(r.json, { ok: false, reason: 'all_failed' });
  assert.ok(!r.text.includes('privateDetail') && !r.text.includes(s.root));
  // 私有紀錄要寫下每個帳號失敗在哪裡（之前是空的，查不出原因）
  const resp = s.db.requests.list()[0].response;
  assert.ok(resp && resp.includes('"account":"a"') && resp.includes('"reason":"error"'), String(resp));
  await s.stop();
});

test('模型名稱失效回 400 bad_model、只試一個帳號，並寫進請求紀錄', async () => {
  const s = await boot({ names: ['a', 'b'], mode: { a: 'badmodel', b: 'badmodel' } });
  const r = await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody() });
  assert.equal(r.status, 400);
  assert.deepEqual(r.json, { ok: false, reason: 'bad_model' });
  assert.ok(!r.text.includes(s.root));
  const rows = s.db.requests.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, 'bad_model');
  assert.ok(String(rows[0].response).includes('not recognized as a known model'), String(rows[0].response));
  await s.stop();
});

// 主機上另一個程序拿住鎖檔；回傳放開的函式（可重複呼叫）
async function holdExternally(lockFile) {
  const { spawn } = await import('node:child_process');
  const p = spawn('flock', [lockFile, '-c', 'echo locked; exec cat >/dev/null'], { stdio: ['pipe', 'pipe', 'ignore'] });
  await new Promise((resolve) => p.stdout.once('data', resolve));
  const exited = new Promise((resolve) => p.once('exit', resolve));
  return () => { p.stdin.end(); return exited; };
}

test('每個帳號的鎖都被別人拿著（waitSec 0）：429 busy 帶 retryAt', async () => {
  const s = await boot({ names: ['a', 'b'] });
  const rels = [];
  for (const a of s.accounts) rels.push(await holdExternally(a.lockFile));
  try {
    const t0 = Date.now();
    const r = await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody({ waitSec: 0 }) });
    assert.equal(r.status, 429);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.reason, 'busy');
    assert.equal(typeof r.json.retryAt, 'number');
    assert.ok(r.json.retryAt >= t0 + 59e3);
  } finally { await s.stop(); for (const r of rels) await r(); }
});

test('一個帳號被鎖住、另一個程序錯誤：仍是 502 all_failed', async () => {
  const s = await boot({ names: ['a', 'b'], mode: { b: 'error' } });
  const rel = await holdExternally(s.accounts[0].lockFile);
  try {
    const r = await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody({ waitSec: 0 }) });
    assert.equal(r.status, 502);
    assert.deepEqual(r.json, { ok: false, reason: 'all_failed' });
  } finally { await s.stop(); await rel(); }
});

test('lease／return 流程：借出時帳號忙，歸還後可再借；lease 不存內容', async () => {
  const s = await boot();
  const l = await s.call('/v1/lease', { method: 'POST', key: s.keys.normal, body: { task: '試玩', minutes: 10, where: 'box', waitSec: 0 } });
  assert.equal(l.status, 200);
  assert.equal(l.json.account, 'a');
  assert.deepEqual(l.json.homes, { caller: '/caller/a' });
  assert.ok(Number.isInteger(l.json.leaseId));
  const l2 = await s.call('/v1/lease', { method: 'POST', key: s.keys.normal, body: { task: 'x', minutes: 1, waitSec: 0 } });
  assert.equal(l2.status, 429);
  assert.equal(l2.json.reason, 'busy');
  const acc = await s.call('/v1/accounts', { key: s.keys.normal });
  assert.equal(acc.json[0].leased, true);
  assert.equal(acc.json[0].leaseTask, '試玩');
  const ret = await s.call(`/v1/lease/${l.json.leaseId}/return`, { method: 'POST', key: s.keys.normal, body: { ok: true, ms: 1234 } });
  assert.equal(ret.status, 200);
  assert.deepEqual(ret.json, { ok: true });
  const again = await s.call(`/v1/lease/${l.json.leaseId}/return`, { method: 'POST', key: s.keys.normal, body: { ok: true } });
  assert.equal(again.status, 404);
  const l3 = await s.call('/v1/lease', { method: 'POST', key: s.keys.normal, body: { task: 'y', minutes: 1, waitSec: 0 } });
  assert.equal(l3.status, 200);
  for (const row of s.db.requests.list()) { assert.equal(row.prompt, null); assert.equal(row.response, null); }
  await s.stop();
});

test('usage/report 記一筆，不存內容', async () => {
  const s = await boot();
  const r = await s.call('/v1/usage/report', { method: 'POST', key: s.keys.normal, body: { task: 'tt', provider: 'agy', account: 'a', ms: 50, ok: true } });
  assert.equal(r.status, 200);
  const row = s.db.requests.list()[0];
  assert.equal(row.kind, 'report');
  assert.equal(row.task, 'tt');
  assert.equal(row.ms, 50);
  assert.equal(row.ok, 1);
  assert.equal(row.prompt, null);
  await s.stop();
});

test('accounts 欄位正確且不含 home／lockFile／callerHomes／mcpStateFile／路徑', async () => {
  const t0 = Date.now();
  const s = await boot({ usage: { a: usageText(80, 60, t0 + 3600e3, t0 + 3 * 86400e3) } });
  await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody() }); // 讓額度被讀進快取
  const r = await s.call('/v1/accounts', { key: s.keys.normal });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json[0]).sort(),
    ['cooling', 'coolUntil', 'enabled', 'five', 'fiveReset', 'leased', 'leaseTask', 'name', 'usageAgeMin', 'week', 'weekReset'].sort());
  assert.equal(r.json[0].five, 80);
  assert.equal(r.json[0].week, 60);
  for (const bad of ['home', 'lockFile', 'callerHomes', 'mcpStateFile', s.root, '/caller']) assert.ok(!r.text.includes(bad), bad);
  await s.stop();
});

test('請求本體超過 1 MB 回 413；壞 JSON 回 400', async () => {
  const s = await boot();
  const big = await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, raw: JSON.stringify({ prompt: 'x'.repeat(1024 * 1024 + 10) }) });
  assert.equal(big.status, 413);
  const bad = await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, raw: '{oops' });
  assert.equal(bad.status, 400);
  await s.stop();
});

test('waitSec 被夾在 0–120', async () => {
  const s = await boot();
  const seen = [];
  const orig = s.pool.withAccount;
  s.pool.withAccount = (o) => { seen.push(o.waitSec); return orig(o); };
  for (const w of [-5, 9999, undefined, 7]) {
    await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody(w === undefined ? {} : { waitSec: w }) });
  }
  assert.deepEqual(seen, [0, 120, 60, 7]);
  await s.stop();
});

test('timeoutSec 預設 180、上限 300', async () => {
  const s = await boot();
  const log = path.join(s.root, 'argv.log');
  process.env.FAKE_AGY_LOG = log;
  try {
    for (const t of [undefined, 9999]) {
      await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody(t === undefined ? { timeoutSec: undefined } : { timeoutSec: t }) });
    }
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a.includes('--print-timeout'));
    assert.deepEqual(lines.map((a) => a[a.indexOf('--print-timeout') + 1]), ['180s', '300s']);
  } finally { delete process.env.FAKE_AGY_LOG; await s.stop(); }
});

test('用戶端中途斷線：假 agy 被殺、鎖放開、不寫回應', async () => {
  const s = await boot({ mode: { a: 'sleep' } });
  const pidFile = path.join(s.root, 'child.pid');
  process.env.FAKE_AGY_SLEEP = '30';
  process.env.FAKE_AGY_CHILD = pidFile;
  try {
    const ac = new AbortController();
    const p = fetch(s.base + '/v1/chat', { method: 'POST', signal: ac.signal, headers: { Authorization: 'Bearer ' + s.keys.normal }, body: JSON.stringify(chatBody({ timeoutSec: 60, prompt: 'UNIQ-' + s.root })) }).catch((e) => e);
    for (let i = 0; i < 50 && !fs.existsSync(pidFile); i++) await sleep(100);
    assert.ok(fs.existsSync(pidFile), '假 agy 已啟動');
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    process.kill(pid, 0); // 還活著
    ac.abort();
    await p;
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      await sleep(100);
      try { process.kill(pid, 0); } catch { alive = false; }
    }
    assert.equal(alive, false, '子程序已被殺');
    const pg = spawnSync('pgrep', ['-f', '--', 'UNIQ-' + s.root], { encoding: 'utf8' }).stdout.trim();
    assert.equal(pg, '', '沒有殘留假 agy');
    assert.equal(spawnSync('flock', ['-n', s.accounts[0].lockFile, '-c', 'true']).status, 0, '鎖已放開');
  } finally { delete process.env.FAKE_AGY_SLEEP; delete process.env.FAKE_AGY_CHILD; await s.stop(); }
});

test('所有回應都不含 privateDetail／privateText 與 home 路徑', async () => {
  const t0 = Date.now();
  const s = await boot({ names: ['a', 'b'], mode: { a: 'error', b: 'badjson' }, usage: { a: usageText(80, 60, t0 + 3600e3, t0 + 3 * 86400e3), b: usageText(80, 60, t0 + 3600e3, t0 + 4 * 86400e3) } });
  const outs = [];
  outs.push(await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody() }));
  outs.push(await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody() }));
  outs.push(await s.call('/v1/accounts', { key: s.keys.normal }));
  outs.push(await s.call('/v1/chat', { method: 'POST', key: 'bad', body: chatBody() }));
  outs.push(await s.call('/v1/nope', { key: s.keys.normal }));
  for (const o of outs) {
    for (const bad of ['privateDetail', 'privateText', s.root, 'home-a', 'home-b']) assert.ok(!o.text.includes(bad), `${o.status} ${bad}`);
  }
  await s.stop();
});

test('shutdown 中止進行中的呼叫：假 agy 被殺、鎖放開', async () => {
  const s = await boot({ mode: { a: 'sleep' } });
  const pidFile = path.join(s.root, 'child.pid');
  process.env.FAKE_AGY_SLEEP = '30';
  process.env.FAKE_AGY_CHILD = pidFile;
  try {
    const p = fetch(s.base + '/v1/chat', { method: 'POST', headers: { Authorization: 'Bearer ' + s.keys.normal }, body: JSON.stringify(chatBody({ timeoutSec: 60, prompt: 'UNIQ2-' + s.root })) }).catch((e) => e);
    for (let i = 0; i < 50 && !fs.existsSync(pidFile); i++) await sleep(100);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    process.kill(pid, 0);
    await s.api.shutdown(10000);
    try { process.kill(pid, 0); assert.fail('子程序還活著'); } catch (e) { assert.equal(e.code, 'ESRCH'); }
    assert.equal(spawnSync('pgrep', ['-f', '--', 'UNIQ2-' + s.root], { encoding: 'utf8' }).stdout.trim(), '');
    assert.equal(spawnSync('flock', ['-n', s.accounts[0].lockFile, '-c', 'true']).status, 0, '鎖已放開');
    await p;
  } finally { delete process.env.FAKE_AGY_SLEEP; delete process.env.FAKE_AGY_CHILD; await s.stop().catch(() => {}); }
});

test('lease 借不到：429 busy 帶 retryAt', async () => {
  const s = await boot({ names: ['a'] });
  const rel = await holdExternally(s.accounts[0].lockFile);
  try {
    const t0 = Date.now();
    const r = await s.call('/v1/lease', { method: 'POST', key: s.keys.normal, body: { task: 'x', minutes: 5, waitSec: 0 } });
    assert.equal(r.status, 429);
    assert.equal(r.json.reason, 'busy');
    assert.equal(typeof r.json.retryAt, 'number');
    assert.ok(r.json.retryAt >= t0 + 59e3);
  } finally { await s.stop(); await rel(); }
});

test('歸還要用借出時的金鑰：別的金鑰回 403 not_owner，借據照舊；原金鑰歸還成功', async () => {
  const s = await boot();
  try {
    const l = await s.call('/v1/lease', { method: 'POST', key: s.keys.normal, body: { task: '試玩', minutes: 10, waitSec: 0 } });
    assert.equal(l.status, 200);
    const other = await s.call(`/v1/lease/${l.json.leaseId}/return`, { method: 'POST', key: s.keys.priority, body: { ok: true } });
    assert.equal(other.status, 403);
    assert.deepEqual(other.json, { ok: false, reason: 'not_owner' });
    assert.equal(s.db.leases.open().length, 1);
    const own = await s.call(`/v1/lease/${l.json.leaseId}/return`, { method: 'POST', key: s.keys.normal, body: { ok: true } });
    assert.equal(own.status, 200);
    assert.equal(s.db.leases.open().length, 0);
  } finally { await s.stop(); }
});

test('keepOneForChat：借了會沒有帳號能代跑時，lease 回 429 busy 帶 why keep_for_chat 與 retryAt', async () => {
  const t0 = Date.now();
  const s = await boot({ names: ['a', 'b'], usage: { a: usageText(2, 60, t0 + 3600e3, t0 + 86400e3) }, extra: { keepOneForChat: true } });
  try {
    const r = await s.call('/v1/lease', { method: 'POST', key: s.keys.normal, body: { task: '試玩', minutes: 10, waitSec: 0 } });
    assert.equal(r.status, 429);
    assert.equal(r.json.reason, 'busy');
    assert.equal(r.json.why, 'keep_for_chat');
    assert.equal(typeof r.json.retryAt, 'number');
  } finally { await s.stop(); }
});
