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
import * as claude from '../src/providers/claude.mjs';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agy.mjs');
const provider = { ...agy, bin, leanWorkspace: fs.mkdtempSync(path.join(os.tmpdir(), 'api-lean-ws-')) };
const claudeBin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');
const providers = { agy: provider, claude: { ...claude, bin: claudeBin } };
const claudeUsage = (fiveUsed, weekUsed) => `Current session: ${fiveUsed}% used\nCurrent week (all models): ${weekUsed}% used\n`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const usageText = (five, week, fiveReset, weekReset) => [
  `Gemini Models\tWeekly Limit Remaining\t${week}%\t${new Date(weekReset).toISOString()}`,
  `Gemini Models\tFive Hour Limit Remaining\t${five}%\t${new Date(fiveReset).toISOString()}`,
].join('\n');

// 暫存環境＋隨機埠的伺服器；回傳 call(path, {method, key, body}) 與清理函式
async function boot({ names = ['a'], claudeNames = [], usage = {}, mode = {}, extra = {}, homes = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'api-test-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const accounts = [...names, ...claudeNames].map((name) => {
    const home = path.join(root, 'home-' + name);
    fs.mkdirSync(home);
    if (usage[name]) fs.writeFileSync(path.join(home, 'fake-usage.txt'), usage[name]);
    if (mode[name]) fs.writeFileSync(path.join(home, 'fake-mode'), mode[name]);
    fs.writeFileSync(path.join(root, name + '.lock'), '');
    const isClaude = claudeNames.includes(name);
    return { name, provider: isClaude ? 'claude' : 'agy', ...(isClaude ? { models: ['haiku', 'sonnet', 'claude-haiku-*'] } : {}), home, lockFile: path.join(root, name + '.lock'), callerHomes: homes[name] ?? { caller: '/caller/' + name }, enabled: true, mcpOff: [], mcpStateFile: '/x/secret-state' };
  });
  const config = { accounts, thresholds: { min5h: 15, reserveWeek: 20 }, dataDir, lockWaitSec: 2, ...extra };
  const db = openDb(dataDir);
  const pool = await createPool({ config, db, providers });
  const api = createApi({ config, db, pool, providers });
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

test('不存內文的金鑰：成功與失敗都不存 prompt／response，其餘欄位照舊；一般金鑰照存', async () => {
  const s = await boot();
  process.env.FAKE_AGY_RESPONSE = 'ANSWER-NC';
  try {
    const nc = s.db.keys.create('mori', 'normal', null, { noContent: true });
    let r = await s.call('/v1/chat', { method: 'POST', key: nc.key, body: chatBody() });
    assert.equal(r.status, 200);
    r = await s.call('/v1/chat', { method: 'POST', key: nc.key, body: chatBody({ model: 'fable' }) });
    assert.equal(r.status, 400);
    r = await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody() });
    const rows = s.db.requests.list();
    const mine = rows.filter((x) => x.key_id === nc.id);
    assert.equal(mine.length, 2);
    for (const x of mine) { assert.equal(x.prompt, null); assert.equal(x.response, null); }
    assert.equal(mine.some((x) => x.ok === 1 && x.account === 'a' && x.kind === 'chat' && x.task === 't'), true);
    const other = rows.find((x) => x.key_id !== nc.id);
    assert.equal(other.prompt, 'SECRET-PROMPT');
    assert.equal(other.response, 'ANSWER-NC');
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

test('respectReserve：priority 金鑰帶了就照保留線排除、回 429 reserve，不帶照舊硬用', async () => {
  const t0 = Date.now();
  const s = await boot({ usage: { a: usageText(80, 10, t0 + 3600e3, t0 + 3 * 86400e3) } }); // 週剩 10% < 20%
  try {
    const r = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody({ respectReserve: true }) });
    assert.equal(r.status, 429);
    assert.deepEqual(r.json, { ok: false, reason: 'reserve' });
    const old = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody() });
    assert.equal(old.status, 200);
    assert.equal(old.json.ok, true);
    const f = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody({ respectReserve: false }) });
    assert.equal(f.status, 200);
  } finally { await s.stop(); }
});

test('respectReserve：週額度夠時照常代跑', async () => {
  const t0 = Date.now();
  const s = await boot({ usage: { a: usageText(80, 60, t0 + 3600e3, t0 + 3 * 86400e3) } });
  try {
    const r = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody({ respectReserve: true }) });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
  } finally { await s.stop(); }
});

test('lease minWeek：週剩 39% 回 429 reserve（why min_week），41% 借得到；不帶照舊', async () => {
  const t0 = Date.now();
  const low = await boot({ usage: { a: usageText(80, 39, t0 + 3600e3, t0 + 3 * 86400e3) } });
  try {
    const r = await low.call('/v1/lease', { method: 'POST', key: low.keys.priority, body: { task: '試玩', minutes: 5, waitSec: 0, minWeek: 40 } });
    assert.equal(r.status, 429);
    assert.deepEqual(r.json, { ok: false, reason: 'reserve', why: 'min_week' });
    const old = await low.call('/v1/lease', { method: 'POST', key: low.keys.priority, body: { task: '試玩', minutes: 5, waitSec: 0 } });
    assert.equal(old.status, 200);
  } finally { await low.stop(); }
  const ok = await boot({ usage: { a: usageText(80, 41, t0 + 3600e3, t0 + 3 * 86400e3) } });
  try {
    const r = await ok.call('/v1/lease', { method: 'POST', key: ok.keys.priority, body: { task: '試玩', minutes: 5, waitSec: 0, minWeek: 40 } });
    assert.equal(r.status, 200);
    assert.ok(Number.isInteger(r.json.leaseId));
  } finally { await ok.stop(); }
});

test('minWeek 格式不對回 400 bad_request', async () => {
  const s = await boot();
  try {
    for (const v of [-1, 101, 'x', 1.5]) {
      const r = await s.call('/v1/lease', { method: 'POST', key: s.keys.normal, body: { task: 't', minutes: 1, waitSec: 0, minWeek: v } });
      assert.equal(r.status, 400, String(v));
      const c = await s.call('/v1/chat', { method: 'POST', key: s.keys.normal, body: chatBody({ minWeek: v }) });
      assert.equal(c.status, 400, String(v));
    }
  } finally { await s.stop(); }
});

// agy 帳號的 Claude／GPT 額度跟 Gemini 分開（12-10：b 的 Gemini 週剩 1%、Claude and GPT 週剩 94%）
const usageBoth = (gFive, gWeek, cWeek, t0) => [
  usageText(gFive, gWeek, t0 + 3600e3, t0 + 3 * 86400e3),
  `Claude and GPT models\tWeekly Limit Remaining\t${cWeek}%\t${new Date(t0 + 5 * 86400e3).toISOString()}`,
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
].join('\n');

test('provider:agy 讓 claude- 開頭的模型走 agy 帳號（不帶照舊派給 claude 帳號）', async () => {
  const log = path.join(os.tmpdir(), `fam-log-${process.pid}-${Date.now()}`);
  process.env.FAKE_AGY_LOG = log;
  const s = await boot({ names: ['a'], claudeNames: ['c'], extra: { claudeBin } });
  try {
    const r = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody({ model: 'claude-sonnet-5-5-low', provider: 'agy' }) });
    assert.equal(r.status, 200);
    assert.equal(r.json.account, 'a');
    const bad = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody({ provider: 'gemini' }) });
    assert.equal(bad.status, 400);
  } finally { delete process.env.FAKE_AGY_LOG; await s.stop(); fs.rmSync(log, { force: true }); }
});

test('respectReserve：agy 的 Claude 模型看 Claude and GPT 那條週額度，不看 Gemini', async () => {
  const t0 = Date.now();
  const s = await boot({ usage: { a: usageBoth(90, 1, 94, t0) } });
  try {
    const g = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody({ respectReserve: true }) });
    assert.equal(g.status, 429);
    assert.equal(g.json.reason, 'reserve');
    const c = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody({ model: 'claude-sonnet-5-5-low', provider: 'agy', respectReserve: true }) });
    assert.equal(c.status, 200);
    assert.equal(c.json.account, 'a');
  } finally { await s.stop(); }
  const low = await boot({ usage: { a: usageBoth(90, 80, 10, t0) } });
  try {
    const c = await low.call('/v1/chat', { method: 'POST', key: low.keys.priority, body: chatBody({ model: 'claude-sonnet-5-5-low', provider: 'agy', respectReserve: true }) });
    assert.equal(c.status, 429);
    assert.equal(c.json.reason, 'reserve');
  } finally { await low.stop(); }
});

test('冷卻分家族：Gemini 撞額度的冷卻不擋 agy 的 Claude 模型；Claude 模型撞額度只冷卻 Claude 那條', async () => {
  const t0 = Date.now();
  const s = await boot({ usage: { a: usageBoth(90, 50, 90, t0) } });
  try {
    s.db.cooldowns.set('a', t0 + 3600e3); // Gemini 冷卻中
    const g = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody({ respectReserve: true }) });
    assert.equal(g.status, 429);
    const c = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody({ model: 'claude-sonnet-5-5-low', provider: 'agy', respectReserve: true }) });
    assert.equal(c.status, 200);
    s.db.cooldowns.clear?.('a');
  } finally { await s.stop(); }
  const q = await boot({ usage: { a: usageBoth(90, 50, 90, t0) }, mode: { a: 'quota' } });
  try {
    await q.call('/v1/chat', { method: 'POST', key: q.keys.priority, body: chatBody({ model: 'claude-sonnet-5-5-low', provider: 'agy' }) });
    assert.ok((q.db.cooldowns.get('a:cg') ?? 0) > t0, 'Claude 那條要冷卻');
    assert.equal(q.db.cooldowns.get('a') ?? null, null, 'Gemini 那條不冷卻');
  } finally { await q.stop(); }
});

// 亞澤 12-10：a 的 Claude/GPT 40 分鐘 100%→48%、b 幾乎沒用。cg 家族照剩餘額度（五小時與每週較低者）排，剩多的先用
const usageCg = (gWeek, gWeekReset, cFive, cWeek, cWeekReset, t0) => [
  usageText(90, gWeek, t0 + 3600e3, gWeekReset),
  `Claude and GPT models\tWeekly Limit Remaining\t${cWeek}%\t${new Date(cWeekReset).toISOString()}`,
  `Claude and GPT models\tFive Hour Limit Remaining\t${cFive}%\t`,
].join('\n');
test('cg 家族照剩餘額度排序（剩多的先用）；負控制：Gemini 家族照舊週重置早的先', async () => {
  const t0 = Date.now();
  // a：週重置較早、cg 五小時剩 48；b：週重置較晚、cg 剩 96／92
  const usage = { a: usageCg(60, t0 + 2 * 86400e3, 48, 54, t0 + 2 * 86400e3, t0), b: usageCg(60, t0 + 5 * 86400e3, 96, 92, t0 + 5 * 86400e3, t0) };
  const s = await boot({ names: ['a', 'b'], usage });
  try {
    const c = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody({ model: 'claude-sonnet-5-5-low', provider: 'agy' }) });
    assert.equal(c.status, 200); assert.equal(c.json.account, 'b', 'cg 剩多的 b 先用');
    const g = await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody() });
    assert.equal(g.status, 200); assert.equal(g.json.account, 'a', 'Gemini 照舊週重置早的 a 先');
  } finally { await s.stop(); }
  // 五小時與每週取較低者：a 週剩 95 但五小時剩 30 → 仍是 b（剩 60）先
  const s2 = await boot({ names: ['a', 'b'], usage: { a: usageCg(60, t0 + 2 * 86400e3, 30, 95, t0 + 2 * 86400e3, t0), b: usageCg(60, t0 + 5 * 86400e3, 60, 70, t0 + 5 * 86400e3, t0) } });
  try {
    const c = await s2.call('/v1/chat', { method: 'POST', key: s2.keys.priority, body: chatBody({ model: 'claude-sonnet-5-5-low', provider: 'agy' }) });
    assert.equal(c.json.account, 'b');
  } finally { await s2.stop(); }
});

test('/v1/accounts 附 Claude and GPT 那條額度（cgFive、cgWeek）', async () => {
  const t0 = Date.now();
  const s = await boot({ usage: { a: usageBoth(90, 1, 94, t0) } });
  try {
    await s.call('/v1/chat', { method: 'POST', key: s.keys.priority, body: chatBody() });
    const r = await s.call('/v1/accounts', { key: s.keys.normal });
    assert.equal(r.json[0].week, 1);
    assert.equal(r.json[0].cgWeek, 94);
    assert.equal(r.json[0].cgFive, 100);
  } finally { await s.stop(); }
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

test('lease 的 where 只借有那個 home 的帳號；同 provider 都沒有回 400 no_home（設定錯，不是 429 叫人等）', async () => {
  const s = await boot({ names: ['a', 'b'], claudeNames: ['c'], homes: { a: { box: '/box/a' }, b: { jinn: '/config/b' }, c: { host: '/host/c' } } });
  try {
    const r = await s.call('/v1/lease', { method: 'POST', key: s.keys.normal, body: { task: 'jinn', minutes: 1, where: 'jinn', waitSec: 0, prefer: ['a'] } });
    assert.equal(r.status, 200);
    assert.equal(r.json.account, 'b', 'jinn 的 home 只有 b 有，prefer a 也借 b');
    const r2 = await s.call('/v1/lease', { method: 'POST', key: s.keys.normal, body: { task: 'jinn', minutes: 1, where: 'jinn', waitSec: 0, provider: 'claude' } });
    assert.equal(r2.status, 400);
    assert.deepEqual(r2.json, { ok: false, reason: 'no_home' });
  } finally { await s.stop(); }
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
    ['cgCoolUntil', 'cgFive', 'cgWeek', 'cgWeekReset', 'cooling', 'coolUntil', 'enabled', 'five', 'fiveReset', 'leased', 'leaseTask', 'name', 'provider', 'usageAgeMin', 'week', 'weekReset'].sort());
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

// ── 照 model 分流到 claude 或 agy ──
const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
async function withLogs(s, fn) {
  const agyLog = path.join(s.root, 'agy.log'), claudeLog = path.join(s.root, 'claude.log');
  const old = { a: process.env.FAKE_AGY_LOG, c: process.env.FAKE_CLAUDE_LOG };
  process.env.FAKE_AGY_LOG = agyLog; process.env.FAKE_CLAUDE_LOG = claudeLog;
  try { return await fn({ agy: () => readLog(agyLog), claude: () => readLog(claudeLog) }); } finally {
    for (const [k, v] of [['FAKE_AGY_LOG', old.a], ['FAKE_CLAUDE_LOG', old.c]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const post = (s, p, body, key = s.keys.normal) => s.call(p, { method: 'POST', key, body });

test('chat 封鎖的 model（fable 各種寫法）：400 bad_model、記一筆、不碰任何帳號', async () => {
  const s = await boot({ claudeNames: ['c'], usage: { c: claudeUsage(0, 0) }, extra: { blockedModels: ['secret-model'] } });
  await withLogs(s, async (logs) => {
    let n = 0;
    for (const model of ['fable', 'FABLE', 'claude-fable-5', 'fable[1m]', ' Fable ', 'secret-model']) {
      const r = await post(s, '/v1/chat', chatBody({ model }));
      assert.equal(r.status, 400, model);
      assert.deepEqual(r.json, { ok: false, reason: 'bad_model' });
      const rows = s.db.requests.list();
      assert.equal(rows.length, ++n, model);
      assert.equal(rows[0].reason, 'bad_model');
      assert.equal(rows[0].ok, 0);
    }
    assert.equal(logs.agy().length, 0);
    assert.equal(logs.claude().length, 0);
  });
  await s.stop();
});

test('chat 空字串或全空白的 model：400', async () => {
  const s = await boot({ claudeNames: ['c'] });
  for (const model of ['', '   ', '\t\n']) assert.equal((await post(s, '/v1/chat', chatBody({ model }))).status, 400, JSON.stringify(model));
  await s.stop();
});

test('chat haiku 派 claude 帳號、紀錄 provider 為 claude；一般 model 不會派到 claude 帳號', async () => {
  const s = await boot({ names: ['a'], claudeNames: ['c'], usage: { c: claudeUsage(0, 0) } });
  await withLogs(s, async (logs) => {
    const r = await post(s, '/v1/chat', chatBody({ model: 'haiku' }));
    assert.equal(r.status, 200, s.text);
    assert.equal(r.json.account, 'c');
    assert.equal(s.db.requests.list()[0].provider, 'claude');
    assert.equal(logs.agy().length, 0);
    const r2 = await post(s, '/v1/chat', chatBody({ model: 'gemini-x' }));
    assert.equal(r2.status, 200);
    assert.equal(r2.json.account, 'a');
    assert.equal(s.db.requests.list()[0].provider, 'agy');
    assert.equal(logs.claude().filter((l) => l.args.includes('gemini-x')).length, 0);
  });
  await s.stop();
});

test('lease：封鎖的 model 400 bad_model、provider 不認得 400、沒有帳號允許該 model 400 bad_model', async () => {
  const s = await boot({ names: ['a'], claudeNames: ['c'], usage: { c: claudeUsage(0, 0) } });
  const r = await post(s, '/v1/lease', { task: 't', provider: 'claude', model: 'fable', waitSec: 0 });
  assert.equal(r.status, 400);
  assert.equal(r.json.reason, 'bad_model');
  assert.equal((await post(s, '/v1/lease', { task: 't', provider: 'claude', model: 'fable[1m]', waitSec: 0 })).json.reason, 'bad_model');
  const x = await post(s, '/v1/lease', { task: 't', provider: 'x', waitSec: 0 });
  assert.equal(x.status, 400);
  assert.equal(x.json.reason, 'bad_request');
  assert.equal((await post(s, '/v1/lease', { task: 't', provider: 'claude', model: 'opus', waitSec: 0 })).status, 400, 'c 不允許 opus');
  assert.equal((await post(s, '/v1/lease', { task: 't', model: '  ', waitSec: 0 })).status, 400);
  assert.equal(s.db.leases.open().length, 0);
  await s.stop();
});

test('lease：不帶 provider 借到 agy 帳號；provider claude 借到 claude 帳號；回應帶 provider', async () => {
  const s = await boot({ names: ['a'], claudeNames: ['c'], usage: { c: claudeUsage(0, 0) } });
  const l = await post(s, '/v1/lease', { task: 't', waitSec: 0 });
  assert.equal(l.status, 200);
  assert.equal(l.json.account, 'a');
  assert.equal(l.json.provider, 'agy');
  const l2 = await post(s, '/v1/lease', { task: 't', provider: 'claude', model: 'sonnet', waitSec: 0 });
  assert.equal(l2.status, 200, l2.text);
  assert.equal(l2.json.account, 'c');
  assert.equal(l2.json.provider, 'claude');
  await s.stop();
});

test('lease：strict 只有 true 才算', async () => {
  const s = await boot({ claudeNames: ['c'], names: [], usage: { c: claudeUsage(0, 100) } }); // 週剩 0：低於保留線
  const strict = await post(s, '/v1/lease', { task: 't', provider: 'claude', model: 'sonnet', strict: true, waitSec: 0 }, s.keys.priority);
  assert.equal(strict.status, 429);
  const str = await post(s, '/v1/lease', { task: 't', provider: 'claude', model: 'sonnet', strict: 'true', waitSec: 0 }, s.keys.priority);
  assert.equal(str.status, 200, '字串 "true" 不算 strict');
  await s.stop();
});

test('lease：prefer 要是最多 10 個非空字串的陣列，其他都 400', async () => {
  const s = await boot({ claudeNames: ['c'], names: [], usage: { c: claudeUsage(0, 0) } });
  const bads = ['c', 5, {}, [1], [''], ['  '], [null], ['c', ['d']], Array.from({ length: 11 }, (_, i) => 'x' + i)];
  for (const prefer of bads) {
    const r = await post(s, '/v1/lease', { task: 't', provider: 'claude', model: 'sonnet', prefer, waitSec: 0 });
    assert.equal(r.status, 400, JSON.stringify(prefer));
    assert.equal(r.json.reason, 'bad_request');
  }
  assert.equal(s.db.leases.open().length, 0, '壞的 prefer 不會借出');
  const ok = await post(s, '/v1/lease', { task: 't', provider: 'claude', model: 'sonnet', prefer: Array.from({ length: 10 }, (_, i) => 'x' + i), waitSec: 0 });
  assert.equal(ok.status, 200, '10 個、不認得的名字照常借');
  await s.stop();
});

test('lease：prefer 讓指定帳號先借；不帶 prefer 照一般排序；null 當沒給', async () => {
  const resets = (d) => `Current session: 0% used\nCurrent week (all models): 10% used \u00b7 resets Dec ${d}, 1pm (Asia/Taipei)\n`;
  const s = await boot({ claudeNames: ['c', 'd'], names: [], usage: { c: resets(28), d: resets(20) } });
  const plain = await post(s, '/v1/lease', { task: 't', provider: 'claude', model: 'sonnet', waitSec: 0 });
  assert.equal(plain.json.account, 'd');
  await post(s, `/v1/lease/${plain.json.leaseId}/return`, { ok: true });
  const nul = await post(s, '/v1/lease', { task: 't', provider: 'claude', model: 'sonnet', prefer: null, waitSec: 0 });
  assert.equal(nul.json.account, 'd');
  await post(s, `/v1/lease/${nul.json.leaseId}/return`, { ok: true });
  const pref = await post(s, '/v1/lease', { task: 't', provider: 'claude', model: 'sonnet', prefer: ['c'], waitSec: 0 });
  assert.equal(pref.status, 200, pref.text);
  assert.equal(pref.json.account, 'c');
  await s.stop();
});

test('/v1/accounts 帶 provider、不含 label 與 home', async () => {
  const s = await boot({ names: ['a'], claudeNames: ['c'] });
  s.accounts[0].label = 'SECRET-LABEL';
  const r = await s.call('/v1/accounts', { key: s.keys.normal });
  assert.deepEqual(r.json.map((x) => [x.name, x.provider]), [['a', 'agy'], ['c', 'claude']]);
  for (const bad of ['SECRET-LABEL', 'label', 'home', s.root]) assert.ok(!r.text.includes(bad), bad);
  await s.stop();
});

test('沒有 providers 也沒有 provider 時 createApi 仍能建（相容只給 provider）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'api-test-'));
  const db = openDb(root);
  const config = { accounts: [], thresholds: { min5h: 15, reserveWeek: 20 }, dataDir: root };
  const pool = await createPool({ config, db, provider });
  const api = createApi({ config, db, pool, provider });
  assert.ok(api.server);
  pool.close();
});

// 測試用的假圖：只有檔頭加幾個位元組，不是真實圖片
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const fakeImg = (head = PNG_HEAD, n = 100) => Buffer.concat([head, Buffer.alloc(n, 7)]).toString('base64');
const JPG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const WEBP_HEAD = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP')]);

test('chat 帶圖派 claude：圖從 stdin 送到 CLI；請求紀錄只寫「附圖 N KB」不存 base64', async () => {
  const s = await boot({ names: ['a'], claudeNames: ['c'], usage: { c: claudeUsage(0, 0) } });
  await withLogs(s, async (logs) => {
    const data = fakeImg(PNG_HEAD, 3000);
    const r = await post(s, '/v1/chat', chatBody({ model: 'sonnet', image: { data, type: 'png' } }));
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.text, `saw 1 image/png ${3008}`);
    const row = s.db.requests.list()[0];
    assert.equal(row.ok, 1);
    assert.match(row.prompt, /^SECRET-PROMPT\n\[附圖 png 3 KB\]$/);
    assert.ok(!row.prompt.includes(data.slice(0, 40)));
    for (const [t, head, mt] of [['jpeg', JPG_HEAD, 'image/jpeg'], ['webp', WEBP_HEAD, 'image/webp']]) {
      const r2 = await post(s, '/v1/chat', chatBody({ model: 'sonnet', image: { data: fakeImg(head, 10), type: t } }));
      assert.equal(r2.status, 200, t);
      assert.match(r2.json.text, new RegExp(`^saw 1 ${mt} `));
    }
    // 沒帶圖：照舊走一般 json 輸出
    const r3 = await post(s, '/v1/chat', chatBody({ model: 'sonnet' }));
    assert.equal(r3.json.text, 'hello');
    assert.ok(logs.claude().at(-1).args.includes('json'));
  });
  await s.stop();
});

test('chat 帶圖派 agy：400 image_unsupported、不呼叫 agy、記一筆', async () => {
  const s = await boot({ names: ['a'] });
  await withLogs(s, async (logs) => {
    const before = logs.agy().length;
    const r = await post(s, '/v1/chat', chatBody({ model: 'gemini-x', image: { data: fakeImg(), type: 'png' } }));
    assert.equal(r.status, 400);
    assert.deepEqual(r.json, { ok: false, reason: 'image_unsupported' });
    assert.equal(logs.agy().length, before);
    const row = s.db.requests.list()[0];
    assert.equal(row.reason, 'image_unsupported');
    assert.ok(!row.prompt.includes(fakeImg().slice(0, 20)));
  });
  await s.stop();
});

test('chat 圖片資料不對：400 bad_image／image_too_large，不碰帳號', async () => {
  const s = await boot({ names: ['a'], claudeNames: ['c'], usage: { c: claudeUsage(0, 0) } });
  await withLogs(s, async (logs) => {
    const before = logs.claude().length;
    const bad = [
      'not-an-object',
      { data: fakeImg(), type: 'gif' },
      { data: fakeImg() },
      { data: 123, type: 'png' },
      { data: '', type: 'png' },
      { data: '這不是base64!!', type: 'png' },
      { data: fakeImg(JPG_HEAD), type: 'png' }, // 檔頭跟 type 對不上
      { data: Buffer.from('plain text').toString('base64'), type: 'jpeg' },
    ];
    for (const image of bad) {
      const r = await post(s, '/v1/chat', chatBody({ model: 'sonnet', image }));
      assert.equal(r.status, 400, JSON.stringify(image).slice(0, 60));
      assert.deepEqual(r.json, { ok: false, reason: 'bad_image' });
    }
    const big = await post(s, '/v1/chat', chatBody({ model: 'sonnet', image: { data: fakeImg(PNG_HEAD, 2 * 1024 * 1024), type: 'png' } }));
    assert.equal(big.status, 400);
    assert.deepEqual(big.json, { ok: false, reason: 'image_too_large' });
    assert.equal(logs.claude().length, before);
    // image: null 當沒帶
    const ok = await post(s, '/v1/chat', chatBody({ model: 'sonnet', image: null }));
    assert.equal(ok.status, 200);
  });
  await s.stop();
});

test('chat：prefer 讓指定帳號先跑（兩個方向都測）；格式不對 400', async () => {
  const s = await boot({ names: [], claudeNames: ['c', 'd'], usage: { c: claudeUsage(0, 0), d: claudeUsage(0, 0) } });
  for (const want of ['c', 'd', 'c']) {
    const r = await post(s, '/v1/chat', chatBody({ model: 'sonnet', prefer: [want] }));
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.account, want);
  }
  for (const prefer of ['c', [1], [''], Array(11).fill('c')]) {
    const r = await post(s, '/v1/chat', chatBody({ model: 'sonnet', prefer }));
    assert.equal(r.status, 400, JSON.stringify(prefer));
  }
  await s.stop();
});

// ── only：只在指定帳號裡挑，都不可用就回失敗，不換到別的帳號（12-10 茶館看圖只准帳號 c）──
const cdBoot = (extra = {}) => boot({ names: [], claudeNames: ['c', 'd'], usage: { c: claudeUsage(0, 0), d: claudeUsage(0, 0) }, ...extra });

test('chat only：只由指定帳號回答；c 被鎖住回 429 busy、c 額度用完回失敗，都不落到 d', async () => {
  const s = await cdBoot();
  for (let i = 0; i < 3; i++) {
    const r = await post(s, '/v1/chat', chatBody({ model: 'sonnet', only: ['c'] }));
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.account, 'c');
  }
  const c = s.accounts.find((a) => a.name === 'c');
  const rel = await holdExternally(c.lockFile);
  try {
    const r = await post(s, '/v1/chat', chatBody({ model: 'sonnet', only: ['c'], waitSec: 0 }));
    assert.equal(r.status, 429, r.text);
    assert.equal(r.json.reason, 'busy');
    // 負控制：不帶 only 就換 d 跑
    const r2 = await post(s, '/v1/chat', chatBody({ model: 'sonnet', waitSec: 0 }));
    assert.equal(r2.json.account, 'd');
  } finally { await rel(); }
  await s.stop();
  const s2 = await cdBoot({ mode: { c: 'quota' } });
  const r3 = await post(s2, '/v1/chat', chatBody({ model: 'sonnet', only: ['c'], waitSec: 0 }));
  assert.equal(r3.json.ok, false, r3.text);
  assert.notEqual(r3.json.account, 'd');
  assert.ok(s2.db.requests.list().every((x) => x.account !== 'd'), '紀錄裡不能有 d');
  await s2.stop();
});

test('chat only：指定的帳號都不存在或不允許這個 model 回 400 no_account；格式不對 400 bad_request', async () => {
  const s = await cdBoot({ names: ['a'] });
  for (const only of [['x'], ['a']]) { // a 是 agy 帳號，不跑 sonnet
    const r = await post(s, '/v1/chat', chatBody({ model: 'sonnet', only }));
    assert.equal(r.status, 400, JSON.stringify(only));
    assert.deepEqual(r.json, { ok: false, reason: 'no_account' });
  }
  for (const only of ['c', [1], [''], Array(11).fill('c')]) {
    const r = await post(s, '/v1/chat', chatBody({ model: 'sonnet', only }));
    assert.equal(r.status, 400, JSON.stringify(only));
    assert.equal(r.json.reason, 'bad_request');
  }
  // [] 與 null 當沒給
  for (const only of [[], null]) assert.equal((await post(s, '/v1/chat', chatBody({ model: 'sonnet', only }))).status, 200);
  await s.stop();
});

test('lease only：只借指定帳號；它借出中就回 busy，不借別的', async () => {
  const s = await cdBoot();
  const l1 = await post(s, '/v1/lease', { task: 't', provider: 'claude', only: ['d'], waitSec: 0 });
  assert.equal(l1.status, 200, l1.text);
  assert.equal(l1.json.account, 'd');
  const l2 = await post(s, '/v1/lease', { task: 't', provider: 'claude', only: ['d'], waitSec: 0 });
  assert.equal(l2.status, 429, l2.text);
  assert.equal(l2.json.reason, 'busy');
  const l3 = await post(s, '/v1/lease', { task: 't', provider: 'claude', only: ['zz'], waitSec: 0 });
  assert.deepEqual([l3.status, l3.json.reason], [400, 'no_account']);
  await s.stop();
});

test('lean:true：agy 帶 --agent leanjson、claude 帶 --system-prompt；紀錄只記旗標', async () => {
  const s = await boot({ names: ['a'], claudeNames: ['c'], usage: { c: claudeUsage(0, 0) } });
  await withLogs(s, async (logs) => {
    const r = await post(s, '/v1/chat', chatBody({ lean: true }));
    assert.equal(r.status, 200);
    const a = logs.agy().filter((x) => x[0] === '--model').pop();
    assert.equal(a[a.indexOf('--agent') + 1], 'leanjson');
    assert.deepEqual(JSON.parse(a[a.indexOf('--settings') + 1]), { trustedWorkspaces: [provider.leanWorkspace] });
    assert.equal(s.db.requests.list()[0].lean, 1);
    const c = await post(s, '/v1/chat', chatBody({ model: 'haiku', lean: true }));
    assert.equal(c.status, 200);
    const cl = logs.claude().pop();
    assert.ok(cl.args.includes('--system-prompt') && cl.args.includes('--disable-slash-commands'));
    assert.equal(s.db.requests.list()[0].lean, 1);
  });
  await s.stop();
});

test('負控制：沒帶 lean 或 lean:false，agy／claude 參數照舊、紀錄 lean 為 0', async () => {
  const s = await boot({ names: ['a'], claudeNames: ['c'], usage: { c: claudeUsage(0, 0) } });
  await withLogs(s, async (logs) => {
    for (const extra of [{}, { lean: false }, { lean: null }]) {
      assert.equal((await post(s, '/v1/chat', chatBody(extra))).status, 200);
      const a = logs.agy().filter((x) => x[0] === '--model').pop();
      assert.deepEqual(a, ['--model', 'm', '--print-timeout', '10s', '--output-format', 'json', '-p', 'SECRET-PROMPT']);
      assert.equal(s.db.requests.list()[0].lean, 0);
      assert.equal((await post(s, '/v1/chat', chatBody({ model: 'haiku', ...extra }))).status, 200);
      const cl = logs.claude().pop();
      assert.ok(!cl.args.includes('--system-prompt') && !cl.args.includes('--disable-slash-commands'));
    }
  });
  await s.stop();
});

test('lean 不是布林值回 400 bad_request，不碰帳號', async () => {
  const s = await boot();
  await withLogs(s, async (logs) => {
    for (const lean of ['true', 1, {}]) assert.equal((await post(s, '/v1/chat', chatBody({ lean }))).status, 400);
    assert.equal(logs.agy().length, 0);
  });
  await s.stop();
});

test('不存內文的金鑰帶 lean：仍不存內文，只記旗標', async () => {
  const s = await boot();
  const k = s.db.keys.create('nc', 'normal', null, { noContent: true }).key;
  assert.equal((await post(s, '/v1/chat', chatBody({ lean: true }), k)).status, 200);
  const row = s.db.requests.list()[0];
  assert.equal(row.lean, 1);
  assert.equal(row.prompt, null);
  assert.equal(row.response, null);
  await s.stop();
});
