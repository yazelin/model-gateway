import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { createPool } from '../src/pool.mjs';
import * as agy from '../src/providers/agy.mjs';
import * as claude from '../src/providers/claude.mjs';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agy.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pool-test-'));
const provider = { ...agy, bin };

const usageText = (five, week, fiveReset, weekReset) => [
  `Gemini Models\tWeekly Limit Remaining\t${week}%\t${new Date(weekReset).toISOString()}`,
  `Gemini Models\tFive Hour Limit Remaining\t${five}%\t${new Date(fiveReset).toISOString()}`,
].join('\n');

// 建兩個帳號（a、b）的暫存環境。每個帳號一個 HOME 與一把鎖檔。
function setup({ names = ['a', 'b'], usage = {}, mode = {}, now, extra = {}, homes = {} } = {}) {
  const root = tmp();
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const accounts = names.map((name) => {
    const home = path.join(root, 'home-' + name);
    fs.mkdirSync(home);
    if (usage[name]) fs.writeFileSync(path.join(home, 'fake-usage.txt'), usage[name]);
    if (mode[name]) fs.writeFileSync(path.join(home, 'fake-mode'), mode[name]);
    fs.writeFileSync(path.join(root, name + '.lock'), ''); // 鎖檔要事先存在
    return {
      name, provider: 'agy', home, lockFile: path.join(root, name + '.lock'),
      callerHomes: homes[name] ?? { caller: '/caller/' + name }, enabled: true, mcpOff: [],
    };
  });
  const config = { accounts, thresholds: { min5h: 15, reserveWeek: 20 }, dataDir, lockWaitSec: 2, ...extra };
  const db = openDb(dataDir, now ? { now } : {});
  return { root, dataDir, config, db, accounts };
}

// 呼叫模型的 run：記下用了哪個帳號
const runner = (calls, extra = {}) => (acc) => {
  calls.push(acc.name);
  return agy.chat({ bin, home: acc.home, model: 'm', prompt: 'x', timeoutSec: 10, mcpOff: acc.mcpOff, mcpStateFile: acc.mcpStateFile, ...extra });
};

// 主機上另一個程序拿住鎖檔（模擬退回路徑）；回傳放開的函式
async function holdExternally(lockFile) {
  const p = spawn('flock', [lockFile, '-c', 'echo locked; exec cat >/dev/null'], { stdio: ['pipe', 'pipe', 'ignore'] });
  await new Promise((resolve) => p.stdout.once('data', resolve));
  const exited = new Promise((resolve) => p.once('exit', resolve));
  return () => { p.stdin.end(); return exited; }; // 可重複呼叫
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 列出帶某些參數、在等或拿著這把鎖的 flock 程序 pid
const flockPids = (pattern) => {
  const r = spawnSync('pgrep', ['-f', '--', pattern], { encoding: 'utf8' });
  return r.stdout.trim().split('\n').filter(Boolean).map(Number);
};
const lockFree = (lockFile) => spawnSync('flock', ['-n', lockFile, '-c', 'true']).status === 0;

const withEnv = async (vars, fn) => {
  const old = {};
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; process.env[k] = vars[k]; }
  try { return await fn(); } finally { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
};

test('同一帳號兩個 withAccount 同時呼叫，最大同時數是 1', async () => {
  const s = setup({ names: ['a'] });
  const conc = path.join(s.root, 'conc');
  await withEnv({ FAKE_AGY_MODE: 'sleep', FAKE_AGY_SLEEP: '0.5', FAKE_AGY_CONC: conc }, async () => {
    const pool = await createPool({ config: { ...s.config, lockWaitSec: 10 }, db: s.db, provider });
    const calls = [];
    const [r1, r2] = await Promise.all([
      pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls) }),
      pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls) }),
    ]);
    pool.close();
    // sleep 模式不印 JSON，所以是 bad_output；這裡只看有沒有同時跑
    assert.equal(r1.account, 'a');
    assert.equal(r2.account, 'a');
    assert.deepEqual(calls, ['a', 'a']);
    const counts = fs.readFileSync(conc, 'utf8').trim().split('\n').map(Number);
    assert.equal(Math.max(...counts), 1);
  });
});

test('A 被借出時 withAccount 用 B；lease 回 homes', async () => {
  const s = setup();
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10, where: 'box' });
  assert.equal(l.account, 'a');
  assert.deepEqual(l.homes, { caller: '/caller/a' });
  assert.ok(l.leaseId);
  assert.equal(lockFree(s.accounts[0].lockFile), false, '借出期間真的握著 flock');
  const calls = [];
  const r = await pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls) });
  assert.equal(r.ok, true);
  assert.equal(r.account, 'b');
  assert.deepEqual(calls, ['b']);
  assert.deepEqual(pool.returnLease(l.leaseId, { ok: true, ms: 100 }), { ok: true });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(lockFree(s.accounts[0].lockFile), true);
  assert.equal(s.db.leases.list()[0].outcome, 'ok');
  assert.equal(s.db.leases.list()[0].ms, 100);
  pool.close();
});

// .11 的實際設定：c 只有 host，d 有 host／jinn／jinn-host（2026-12-07 Jinn 借到 c 拿不到 home 的事故）
const liveHomes = {
  c: { host: '/host/c' },
  d: { host: '/host/d', jinn: '/config/claude-d', 'jinn-host': '/host/d' },
};

test('where 是某帳號 callerHomes 的鍵：只借有這個 home 的帳號（jinn 只會借到 d，不會借到 c）', async () => {
  const s = setup({ names: ['c', 'd'], homes: liveHomes });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  try {
    const l = await pool.lease({ keyClass: 'normal', task: 'jinn', minutes: 10, where: 'jinn', waitSec: 0 });
    assert.equal(l.account, 'd');
    assert.equal(l.homes.jinn, '/config/claude-d');
    // d 借出中：同樣 where 再借不能退到 c，要回 busy＋retryAt
    const l2 = await pool.lease({ keyClass: 'normal', task: 'jinn', minutes: 10, where: 'jinn-host', waitSec: 0 });
    assert.equal(l2.ok, false);
    assert.equal(l2.reason, 'busy');
    assert.ok(l2.retryAt > 0);
    assert.equal(lockFree(s.accounts[0].lockFile), true, 'c 沒被借');
  } finally { pool.close(); }
});

test('where 是 callerHomes 的鍵但同 provider 沒有帳號有：回 no_home，不借、不拿鎖', async () => {
  const s = setup({ names: ['c', 'd'], homes: { c: { host: '/host/c' }, d: { host: '/host/d', jinn: '' } } });
  const extraAcc = { ...s.accounts[0], name: 'x', provider: 'claude', callerHomes: { jinn: '/config/x' }, lockFile: path.join(s.root, 'x.lock') };
  fs.writeFileSync(extraAcc.lockFile, '');
  const pool = await createPool({ config: { ...s.config, accounts: [...s.accounts, extraAcc] }, db: s.db, providers: { agy: provider, claude: provider } });
  try {
    const l = await pool.lease({ keyClass: 'normal', task: 'jinn', minutes: 10, where: 'jinn', waitSec: 0 });
    assert.deepEqual(l, { ok: false, reason: 'no_home' });
    assert.equal(lockFree(s.accounts[0].lockFile), true);
    assert.equal(lockFree(s.accounts[1].lockFile), true);
    assert.equal(s.db.leases.list().length, 0);
  } finally { pool.close(); }
});

test('where 照舊可借：box 是兩個帳號都有的鍵；不是任何帳號鍵的 where（repair、kb-exp）只當標籤', async () => {
  const s = setup({ names: ['a', 'b'], homes: { a: { glitch: '/config', box: '/home/user' }, b: { glitch: '/config/b', box: '/w/b' } } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10, where: 'box', waitSec: 0 });
  assert.equal(l.account, 'a');
  assert.equal(l.homes.box, '/home/user');
  const l2 = await pool.lease({ keyClass: 'normal', task: '修理', minutes: 10, where: 'repair', waitSec: 0 });
  assert.equal(l2.account, 'b');
  pool.close();
});

test('借出逾時（minutes＋5 分鐘）後 sweep 收回並放開鎖', async () => {
  let t = Date.parse('2026-11-30T00:00:00Z');
  const now = () => t;
  const s = setup({ now });
  const pool = await createPool({ config: s.config, db: s.db, provider, now });
  const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 1, where: 'local' });
  t += 5.5 * 60e3; // 還沒超過 1＋5 分鐘
  await pool.sweep();
  assert.equal(lockFree(s.accounts[0].lockFile), false);
  assert.equal(s.db.leases.open().length, 1);
  t += 1 * 60e3;
  await pool.sweep();
  assert.equal(lockFree(s.accounts[0].lockFile), true);
  assert.equal(s.db.leases.open().length, 0);
  assert.equal(s.db.leases.list()[0].outcome, 'timeout');
  assert.deepEqual(pool.returnLease(l.leaseId, { ok: true }), { ok: false, reason: 'reclaimed' }, '收回後再歸還回 reclaimed');
  assert.deepEqual(pool.returnLease(99999, { ok: true }), { ok: false, reason: 'not_found' });
  pool.close();
});

test('重開後：已過期（minutes＋5 分鐘）的未歸還借據標成 restart、不拿鎖', async () => {
  let t = Date.parse('2026-11-30T00:00:00Z');
  const now = () => t;
  const s = setup({ now });
  const pool = await createPool({ config: s.config, db: s.db, provider, now });
  await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 1 });
  pool.close(); // 模擬閘道停掉，借據沒歸還
  await sleep(100);
  assert.equal(s.db.leases.open().length, 1);
  t += 6 * 60e3; // 剛好 1＋5 分鐘：已過期
  const pool2 = await createPool({ config: s.config, db: s.db, provider, now });
  await pool2.ready;
  assert.equal(s.db.leases.open().length, 0);
  assert.equal(s.db.leases.list()[0].outcome, 'restart');
  assert.equal(lockFree(s.accounts[0].lockFile), true);
  pool2.close();
});

test('重開後：沒過期的借據重新拿鎖並握到歸還；歸還成功、鎖放開', async () => {
  const s = setup();
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10, keyId: 7 });
  assert.equal(l.account, 'a');
  pool.close();
  await sleep(100);
  const pool2 = await createPool({ config: s.config, db: s.db, provider });
  try {
    await pool2.ready;
    assert.equal(lockFree(s.accounts[0].lockFile), false, '重開後仍握著 a 的鎖');
    assert.equal(s.db.leases.open().length, 1, '借據還開著');
    assert.equal((await pool2.status()).find((x) => x.name === 'a').leased, true);
    const r = await pool2.withAccount({ keyClass: 'normal', task: 't', run: runner([]), waitSec: 0 });
    assert.equal(r.account, 'b', 'a 不會再交給別人');
    assert.deepEqual(pool2.returnLease(l.leaseId, { ok: true, ms: 5, keyId: 7 }), { ok: true });
    await sleep(100);
    assert.equal(lockFree(s.accounts[0].lockFile), true);
    assert.equal(s.db.leases.list()[0].outcome, 'ok');
  } finally { pool2.close(); }
});

test('重開後：沒過期但鎖被別人拿著、等不到：標成 restart', async () => {
  const s = setup({ names: ['a'] });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10 });
  pool.close();
  await sleep(100);
  const relA = await holdExternally(s.accounts[0].lockFile);
  try {
    const pool2 = await createPool({ config: { ...s.config, lockWaitSec: 1 }, db: s.db, provider });
    await pool2.ready;
    assert.equal(s.db.leases.open().length, 0);
    assert.equal(s.db.leases.list()[0].outcome, 'restart');
    pool2.close();
  } finally { await relA(); }
});

test('重開後：重新拿鎖之前不交出那個帳號；拿到後照原本的到期時間收回', async () => {
  let t = Date.parse('2026-11-30T00:00:00Z');
  const now = () => t;
  const s = setup({ now });
  const pool = await createPool({ config: s.config, db: s.db, provider, now });
  const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10 });
  pool.close();
  await sleep(100);
  const relA = await holdExternally(s.accounts[0].lockFile);
  t += 3 * 60e3;
  const pool2 = await createPool({ config: { ...s.config, lockWaitSec: 10 }, db: s.db, provider, now });
  try {
    assert.equal((await pool2.status()).find((x) => x.name === 'a').restoring, true);
    const l2 = await pool2.lease({ keyClass: 'normal', task: 'x', minutes: 5, waitSec: 0 });
    assert.equal(l2.account, 'b');
    pool2.returnLease(l2.leaseId, { ok: true });
    await relA();
    await pool2.ready;
    assert.equal(lockFree(s.accounts[0].lockFile), false);
    t += 11 * 60e3; // 從原本借出算起 14 分鐘，超過 10＋5 分鐘還差 1 分鐘
    await pool2.sweep();
    assert.equal(lockFree(s.accounts[0].lockFile), false);
    t += 2 * 60e3;
    await pool2.sweep();
    await sleep(100);
    assert.equal(lockFree(s.accounts[0].lockFile), true);
    assert.equal(s.db.leases.list().find((x) => x.id === l.leaseId).outcome, 'timeout');
  } finally { pool2.close(); await relA(); }
});

test('補：重開接回借據時不跑 restoreMcp（借用者可能正在用）；歸還後先由 chat 開頭還原，還原前不借給別人', async () => {
  const s = setup({ names: ['a'] });
  s.config.accounts[0].mcpOff = ['s1'];
  const mcp = path.join(s.root, 'mcp-state.json');
  const stateFile = path.join(s.dataDir, 'mcp-a.json');
  await withEnv({ FAKE_AGY_MCP_STATE: mcp }, async () => {
    const pool = await createPool({ config: s.config, db: s.db, provider });
    const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10 });
    pool.close();
    await sleep(100);
    // 閘道當掉前留下的狀態檔：s1 被它關掉了
    fs.writeFileSync(mcp, JSON.stringify({ s1: 'disabled' }));
    fs.writeFileSync(stateFile, JSON.stringify({ nonce: 'x', names: ['s1'] }));
    const pool2 = await createPool({ config: s.config, db: s.db, provider });
    try {
      await pool2.ready;
      assert.equal(lockFree(s.accounts[0].lockFile), false, '接回借據、握著鎖');
      assert.deepEqual(JSON.parse(fs.readFileSync(mcp, 'utf8')), { s1: 'disabled' }, '借出中不動 MCP');
      assert.equal(fs.existsSync(stateFile), true);
      assert.deepEqual(pool2.returnLease(l.leaseId, { ok: true }), { ok: true });
      await sleep(100);
      const l2 = await pool2.lease({ keyClass: 'normal', task: 'x', minutes: 5, waitSec: 0 });
      assert.equal(l2.reason, 'busy', '還原前不借出');
      const calls = [];
      const r = await pool2.withAccount({ keyClass: 'normal', task: 't', run: runner(calls), waitSec: 0 });
      assert.equal(r.ok, true);
      assert.equal(fs.existsSync(stateFile), false, 'chat 開頭還原了');
      assert.equal(JSON.parse(fs.readFileSync(mcp, 'utf8')).s1, 'enabled');
      const l3 = await pool2.lease({ keyClass: 'normal', task: 'y', minutes: 5, waitSec: 0 });
      assert.equal(l3.account, 'a', '還原後可以借');
      pool2.returnLease(l3.leaseId, { ok: true });
    } finally { pool2.close(); }
  });
});

test('重開後還在等鎖時就歸還：記成歸還，拿到鎖後立刻放掉', async () => {
  const s = setup({ names: ['a'] });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10, keyId: 3 });
  pool.close();
  await sleep(100);
  const relA = await holdExternally(s.accounts[0].lockFile);
  const pool2 = await createPool({ config: { ...s.config, lockWaitSec: 10 }, db: s.db, provider });
  try {
    assert.deepEqual(pool2.returnLease(l.leaseId, { ok: true, ms: 9, keyId: 4 }), { ok: false, reason: 'not_owner' });
    assert.deepEqual(pool2.returnLease(l.leaseId, { ok: true, ms: 9, keyId: 3 }), { ok: true });
    assert.equal(s.db.leases.list()[0].outcome, 'ok');
    await relA();
    await pool2.ready;
    await sleep(100);
    assert.equal(lockFree(s.accounts[0].lockFile), true);
  } finally { pool2.close(); await relA(); }
});

test('quota 錯誤後 A 進冷卻（到較早的重置時間）、下一次直接用 B', async () => {
  const t0 = Date.now();
  const fiveReset = t0 + 2 * 3600e3;
  const weekReset = t0 + 3 * 86400e3;
  const s = setup({
    usage: { a: usageText(80, 60, fiveReset, weekReset), b: usageText(80, 60, fiveReset, t0 + 5 * 86400e3) },
    mode: { a: 'quota' },
  });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const calls = [];
  const r = await pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls) });
  assert.equal(r.ok, true);
  assert.equal(r.account, 'b');
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(s.db.cooldowns.get('a'), fiveReset);
  const r2 = await pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls) });
  assert.equal(r2.account, 'b');
  assert.deepEqual(calls, ['a', 'b', 'b']);
  pool.close();
});

test('quota 時查不到重置時間就冷卻 1 小時', async () => {
  const s = setup({ names: ['a'], mode: { a: 'quota' } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const t0 = Date.now();
  const r = await pool.withAccount({ keyClass: 'priority', task: 't', run: runner([]) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'all_failed');
  const until = s.db.cooldowns.get('a');
  assert.ok(until >= t0 + 3600e3 && until <= Date.now() + 3600e3);
  pool.close();
});

test('主機上另一個程序先 flock 住 A 的鎖檔時，改用 B', async () => {
  const s = setup();
  const release = await holdExternally(s.accounts[0].lockFile);
  try {
    const pool = await createPool({ config: s.config, db: s.db, provider });
    const calls = [];
    const r = await pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls) });
    assert.equal(r.account, 'b');
    assert.deepEqual(calls, ['b']);
    pool.close();
  } finally { await release(); }
});

test('程序錯誤換帳號、每帳號最多一次；全部失敗回 all_failed', async () => {
  const s = setup({ mode: { a: 'error', b: 'error' } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const calls = [];
  const r = await pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls) });
  assert.deepEqual(calls.sort(), ['a', 'b']);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'all_failed');
  pool.close();
});

test('bad_model 不換帳號：每個帳號都會得到同樣結果，只試一個', async () => {
  const s = setup({ mode: { a: 'badmodel', b: 'badmodel' } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const calls = [];
  const r = await pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls) });
  assert.equal(calls.length, 1);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad_model');
  pool.close();
});

test('bad_output 不換帳號、原樣回傳', async () => {
  const s = setup({ mode: { a: 'badjson' } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const calls = [];
  const r = await pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls) });
  assert.deepEqual(calls, ['a']);
  assert.equal(r.reason, 'bad_output');
  assert.equal(r.account, 'a');
  pool.close();
});

test('pickOrder 回 reserve 時照傳；lease 也一樣', async () => {
  const t0 = Date.now();
  const u = usageText(80, 10, t0 + 3600e3, t0 + 86400e3);
  const s = setup({ usage: { a: u, b: u } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const calls = [];
  const r = await pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'reserve');
  assert.deepEqual(calls, []);
  const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 5 });
  assert.equal(l.reason, 'reserve');
  const p = await pool.withAccount({ keyClass: 'priority', task: 't', run: runner(calls) });
  assert.equal(p.ok, true);
  pool.close();
});

test('usage 顯示週額度 0 時冷卻到週重置', async () => {
  const t0 = Date.now();
  const weekReset = t0 + 2 * 86400e3;
  const s = setup({ names: ['a'], usage: { a: usageText(80, 0, t0 + 3600e3, weekReset) } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const u = await pool.usage('a');
  assert.equal(u.week, 0);
  assert.equal(s.db.cooldowns.get('a'), weekReset);
  pool.close();
});

test('usage 快取 2 分鐘；帳號忙時沿用快取；讀不到是 undefined', async () => {
  let t = Date.now();
  const now = () => t;
  const s = setup({ now });
  const homeA = s.accounts[0].home;
  fs.writeFileSync(path.join(homeA, 'fake-usage.txt'), usageText(80, 60, t + 3600e3, t + 86400e3));
  const pool = await createPool({ config: s.config, db: s.db, provider, now });
  try {
    const u1 = await pool.usage('a');
    assert.equal(u1.five, 80);
    assert.equal(u1.at, t);
    const t1 = t;
    fs.writeFileSync(path.join(homeA, 'fake-usage.txt'), usageText(50, 60, t + 3600e3, t + 86400e3));
    t += 60e3;
    assert.equal((await pool.usage('a')).five, 80, '2 分鐘內用快取');
    const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10 });
    assert.equal(l.account, 'a');
    t += 61e3; // 快取已超過 2 分鐘
    const u2 = await pool.usage('a');
    assert.equal(u2.five, 80, '借出中不查');
    assert.equal(u2.at, t1);
    pool.returnLease(l.leaseId, { ok: true });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await pool.usage('a')).five, 50, '歸還後重新查');
    assert.equal(await pool.usage('b'), undefined, 'b 沒有額度輸出');
  } finally { pool.close(); }
});

test('建立時復原殘留的 MCP 狀態檔', async () => {
  const s = setup({ names: ['a'] });
  const mcp = path.join(s.root, 'mcp-state.json');
  fs.writeFileSync(mcp, JSON.stringify({ s1: 'disabled', s2: 'enabled' }));
  const stateFile = path.join(s.dataDir, 'mcp-a.json');
  fs.writeFileSync(stateFile, JSON.stringify({ nonce: 'x', names: ['s1'] }));
  await withEnv({ FAKE_AGY_MCP_STATE: mcp }, async () => {
    const pool = await createPool({ config: s.config, db: s.db, provider });
    await pool.ready;
    assert.deepEqual(JSON.parse(fs.readFileSync(mcp, 'utf8')), { s1: 'enabled', s2: 'enabled' });
    assert.equal(fs.existsSync(stateFile), false);
    assert.equal(lockFree(s.accounts[0].lockFile), true, '復原後放開鎖');
    pool.close();
  });
});

test('run 收到的帳號帶 mcpStateFile（資料夾裡 mcp-<名稱>.json）與 mcpOff', async () => {
  const s = setup({ names: ['a'] });
  s.config.accounts[0].mcpOff = ['s1'];
  const pool = await createPool({ config: s.config, db: s.db, provider });
  let seen;
  await pool.withAccount({ keyClass: 'normal', task: 't', run: (acc) => { seen = acc; return { ok: true }; } });
  assert.equal(seen.mcpStateFile, path.join(s.dataDir, 'mcp-a.json'));
  assert.deepEqual(seen.mcpOff, ['s1']);
  pool.close();
});

// 拿著某把鎖的 flock（-n 拿到的那種）底下的 cat
const holderCat = (lockFile) => {
  for (const pid of flockPids(`flock -n ${lockFile} -c`)) {
    const r = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' });
    const kids = r.stdout.trim().split('\n').filter(Boolean).map(Number);
    if (kids.length) return kids[0];
  }
  return null;
};

test('持有者死掉：借據記 lock_lost、狀態不再顯示借出', async () => {
  const s = setup();
  const pool = await createPool({ config: s.config, db: s.db, provider });
  try {
    const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10 });
    assert.equal(l.account, 'a');
    const cat = holderCat(s.accounts[0].lockFile);
    assert.ok(cat, '找得到持有者的 cat');
    process.kill(cat, 'SIGKILL');
    await sleep(300);
    assert.equal(s.db.leases.list()[0].outcome, 'lock_lost');
    assert.equal((await pool.status()).find((x) => x.name === 'a').leased, false);
    assert.deepEqual(pool.returnLease(l.leaseId, { ok: true }), { ok: false, reason: 'lock_lost' });
  } finally { pool.close(); }
});

test('持有者死掉：withAccount 的結果標 lockLost', async () => {
  const s = setup({ names: ['a'] });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const origErr = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(' '));
  try {
    const r = await pool.withAccount({
      keyClass: 'normal', task: 't',
      run: async () => { process.kill(holderCat(s.accounts[0].lockFile), 'SIGKILL'); await sleep(300); return { ok: true, text: '秘密提示' }; },
    });
    assert.equal(r.lockLost, true);
    assert.equal(r.account, 'a');
    assert.equal(logged.length, 1);
    assert.ok(!logged[0].includes('秘密提示'));
  } finally { console.error = origErr; pool.close(); }
});

test('鎖檔不存在：拒絕啟動，錯誤只寫帳號名稱', async () => {
  const s = setup();
  fs.rmSync(s.accounts[1].lockFile);
  await assert.rejects(createPool({ config: s.config, db: s.db, provider }), (e) => {
    assert.equal(e.code, 'lockfile_missing');
    assert.ok(e.message.includes('b'));
    assert.ok(!e.message.includes(s.accounts[1].lockFile));
    return true;
  });
  assert.equal(fs.existsSync(s.accounts[1].lockFile), false, '不自動建立');
});

test('flock 跑不起來：啟動時丟 flock_unavailable', async () => {
  const s = setup();
  await assert.rejects(createPool({ config: s.config, db: s.db, provider, flockBin: path.join(s.root, 'no-such-flock') }), { code: 'flock_unavailable' });
});

test('鎖檔讀不了：啟動時丟 lockfile_unreadable', async () => {
  const s = setup();
  fs.chmodSync(s.accounts[0].lockFile, 0);
  await assert.rejects(createPool({ config: s.config, db: s.db, provider }), { code: 'lockfile_unreadable' });
});

test('第二輪不等自己借出的帳號：A 借出、B 被外部拿著，只等 B', async () => {
  const s = setup();
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const release = await holdExternally(s.accounts[1].lockFile);
  try {
    const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10 });
    assert.equal(l.account, 'a');
    const calls = [];
    const p = pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls), waitSec: 5 });
    await sleep(300);
    assert.equal(flockPids(`flock -w 5 ${s.accounts[0].lockFile}`).length, 0, '沒有在等 A');
    assert.equal(flockPids(`flock -w 5 ${s.accounts[1].lockFile}`).length, 1, '在等 B');
    await release();
    const r = await p;
    assert.equal(r.account, 'b');
  } finally { pool.close(); await release(); }
});

test('同時等所有候選：B 先空出來就用 B（即使 A 排在前面）', async () => {
  const s = setup();
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const relA = await holdExternally(s.accounts[0].lockFile);
  const relB = await holdExternally(s.accounts[1].lockFile);
  try {
    const t0 = Date.now();
    const p = pool.withAccount({ keyClass: 'normal', task: 't', run: runner([]), waitSec: 10 });
    await sleep(300);
    await relB();
    const r = await p;
    assert.equal(r.account, 'b');
    assert.ok(Date.now() - t0 < 3000);
    await sleep(100);
    assert.equal(flockPids(`flock -w 10 ${s.accounts[0].lockFile}`).length, 0, '等 A 的 flock 已取消');
  } finally { pool.close(); await relA(); await relB(); }
});

test('waitSec:0 時兩個都被外部拿著就立刻回', async () => {
  const s = setup();
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const relA = await holdExternally(s.accounts[0].lockFile);
  const relB = await holdExternally(s.accounts[1].lockFile);
  try {
    const t0 = Date.now();
    const r = await pool.withAccount({ keyClass: 'normal', task: 't', run: runner([]), waitSec: 0 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'busy', '沒試到任何帳號是 busy，不是 all_failed');
    assert.ok(r.retryAt >= t0 + 59e3 && r.retryAt <= Date.now() + 60e3, '沒有借出時 retryAt 約為 60 秒後');
    assert.ok(Date.now() - t0 < 1000);
    const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 5, waitSec: 0 });
    assert.equal(l.reason, 'busy');
  } finally { pool.close(); await relA(); await relB(); }
});

test('等鎖時取消：回 aborted，不留 flock 子程序', async () => {
  const s = setup();
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const relA = await holdExternally(s.accounts[0].lockFile);
  const relB = await holdExternally(s.accounts[1].lockFile);
  try {
    const ac = new AbortController();
    const calls = [];
    const p = pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls), waitSec: 30, signal: ac.signal });
    await sleep(300);
    assert.equal(flockPids('flock -w 30').filter((x) => x).length >= 2, true);
    ac.abort();
    const r = await p;
    assert.equal(r.reason, 'aborted');
    assert.deepEqual(calls, []);
    await sleep(100);
    for (const a of s.accounts) assert.equal(flockPids(`flock -w 30 ${a.lockFile}`).length, 0);
  } finally { pool.close(); await relA(); await relB(); }
});

test('代跑中取消：signal 傳給 run，agy 被殺，回 aborted 不換帳號', async () => {
  const s = setup();
  const pool = await createPool({ config: s.config, db: s.db, provider });
  await withEnv({ FAKE_AGY_MODE: 'sleep', FAKE_AGY_SLEEP: '30' }, async () => {
    const ac = new AbortController();
    const calls = [];
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 500);
    const r = await pool.withAccount({
      keyClass: 'normal', task: 't', signal: ac.signal,
      run: (acc) => { calls.push(acc.name); return agy.chat({ bin, home: acc.home, model: 'm', prompt: 'x', timeoutSec: 30, signal: acc.signal }); },
    });
    assert.equal(r.reason, 'aborted');
    assert.deepEqual(calls, ['a']);
    assert.ok(Date.now() - t0 < 5000);
  });
  pool.close();
});

test('啟動還原在背景跑：還原完之前不交出那個帳號', async () => {
  const s = setup();
  const mcp = path.join(s.root, 'mcp-state.json');
  fs.writeFileSync(mcp, JSON.stringify({ s1: 'disabled' }));
  const stateFile = path.join(s.dataDir, 'mcp-a.json');
  fs.writeFileSync(stateFile, JSON.stringify({ nonce: 'x', names: ['s1'] }));
  const relA = await holdExternally(s.accounts[0].lockFile);
  await withEnv({ FAKE_AGY_MCP_STATE: mcp }, async () => {
    const t0 = Date.now();
    const pool = await createPool({ config: { ...s.config, lockWaitSec: 10 }, db: s.db, provider });
    try {
      assert.ok(Date.now() - t0 < 1000, 'createPool 不等還原');
      assert.equal((await pool.status()).find((x) => x.name === 'a').restoring, true);
      const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 5, waitSec: 0 });
      assert.equal(l.account, 'b');
      pool.returnLease(l.leaseId, { ok: true });
      await relA();
      await pool.ready;
      assert.equal(fs.existsSync(stateFile), false);
      assert.deepEqual(JSON.parse(fs.readFileSync(mcp, 'utf8')), { s1: 'enabled' });
      assert.equal((await pool.status()).find((x) => x.name === 'a').restoring, false);
    } finally { pool.close(); await relA(); }
  });
});

test('第一輪（-n）中途取消也生效：四個帳號都被拿著，2、6、10 ms 取消都在 200 ms 內回 aborted', async () => {
  const s = setup({ names: ['a', 'b', 'c', 'd'] });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const rels = [];
  for (const a of s.accounts) rels.push(await holdExternally(a.lockFile));
  try {
    for (const ms of [2, 6, 10]) {
      const ac = new AbortController();
      const t0 = Date.now();
      setTimeout(() => ac.abort(), ms);
      const r = await pool.withAccount({ keyClass: 'normal', task: 't', run: runner([]), waitSec: 3, signal: ac.signal });
      assert.equal(r.reason, 'aborted', `${ms} ms`);
      assert.ok(Date.now() - t0 < 200, `${ms} ms 取消花了 ${Date.now() - t0} ms`);
      await sleep(100);
      for (const a of s.accounts) assert.equal(flockPids(`flock -w 3 ${a.lockFile}`).length, 0, `${ms} ms 沒留等鎖的 flock`);
    }
  } finally { pool.close(); for (const r of rels) await r(); }
});

test('歸還時 ms 不是數字也不丟錯，鎖一定放開', async () => {
  const s = setup();
  const pool = await createPool({ config: s.config, db: s.db, provider });
  try {
    for (const ms of [true, [1, 2]]) {
      const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 5 });
      assert.deepEqual(pool.returnLease(l.leaseId, { ok: true, ms }), { ok: true });
      await sleep(100);
      assert.equal(lockFree(s.accounts.find((a) => a.name === l.account).lockFile), true);
      assert.equal(s.db.leases.list()[0].ms, null);
    }
  } finally { pool.close(); }
});

test('db.leases.start 丟錯時 lease 失敗但鎖一定放開', async () => {
  const s = setup({ names: ['a'] });
  const db = { ...s.db, leases: { ...s.db.leases, start: () => { throw new Error('disk'); } } };
  const pool = await createPool({ config: s.config, db, provider });
  try {
    await assert.rejects(pool.lease({ keyClass: 'normal', task: 't', minutes: 5, waitSec: 0 }), /disk/);
    assert.equal(lockFree(s.accounts[0].lockFile), true);
  } finally { pool.close(); }
});

test('拿不到鎖而有帳號借出：busy 的 retryAt 是最早的借據到期時間', async () => {
  let t = Date.parse('2026-11-30T00:00:00Z');
  const now = () => t;
  const s = setup({ now });
  const pool = await createPool({ config: s.config, db: s.db, provider, now });
  const relB = await holdExternally(s.accounts[1].lockFile);
  try {
    const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10 });
    assert.equal(l.account, 'a');
    const r = await pool.withAccount({ keyClass: 'normal', task: 't', run: runner([]), waitSec: 0 });
    assert.equal(r.reason, 'busy');
    assert.equal(r.retryAt, t + 10 * 60e3);
  } finally { pool.close(); await relB(); }
});

test('一個帳號拿不到鎖、另一個試了失敗：仍是 all_failed', async () => {
  const s = setup({ mode: { b: 'error' } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const relA = await holdExternally(s.accounts[0].lockFile);
  try {
    const calls = [];
    const r = await pool.withAccount({ keyClass: 'normal', task: 't', run: runner(calls), waitSec: 0 });
    assert.deepEqual(calls, ['b']);
    assert.equal(r.reason, 'all_failed');
  } finally { pool.close(); await relA(); }
});

test('lease 拿不到鎖：busy 帶 retryAt（沒有借出時是 60 秒後）', async () => {
  let t = Date.parse('2026-11-30T00:00:00Z');
  const now = () => t;
  const s = setup({ now });
  const pool = await createPool({ config: s.config, db: s.db, provider, now });
  const rels = [];
  for (const a of s.accounts) rels.push(await holdExternally(a.lockFile));
  try {
    const r = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 5, waitSec: 0 });
    assert.equal(r.reason, 'busy');
    assert.equal(r.retryAt, t + 60e3);
  } finally { pool.close(); for (const r of rels) await r(); }
});

test('lease 拿不到鎖而有帳號借出：busy 的 retryAt 是最早的借據到期時間', async () => {
  let t = Date.parse('2026-11-30T00:00:00Z');
  const now = () => t;
  const s = setup({ now });
  const pool = await createPool({ config: s.config, db: s.db, provider, now });
  const relB = await holdExternally(s.accounts[1].lockFile);
  try {
    const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10 });
    const r = await pool.lease({ keyClass: 'normal', task: 'x', minutes: 5, waitSec: 0 });
    assert.equal(r.reason, 'busy');
    assert.equal(r.retryAt, t + 10 * 60e3);
    pool.returnLease(l.leaseId, { ok: true });
  } finally { pool.close(); await relB(); }
});

test('歸還要用借出時的金鑰：別的金鑰回 not_owner、鎖不放', async () => {
  const s = setup({ names: ['a'] });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  try {
    const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 5, keyId: 1 });
    assert.deepEqual(pool.returnLease(l.leaseId, { ok: true, keyId: 2 }), { ok: false, reason: 'not_owner' });
    await sleep(100);
    assert.equal(lockFree(s.accounts[0].lockFile), false);
    assert.equal(s.db.leases.open().length, 1);
    assert.deepEqual(pool.returnLease(l.leaseId, { ok: true, keyId: 1 }), { ok: true });
    await sleep(100);
    assert.equal(lockFree(s.accounts[0].lockFile), true);
    assert.deepEqual(pool.returnLease(l.leaseId, { ok: true, keyId: 2 }), { ok: false, reason: 'not_found' });
  } finally { pool.close(); }
});

test('收回後才到的歸還：別的金鑰回 not_owner，借出的金鑰回 reclaimed', async () => {
  let t = Date.parse('2026-11-30T00:00:00Z');
  const now = () => t;
  const s = setup({ names: ['a'], now });
  const pool = await createPool({ config: s.config, db: s.db, provider, now });
  try {
    const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 1, keyId: 1 });
    t += 7 * 60e3;
    await pool.sweep();
    assert.deepEqual(pool.returnLease(l.leaseId, { ok: true, keyId: 2 }), { ok: false, reason: 'not_owner' });
    assert.deepEqual(pool.returnLease(l.leaseId, { ok: true, keyId: 1 }), { ok: false, reason: 'reclaimed' });
  } finally { pool.close(); }
});

// 假的排程器：記下 setInterval 的函式與間隔，測試自己呼叫；clearInterval 記下被清掉的
const fakeScheduler = () => {
  const s = { fns: [], cleared: [] };
  s.setInterval = (fn, ms) => { const h = { fn, ms, unref() { h.unrefed = true; } }; s.fns.push(h); return h; };
  s.clearInterval = (h) => { s.cleared.push(h); };
  return s;
};

test('status：快取過期也立刻回快取，不等查額度', async () => {
  let t = Date.now();
  const now = () => t;
  const s = setup({ now });
  const homeA = s.accounts[0].home;
  fs.writeFileSync(path.join(homeA, 'fake-usage.txt'), usageText(80, 60, t + 3600e3, t + 86400e3));
  const pool = await createPool({ config: s.config, db: s.db, provider, now });
  try {
    assert.equal((await pool.usage('a')).five, 80);
    fs.writeFileSync(path.join(homeA, 'fake-usage.txt'), usageText(30, 60, t + 3600e3, t + 86400e3));
    t += 3 * 3600e3;
    const t0 = Date.now();
    const st = (await pool.status()).find((x) => x.name === 'a');
    assert.ok(Date.now() - t0 < 100, `${Date.now() - t0} ms`);
    assert.equal(st.usage.five, 80, '回的是快取');
  } finally { pool.close(); }
});

test('背景更新：每 2 分鐘一次（unref），過期的閒置帳號重查；借出中的不查；close 清掉計時器', async () => {
  let t = Date.now();
  const now = () => t;
  const s = setup({ now });
  const [A, B] = s.accounts;
  fs.writeFileSync(path.join(A.home, 'fake-usage.txt'), usageText(80, 60, t + 3600e3, t + 86400e3));
  fs.writeFileSync(path.join(B.home, 'fake-usage.txt'), usageText(70, 60, t + 3600e3, t + 86400e3));
  const sch = fakeScheduler();
  const pool = await createPool({ config: s.config, db: s.db, provider, now, autoRefresh: true, scheduler: sch });
  try {
    await pool.ready;
    const timer = sch.fns.find((h) => h.ms === 2 * 60 * 1000);
    assert.ok(timer, '有 2 分鐘的計時器');
    assert.equal(timer.unrefed, true);
    await pool.refreshing; // 啟動時先在背景跑一次
    assert.equal((await pool.status()).find((x) => x.name === 'a').usage.five, 80, '啟動就查過');
    const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10 });
    assert.equal(l.account, 'a');
    fs.writeFileSync(path.join(A.home, 'fake-usage.txt'), usageText(10, 60, t + 3600e3, t + 86400e3));
    fs.writeFileSync(path.join(B.home, 'fake-usage.txt'), usageText(40, 60, t + 3600e3, t + 86400e3));
    t += 60e3;
    await timer.fn();
    assert.equal((await pool.status()).find((x) => x.name === 'b').usage.five, 70, '還沒過期不查');
    t += 2 * 60e3;
    await timer.fn();
    const st = await pool.status();
    assert.equal(st.find((x) => x.name === 'b').usage.five, 40, '過期的閒置帳號重查');
    assert.equal(st.find((x) => x.name === 'a').usage.five, 80, '借出中的不查');
    pool.returnLease(l.leaseId, { ok: true });
  } finally { pool.close(); }
  assert.ok(sch.cleared.includes(sch.fns.find((h) => h.ms === 2 * 60 * 1000)), 'close 清掉計時器');
});

test('server 啟動時開背景更新', () => {
  const src = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  assert.match(src, /createPool\(\{[^}]*autoRefresh: true/);
});

test('status：帳號借出或鎖被別人拿著時不等、回舊快取', async () => {
  let t = Date.now();
  const now = () => t;
  const s = setup({ now });
  const [A, B] = s.accounts;
  fs.writeFileSync(path.join(A.home, 'fake-usage.txt'), usageText(80, 60, t + 3600e3, t + 86400e3));
  fs.writeFileSync(path.join(B.home, 'fake-usage.txt'), usageText(70, 60, t + 3600e3, t + 86400e3));
  const pool = await createPool({ config: s.config, db: s.db, provider, now });
  let rel;
  try {
    await pool.usage('a'); await pool.usage('b');
    const at0 = t;
    fs.writeFileSync(path.join(A.home, 'fake-usage.txt'), usageText(10, 60, t + 3600e3, t + 86400e3));
    fs.writeFileSync(path.join(B.home, 'fake-usage.txt'), usageText(10, 60, t + 3600e3, t + 86400e3));
    const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10 });
    assert.equal(l.account, 'a');
    rel = await holdExternally(B.lockFile);
    t += 3 * 3600e3;
    const t0 = Date.now();
    const st = await pool.status();
    assert.ok(Date.now() - t0 < 1500, '不等鎖');
    const a = st.find((x) => x.name === 'a'), b = st.find((x) => x.name === 'b');
    assert.equal(a.usage.five, 80); assert.equal(a.usageAt, at0);
    assert.equal(b.usage.five, 70); assert.equal(b.usageAt, at0);
    pool.returnLease(l.leaseId, { ok: true });
  } finally { await rel?.(); pool.close(); }
});

// keepOneForChat：借出後至少要留一個別的帳號能代跑文字呼叫
test('keepOneForChat：a 五小時不足被排除、b 閒置：借 b 被拒（busy＋why keep_for_chat，retryAt＝a 的五小時重置）', async () => {
  const t0 = Date.now();
  const fiveReset = t0 + 2 * 3600e3;
  const s = setup({
    usage: { a: usageText(2, 60, fiveReset, t0 + 3 * 86400e3), b: usageText(80, 60, t0 + 3600e3, t0 + 4 * 86400e3) },
    extra: { keepOneForChat: true },
  });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10, waitSec: 0 });
  assert.equal(l.leaseId, undefined);
  assert.equal(l.reason, 'busy');
  assert.equal(l.why, 'keep_for_chat');
  assert.equal(l.retryAt, fiveReset);
  assert.equal(s.db.leases.open().length, 0);
  assert.ok(lockFree(s.accounts[1].lockFile), 'b 的鎖沒被握著');
  pool.close();
});

test('keepOneForChat：a、b 都可用：借得到；再借第二個被拒，retryAt＝第一張借據到期', async () => {
  const t0 = Date.now();
  const s = setup({ usage: { a: usageText(80, 60, t0 + 3600e3, t0 + 86400e3), b: usageText(80, 60, t0 + 3600e3, t0 + 86400e3) }, extra: { keepOneForChat: true } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10, waitSec: 0 });
  try {
    assert.ok(l.leaseId);
    const l2 = await pool.lease({ keyClass: 'normal', task: '試玩2', minutes: 10, waitSec: 0 });
    assert.equal(l2.reason, 'busy');
    assert.equal(l2.why, 'keep_for_chat');
    assert.ok(l2.retryAt >= t0 + 10 * 60e3 && l2.retryAt <= Date.now() + 10 * 60e3);
  } finally {
    pool.returnLease(l.leaseId, { ok: true });
    pool.close();
  }
});

test('keepOneForChat：另一個帳號正在代跑短呼叫（只被鎖住）仍算可用，借得到', async () => {
  const t0 = Date.now();
  const s = setup({ usage: { a: usageText(80, 60, t0 + 3600e3, t0 + 86400e3), b: usageText(80, 60, t0 + 3600e3, t0 + 86400e3) }, mode: { a: 'sleep' }, extra: { keepOneForChat: true } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const chat = withEnv({ FAKE_AGY_SLEEP: '1' }, () => pool.withAccount({ keyClass: 'normal', task: 't', run: runner([]) }));
  await sleep(300);
  const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10, waitSec: 0 });
  assert.equal(l.account, 'b');
  pool.returnLease(l.leaseId, { ok: true });
  await chat;
  pool.close();
});

test('keepOneForChat＋where：被 where 篩掉的同 provider 帳號（c）額度也要查，才算得出它能代跑；jinn 借得到 d', async () => {
  const t0 = Date.now();
  const u = usageText(80, 60, t0 + 3600e3, t0 + 86400e3);
  const s = setup({ names: ['c', 'd'], homes: liveHomes, usage: { c: u, d: u }, extra: { keepOneForChat: true } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  try {
    const l = await pool.lease({ keyClass: 'normal', task: 'jinn', minutes: 10, where: 'jinn', waitSec: 0 });
    assert.equal(l.account, 'd', JSON.stringify(l));
    // d 借出後，c 是最後一個能代跑的：host 借 c 要被 keep_for_chat 拒絕
    const l2 = await pool.lease({ keyClass: 'normal', task: 'host', minutes: 10, where: 'host', waitSec: 0 });
    assert.equal(l2.reason, 'busy');
    assert.equal(l2.why, 'keep_for_chat');
    pool.returnLease(l.leaseId, { ok: true });
  } finally { pool.close(); }
});

test('keepOneForChat 沒開：a 被排除、b 閒置照樣借出 b', async () => {
  const t0 = Date.now();
  const s = setup({ usage: { a: usageText(2, 60, t0 + 3600e3, t0 + 3 * 86400e3) } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10, waitSec: 0 });
  assert.equal(l.account, 'b');
  assert.equal(l.why, undefined);
  pool.returnLease(l.leaseId, { ok: true });
  pool.close();
});

test('keepOneForChat：priority 借用也照同一條規則拒絕', async () => {
  const t0 = Date.now();
  const fiveReset = t0 + 2 * 3600e3;
  const s = setup({
    usage: { a: usageText(2, 60, fiveReset, t0 + 3 * 86400e3) },
    extra: { keepOneForChat: true },
  });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const l = await pool.lease({ keyClass: 'priority', task: '試玩', minutes: 10, waitSec: 0 });
  assert.equal(l.reason, 'busy');
  assert.equal(l.why, 'keep_for_chat');
  assert.equal(l.retryAt, fiveReset);
  pool.close();
});

test('keepOneForChat：另一個帳號在冷卻：retryAt＝冷卻結束；停用的帳號不算', async () => {
  const t0 = Date.now();
  const s = setup({ names: ['a', 'b', 'c'], extra: { keepOneForChat: true } });
  s.accounts[2].enabled = false;
  s.db.cooldowns.set('a', t0 + 3600e3);
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const l = await pool.lease({ keyClass: 'priority', task: '試玩', minutes: 10, waitSec: 0 });
  assert.equal(l.why, 'keep_for_chat');
  assert.equal(l.retryAt, t0 + 3600e3);
  pool.close();
});

// ── 每個帳號一個供應商：a 是 agy；c、d 是 claude（c 只允許 haiku、sonnet，d 多 opus） ──
const claudeBin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');
const providers = { agy: provider, claude: { ...claude, bin: claudeBin } };
const C_MODELS = ['haiku', 'sonnet', 'claude-haiku-*', 'claude-sonnet-*'];
const D_MODELS = [...C_MODELS, 'opus', 'claude-opus-*'];
// claude /usage 的輸出（CLI 印已用百分比）
const claudeUsage = (fiveUsed, weekUsed) => `Current session: ${fiveUsed}% used\nCurrent week (all models): ${weekUsed}% used\n`;

// 跟 setup 一樣，但 c、d 改成 claude 帳號（home 當 CLAUDE_CONFIG_DIR）
function setupMixed(opts = {}) {
  const s = setup({ names: ['a', 'c', 'd'], ...opts });
  for (const acc of s.accounts) {
    if (acc.name !== 'c' && acc.name !== 'd') continue;
    acc.provider = 'claude';
    acc.models = acc.name === 'c' ? C_MODELS : D_MODELS;
    delete acc.mcpOff;
  }
  s.home = Object.fromEntries(s.accounts.map((x) => [x.name, x.home]));
  s.agyLog = path.join(s.root, 'agy.log');
  s.claudeLog = path.join(s.root, 'claude.log');
  return s;
}
const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const logged = (s, fn) => withEnv({ FAKE_AGY_LOG: s.agyLog, FAKE_CLAUDE_LOG: s.claudeLog }, fn);
// 依 ctx.provider 叫對應的假 CLI，記下帳號與 provider
const mixedRunner = (calls, model) => (acc) => {
  calls.push(`${acc.name}:${acc.provider}`);
  if (acc.provider === 'claude') return claude.chat({ bin: claudeBin, home: acc.home, model, prompt: 'x', timeoutSec: 10, signal: acc.signal });
  return agy.chat({ bin, home: acc.home, model, prompt: 'x', timeoutSec: 10, mcpOff: acc.mcpOff, mcpStateFile: acc.mcpStateFile });
};
const usedC = (s) => readLog(s.claudeLog).filter((l) => l.configDir === s.home.c);

test('分供應商：provider claude、model haiku 只叫假 claude；model gemini-x 只叫假 agy', async () => {
  const s = setupMixed();
  const pool = await createPool({ config: s.config, db: s.db, providers });
  try {
    await logged(s, async () => {
      const calls = [];
      const r = await pool.withAccount({ task: 't', provider: 'claude', model: 'haiku', run: mixedRunner(calls, 'haiku') });
      assert.equal(r.ok, true);
      assert.ok(['c', 'd'].includes(r.account));
      assert.deepEqual(calls, [`${r.account}:claude`], 'ctx 帶 provider');
      assert.equal(readLog(s.agyLog).length, 0, '沒叫假 agy');
      assert.ok(readLog(s.claudeLog).some((l) => l.args.includes('haiku')));
    });
    fs.rmSync(s.claudeLog, { force: true });
    await logged(s, async () => {
      const calls = [];
      const r = await pool.withAccount({ task: 't', model: 'gemini-x', run: mixedRunner(calls, 'gemini-x') });
      assert.equal(r.ok, true);
      assert.equal(r.account, 'a');
      assert.deepEqual(calls, ['a:agy']);
      assert.equal(readLog(s.claudeLog).length, 0, '沒叫假 claude（連 /usage 都沒有）');
      assert.ok(readLog(s.agyLog).length > 0);
    });
  } finally { pool.close(); }
});

test('opus：d 冷卻中回 unavailable、d 借出中回 busy、d 停用回 unavailable，c 一次都沒被叫', async () => {
  // 冷卻
  {
    const s = setupMixed();
    s.db.cooldowns.set('d', Date.now() + 3600e3);
    const pool = await createPool({ config: s.config, db: s.db, providers });
    try {
      await logged(s, async () => {
        const calls = [];
        const r = await pool.withAccount({ task: 't', provider: 'claude', model: 'opus', run: mixedRunner(calls, 'opus'), waitSec: 0 });
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'unavailable');
        const l = await pool.lease({ task: 't', provider: 'claude', model: 'claude-opus-4-1', waitSec: 0 });
        assert.equal(l.reason, 'unavailable');
        assert.deepEqual(calls, []);
      });
      assert.equal(usedC(s).length, 0, '假 claude 紀錄裡沒有 c 的設定資料夾');
    } finally { pool.close(); }
  }
  // 借出中
  {
    const s = setupMixed();
    const pool = await createPool({ config: s.config, db: s.db, providers });
    try {
      await logged(s, async () => {
        const l = await pool.lease({ task: '修理', provider: 'claude', model: 'opus', waitSec: 0 });
        assert.equal(l.account, 'd');
        const calls = [];
        const r = await pool.withAccount({ task: 't', provider: 'claude', model: 'opus', run: mixedRunner(calls, 'opus'), waitSec: 0 });
        assert.equal(r.reason, 'busy');
        const l2 = await pool.lease({ task: 't', provider: 'claude', model: 'opus', waitSec: 0 });
        assert.equal(l2.reason, 'busy');
        assert.deepEqual(calls, []);
        pool.returnLease(l.leaseId, { ok: true });
      });
      assert.equal(usedC(s).length, 0);
    } finally { pool.close(); }
  }
  // 停用
  {
    const s = setupMixed();
    s.db.accounts.setEnabled('d', false);
    const pool = await createPool({ config: s.config, db: s.db, providers });
    try {
      await logged(s, async () => {
        const calls = [];
        const r = await pool.withAccount({ task: 't', provider: 'claude', model: 'opus', run: mixedRunner(calls, 'opus'), waitSec: 0 });
        assert.equal(r.reason, 'unavailable');
        const l = await pool.lease({ task: 't', provider: 'claude', model: 'opus', waitSec: 0 });
        assert.equal(l.reason, 'unavailable');
        const ls = await pool.lease({ task: 't', provider: 'claude', model: 'opus', keyClass: 'priority', strict: true, waitSec: 0 });
        assert.equal(ls.reason, 'unavailable');
        // 不帶 strict 的 priority：沿用現有行為（全部停用時是 busy），一樣不會落到 c
        const lp = await pool.lease({ task: 't', provider: 'claude', model: 'opus', keyClass: 'priority', waitSec: 0 });
        assert.equal(lp.leaseId, undefined);
        assert.deepEqual(calls, []);
      });
      assert.equal(usedC(s).length, 0);
    } finally { pool.close(); }
  }
});

test('opus：d 冷卻中 priority 照用 d，也不會落到 c', async () => {
  const s = setupMixed();
  s.db.cooldowns.set('d', Date.now() + 3600e3);
  const pool = await createPool({ config: s.config, db: s.db, providers });
  try {
    await logged(s, async () => {
      const calls = [];
      const r = await pool.withAccount({ task: 't', provider: 'claude', model: 'opus', keyClass: 'priority', run: mixedRunner(calls, 'opus') });
      assert.equal(r.account, 'd');
      assert.deepEqual(calls, ['d:claude']);
    });
    assert.equal(usedC(s).length, 0);
  } finally { pool.close(); }
});

test('設定上沒有帳號允許該模型：bad_model（opus、claude-opus-4-1、fable 變體），什麼都不叫', async () => {
  const s = setupMixed();
  s.config.accounts = s.config.accounts.filter((x) => x.name !== 'd'); // 只有 a、c
  const pool = await createPool({ config: s.config, db: s.db, providers });
  try {
    await logged(s, async () => {
      const calls = [];
      for (const model of ['opus', 'claude-opus-4-1', ' Opus ', 'fable', 'claude-fable[1m]']) {
        const r = await pool.withAccount({ task: 't', provider: 'claude', model, run: mixedRunner(calls, model) });
        assert.deepEqual(r, { ok: false, reason: 'bad_model' }, model);
        const l = await pool.lease({ task: 't', provider: 'claude', model, keyClass: 'priority', strict: true });
        assert.deepEqual(l, { ok: false, reason: 'bad_model' }, model);
      }
      // agy 帳號不限模型，Fable 一樣擋
      for (const model of ['fable', 'fable[1m]']) {
        assert.deepEqual(await pool.withAccount({ task: 't', model, run: mixedRunner(calls, model) }), { ok: false, reason: 'bad_model' });
        assert.deepEqual(await pool.lease({ task: 't', model }), { ok: false, reason: 'bad_model' });
      }
      assert.deepEqual(calls, []);
    });
    assert.equal(readLog(s.claudeLog).length, 0);
    assert.equal(readLog(s.agyLog).length, 0);
    assert.equal(s.db.leases.open().length, 0);
  } finally { pool.close(); }
});

test('lease 不帶 provider 只借 agy 帳號', async () => {
  const s = setupMixed();
  const pool = await createPool({ config: s.config, db: s.db, providers });
  try {
    const l = await pool.lease({ task: '試玩', minutes: 10, waitSec: 0 });
    assert.equal(l.account, 'a');
    const l2 = await pool.lease({ task: '試玩2', minutes: 10, waitSec: 0 });
    assert.equal(l2.reason, 'busy', 'a 借走後不會借到 c、d');
    pool.returnLease(l.leaseId, { ok: true });
  } finally { pool.close(); }
});

test('strict：c、d 五小時都低於 15 時 priority 借 sonnet 回 unavailable；不帶 strict 照舊借得到', async () => {
  const s = setupMixed({ usage: { c: claudeUsage(90, 10), d: claudeUsage(95, 10) } });
  const pool = await createPool({ config: s.config, db: s.db, providers });
  try {
    const l = await pool.lease({ provider: 'claude', model: 'sonnet', keyClass: 'priority', strict: true, task: '修理', waitSec: 0 });
    assert.equal(l.ok, false);
    assert.equal(l.reason, 'unavailable');
    assert.equal(l.leaseId, undefined);
    assert.equal(s.db.leases.open().length, 0);
    assert.ok(lockFree(s.accounts[1].lockFile) && lockFree(s.accounts[2].lockFile), '沒握任何鎖');
    const l2 = await pool.lease({ provider: 'claude', model: 'sonnet', keyClass: 'priority', task: '修理', waitSec: 0 });
    assert.ok(l2.leaseId);
    assert.ok(['c', 'd'].includes(l2.account));
    pool.returnLease(l2.leaseId, { ok: true });
  } finally { pool.close(); }
});

test('strict：週額度用光或冷卻中也不借', async () => {
  const s = setupMixed({ usage: { c: claudeUsage(0, 100) } });
  s.db.cooldowns.set('d', Date.now() + 3600e3);
  const pool = await createPool({ config: s.config, db: s.db, providers });
  try {
    const l = await pool.lease({ provider: 'claude', model: 'sonnet', keyClass: 'priority', strict: true, task: '修理', waitSec: 0 });
    assert.equal(l.reason, 'unavailable');
    assert.equal(s.db.leases.open().length, 0);
  } finally { pool.close(); }
});

test('d 週剩 15（低於保留線 20）：normal 的 haiku 只派 c；priority 的 lease 借得到 d', async () => {
  const s = setupMixed({ usage: { c: claudeUsage(0, 10), d: claudeUsage(0, 85) }, mode: { c: 'error' } });
  const pool = await createPool({ config: s.config, db: s.db, providers });
  try {
    await logged(s, async () => {
      const calls = [];
      const r = await pool.withAccount({ task: 't', provider: 'claude', model: 'haiku', run: mixedRunner(calls, 'haiku') });
      // c 失敗也不會換到 d：d 被保留線排除，不在候選裡
      assert.equal(r.reason, 'all_failed');
      assert.deepEqual(calls, ['c:claude']);
      assert.deepEqual(r.attempts.map((x) => x.account), ['c']);
    });
    const l = await pool.lease({ provider: 'claude', model: 'opus', keyClass: 'priority', task: '修理', waitSec: 0 });
    assert.equal(l.account, 'd');
    pool.returnLease(l.leaseId, { ok: true });
  } finally { pool.close(); }
});

test('額度：claude 帳號用 claude 的 fetchUsage（設定資料夾、剩餘＝100－已用）；status 每筆帶 provider', async () => {
  const s = setupMixed({ usage: { a: usageText(80, 60, Date.now() + 3600e3, Date.now() + 86400e3), c: claudeUsage(30, 40) } });
  const sch = fakeScheduler();
  const pool = await createPool({ config: s.config, db: s.db, providers, autoRefresh: true, scheduler: sch });
  try {
    await logged(s, async () => {
      await pool.ready;
      await pool.refreshing;
    });
    const usageCalls = readLog(s.claudeLog).filter((l) => l.args[1] === '/usage');
    assert.deepEqual(usageCalls.map((l) => l.configDir).sort(), [s.home.c, s.home.d].sort());
    assert.deepEqual(usageCalls[0].args, ['-p', '/usage', '--output-format', 'text', '--no-session-persistence', '--strict-mcp-config']);
    const st = pool.status();
    assert.deepEqual(st.map((x) => [x.name, x.provider]), [['a', 'agy'], ['c', 'claude'], ['d', 'claude']]);
    assert.equal(st.find((x) => x.name === 'a').usage.five, 80);
    assert.equal(st.find((x) => x.name === 'c').usage.five, 70);
    assert.equal(st.find((x) => x.name === 'c').usage.week, 60);
    assert.equal(st.find((x) => x.name === 'd').usage, undefined, 'd 沒有 fake-usage.txt：讀不到');
  } finally { pool.close(); }
});

test('claude 帳號撞額度：用 claude 的 fetchUsage 重讀並冷卻，下一次換別的帳號', async () => {
  const s = setupMixed({ usage: { c: claudeUsage(0, 0), d: claudeUsage(0, 0) }, mode: { c: 'quota' } });
  const pool = await createPool({ config: s.config, db: s.db, providers });
  try {
    const calls = [];
    const r = await pool.withAccount({ task: 't', provider: 'claude', model: 'sonnet', run: mixedRunner(calls, 'sonnet') });
    assert.equal(r.ok, true);
    assert.deepEqual(calls, ['c:claude', 'd:claude']);
    assert.ok(s.db.cooldowns.get('c') > Date.now());
  } finally { pool.close(); }
});

test('keepOneForChat 只看同一個 provider：a 冷卻不影響借 d；c 冷卻時借 d 被拒；claude 帳號不算 agy 的備用', async () => {
  {
    const s = setupMixed({ usage: { c: claudeUsage(0, 0), d: claudeUsage(0, 0) }, extra: { keepOneForChat: true } });
    s.db.cooldowns.set('a', Date.now() + 3600e3);
    const pool = await createPool({ config: s.config, db: s.db, providers });
    try {
      await logged(s, () => pool.usage('c')); // c 的額度先進快取（它不允許 opus，借 d 時不會被查）
      const before = usedC(s).length;
      const l = await logged(s, () => pool.lease({ provider: 'claude', model: 'opus', task: '修理', minutes: 10, waitSec: 0 }));
      assert.equal(l.account, 'd', 'c 還能代跑，a 的狀態不擋');
      assert.equal(usedC(s).length, before, '判斷備用時不為 c 跑任何指令（只讀快取）');
      pool.returnLease(l.leaseId, { ok: true });
    } finally { pool.close(); }
  }
  {
    const until = Date.now() + 3600e3;
    const s = setupMixed({ extra: { keepOneForChat: true } });
    s.db.cooldowns.set('c', until);
    const pool = await createPool({ config: s.config, db: s.db, providers });
    try {
      const l = await pool.lease({ provider: 'claude', model: 'opus', task: '修理', minutes: 10, waitSec: 0 });
      assert.equal(l.reason, 'busy');
      assert.equal(l.why, 'keep_for_chat', 'a 閒著也不算 claude 的備用');
      assert.equal(l.retryAt, until);
      // agy 只有 a 一個：借 a 會讓 agy 沒得代跑，c、d 不算
      const la = await pool.lease({ task: '試玩', minutes: 10, waitSec: 0 });
      assert.equal(la.why, 'keep_for_chat');
    } finally { pool.close(); }
  }
});

test('keepOneForChat：同供應商的帳號沒有快取額度＝不知道，不算備用；也不為它查額度', async () => {
  const s = setupMixed({ usage: { c: claudeUsage(0, 0), d: claudeUsage(0, 0) }, extra: { keepOneForChat: true } });
  const pool = await createPool({ config: s.config, db: s.db, providers });
  try {
    // c 不允許 opus、沒被查過，快取是空的
    const l = await logged(s, () => pool.lease({ provider: 'claude', model: 'opus', task: '修理', minutes: 10, waitSec: 0 }));
    assert.equal(l.leaseId, undefined);
    assert.equal(l.reason, 'busy');
    assert.equal(l.why, 'keep_for_chat', 'c 額度未知，借 d 不安全');
    assert.equal(usedC(s).length, 0, '沒有為了知道 c 的額度而查它');
    assert.equal(s.db.leases.open().length, 0);
  } finally { pool.close(); }
});

test('MCP 狀態檔只對 agy 帳號：claude 帳號啟動不還原、lease 不跳過', async () => {
  const s = setupMixed();
  fs.writeFileSync(path.join(s.dataDir, 'mcp-c.json'), JSON.stringify({ nonce: 'n', names: ['s1'] }));
  const pool = await createPool({ config: s.config, db: s.db, providers });
  try {
    await logged(s, async () => {
      await pool.ready;
      assert.equal(pool.status().find((x) => x.name === 'c').restoring, false);
      const l = await pool.lease({ provider: 'claude', model: 'sonnet', task: '修理', minutes: 10, waitSec: 0 });
      assert.ok(['c', 'd'].includes(l.account));
      pool.returnLease(l.leaseId, { ok: true });
      // 借 c：d 先借走，剩 c（有狀態檔也借得到）
      const ld = await pool.lease({ provider: 'claude', model: 'opus', task: '修理', minutes: 10, waitSec: 0 });
      const lc = await pool.lease({ provider: 'claude', model: 'sonnet', task: '修理', minutes: 10, waitSec: 0 });
      assert.equal(ld.account, 'd');
      assert.equal(lc.account, 'c');
      pool.returnLease(ld.leaseId, { ok: true });
      pool.returnLease(lc.leaseId, { ok: true });
    });
    assert.equal(readLog(s.agyLog).filter((a) => a[0] === 'mcp').length, 0, '沒對任何帳號跑 agy mcp');
    assert.ok(fs.existsSync(path.join(s.dataDir, 'mcp-c.json')));
  } finally { pool.close(); }
});

test('只給 provider 時當成 { agy: provider }；有帳號的供應商沒給就拒絕啟動', async () => {
  const s = setupMixed();
  await assert.rejects(createPool({ config: s.config, db: s.db, provider }), (e) => e.code === 'provider_missing' && e.account === 'c');
  const s2 = setup();
  const pool = await createPool({ config: s2.config, db: s2.db, provider });
  const r = await pool.withAccount({ task: 't', run: runner([]) });
  assert.equal(r.ok, true);
  pool.close();
});

// ── lease 的 prefer：可借的帳號裡指定的先試，不讓不能借的變能借 ──
const resetUsage = (five, week, resets) => `Current session: ${five}% used\nCurrent week (all models): ${week}% used · resets ${resets} (Asia/Taipei)\n`;
// d 的週額度比 c 早重置：不帶 prefer 會先借 d
const preferUsage = () => ({ c: resetUsage(0, 10, 'Dec 28, 1pm'), d: resetUsage(0, 10, 'Dec 20, 1pm') });
const leaseOnce = async (s, extra = {}) => {
  const pool = await createPool({ config: s.config, db: s.db, providers });
  try {
    const l = await pool.lease({ provider: 'claude', model: 'sonnet', task: '修理', waitSec: 0, ...extra });
    if (l.leaseId) pool.returnLease(l.leaseId, { ok: true });
    return l;
  } finally { pool.close(); }
};

test('lease prefer：c、d 都可借且 d 較早重置，prefer c 借 c；不帶 prefer 借 d', async () => {
  assert.equal((await leaseOnce(setupMixed({ usage: preferUsage() }))).account, 'd');
  assert.equal((await leaseOnce(setupMixed({ usage: preferUsage() }), { prefer: ['c'] })).account, 'c');
});

test('lease prefer：prefer 的 c 冷卻中，或五小時低於 min5h 且 strict，借 d', async () => {
  const cool = setupMixed({ usage: preferUsage() });
  cool.db.cooldowns.set('c', Date.now() + 3600e3);
  assert.equal((await leaseOnce(cool, { prefer: ['c'] })).account, 'd');
  const low = setupMixed({ usage: { ...preferUsage(), c: resetUsage(95, 10, 'Dec 28, 1pm') } });
  assert.equal((await leaseOnce(low, { prefer: ['c'], strict: true, keyClass: 'priority' })).account, 'd');
});

test('lease prefer：c 已借出，借 d', async () => {
  const s = setupMixed({ usage: preferUsage() });
  const pool = await createPool({ config: s.config, db: s.db, providers });
  try {
    const first = await pool.lease({ provider: 'claude', model: 'sonnet', task: 'x', waitSec: 0, prefer: ['c'] });
    assert.equal(first.account, 'c');
    const second = await pool.lease({ provider: 'claude', model: 'sonnet', task: 'y', waitSec: 0, prefer: ['c'] });
    assert.equal(second.account, 'd');
    pool.returnLease(first.leaseId, { ok: true });
    pool.returnLease(second.leaseId, { ok: true });
  } finally { pool.close(); }
});

test('lease prefer：opus 只有 d 允許，prefer c 也只考慮 d；prefer d 同樣借 d', async () => {
  assert.equal((await leaseOnce(setupMixed({ usage: preferUsage() }), { model: 'opus', prefer: ['c'] })).account, 'd');
  assert.equal((await leaseOnce(setupMixed({ usage: preferUsage() }), { model: 'opus', prefer: ['d'] })).account, 'd');
});
