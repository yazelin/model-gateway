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

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agy.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pool-test-'));
const provider = { ...agy, bin };

const usageText = (five, week, fiveReset, weekReset) => [
  `Gemini Models\tWeekly Limit Remaining\t${week}%\t${new Date(weekReset).toISOString()}`,
  `Gemini Models\tFive Hour Limit Remaining\t${five}%\t${new Date(fiveReset).toISOString()}`,
].join('\n');

// 建兩個帳號（a、b）的暫存環境。每個帳號一個 HOME 與一把鎖檔。
function setup({ names = ['a', 'b'], usage = {}, mode = {}, now, extra = {} } = {}) {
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
      callerHomes: { caller: '/caller/' + name }, enabled: true, mcpOff: [],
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
  const s = setup({ extra: { keepOneForChat: true } });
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
  const s = setup({ mode: { a: 'sleep' }, extra: { keepOneForChat: true } });
  const pool = await createPool({ config: s.config, db: s.db, provider });
  const chat = withEnv({ FAKE_AGY_SLEEP: '1' }, () => pool.withAccount({ keyClass: 'normal', task: 't', run: runner([]) }));
  await sleep(300);
  const l = await pool.lease({ keyClass: 'normal', task: '試玩', minutes: 10, waitSec: 0 });
  assert.equal(l.account, 'b');
  pool.returnLease(l.leaseId, { ok: true });
  await chat;
  pool.close();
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
