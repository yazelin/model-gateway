import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickOrder } from '../src/picker.mjs';

const now = Date.parse('2026-11-30T00:00:00Z');
const th = { min5h: 15, reserveWeek: 20 };
const day = (s) => Date.parse(`2026-${s}T04:00:00Z`);
const acc = (...n) => n.map((name) => ({ name, enabled: true }));
const u = (five, week, reset) => ({ five, week, weekReset: day(reset), at: now - 60000 });
const base = { thresholds: th, now, tz: 'Asia/Taipei', cooldowns: {}, busy: new Set(), keyClass: 'normal' };

test('重置日較早的先', () => {
  const r = pickOrder({ ...base, accounts: acc('A', 'B'), usage: { A: u(80, 50, '12-03'), B: u(80, 99, '12-07') } });
  assert.deepEqual(r.order, ['A', 'B']);
});

test('同一天重置，週剩多的先', () => {
  const r = pickOrder({ ...base, accounts: acc('A', 'B'), usage: { A: u(80, 40, '12-03'), B: u(80, 70, '12-03') } });
  assert.deepEqual(r.order, ['B', 'A']);
});

test('5 小時剩不到門檻被排除', () => {
  const r = pickOrder({ ...base, accounts: acc('A', 'B'), usage: { A: u(10, 50, '12-03'), B: u(80, 99, '12-07') } });
  assert.deepEqual(r.order, ['B']);
});

test('週剩低於保留線：normal 排除、priority 照順序', () => {
  const usage = { A: u(80, 15, '12-03'), B: u(80, 99, '12-07') };
  assert.deepEqual(pickOrder({ ...base, accounts: acc('A', 'B'), usage }).order, ['B']);
  assert.deepEqual(pickOrder({ ...base, keyClass: 'priority', accounts: acc('A', 'B'), usage }).order, ['A', 'B']);
});

test('全部低於保留線', () => {
  const usage = { A: u(80, 10, '12-03'), B: u(80, 5, '12-07') };
  assert.deepEqual(pickOrder({ ...base, accounts: acc('A', 'B'), usage }), { order: [], reason: 'reserve' });
  assert.deepEqual(pickOrder({ ...base, keyClass: 'priority', accounts: acc('A', 'B'), usage }).order, ['A', 'B']);
});

test('全部冷卻', () => {
  const usage = { A: u(80, 50, '12-03'), B: u(80, 60, '12-07') };
  const cooldowns = { A: now + 1000, B: now + 1000 };
  assert.deepEqual(pickOrder({ ...base, cooldowns, accounts: acc('A', 'B'), usage }), { order: [], reason: 'unavailable', retryAt: now + 1000 });
  assert.deepEqual(pickOrder({ ...base, cooldowns, keyClass: 'priority', accounts: acc('A', 'B'), usage }).order, ['A', 'B']);
});

test('冷卻已過期視為可用', () => {
  const r = pickOrder({ ...base, cooldowns: { A: now - 1 }, accounts: acc('A'), usage: { A: u(80, 50, '12-03') } });
  assert.deepEqual(r.order, ['A']);
});

test('週額度用光被排除', () => {
  const r = pickOrder({ ...base, accounts: acc('A', 'B'), usage: { A: u(80, 0, '12-03'), B: u(80, 50, '12-07') } });
  assert.deepEqual(r.order, ['B']);
});

test('查不到用量或快取過期視為可用', () => {
  const stale = { five: 1, week: 1, weekReset: day('12-01'), at: now - 31 * 60000 };
  const r = pickOrder({ ...base, accounts: acc('A', 'B', 'C'), usage: { A: undefined, B: stale, C: u(80, 50, '12-03') } });
  assert.deepEqual([...r.order].sort(), ['A', 'B', 'C']);
  assert.equal(r.order[0], 'C');
});

test('停用的帳號永遠不出現', () => {
  const accounts = [{ name: 'A', enabled: false }, { name: 'B', enabled: true }];
  const usage = { A: u(80, 50, '12-03'), B: u(80, 50, '12-07') };
  assert.deepEqual(pickOrder({ ...base, accounts, usage }).order, ['B']);
  assert.deepEqual(pickOrder({ ...base, keyClass: 'priority', accounts, usage }).order, ['B']);
  assert.deepEqual(pickOrder({ ...base, accounts: [accounts[0]], usage, cooldowns: { A: now + 1 }, keyClass: 'priority' }).order, []);
});

test('忙的帳號排最後但不排除', () => {
  const r = pickOrder({ ...base, busy: new Set(['A']), accounts: acc('A', 'B'), usage: { A: u(80, 50, '12-03'), B: u(80, 99, '12-07') } });
  assert.deepEqual(r.order, ['B', 'A']);
});

test('同一天以時區的日期判斷', () => {
  // 15:30Z 在台北是 12-03 23:30，17:00Z 是 12-04 01:00；UTC 則同為 12-03
  const A = { five: 80, week: 40, weekReset: Date.parse('2026-12-03T15:30:00Z'), at: now };
  const B = { five: 80, week: 70, weekReset: Date.parse('2026-12-03T17:00:00Z'), at: now };
  assert.deepEqual(pickOrder({ ...base, tz: 'UTC', accounts: acc('A', 'B'), usage: { A, B } }).order, ['B', 'A']);
  assert.deepEqual(pickOrder({ ...base, tz: 'Asia/Taipei', accounts: acc('A', 'B'), usage: { A, B } }).order, ['A', 'B']);
});

test('只有 5 小時不足：unavailable 且 retryAt 為最早的 fiveReset', () => {
  const A = { ...u(10, 50, '12-03'), fiveReset: now + 5000 };
  const B = { ...u(5, 50, '12-03'), fiveReset: now + 3000 };
  const r = pickOrder({ ...base, accounts: acc('A', 'B'), usage: { A, B } });
  assert.deepEqual(r, { order: [], reason: 'unavailable', retryAt: now + 3000 });
});

test('週額度用完：retryAt 取 weekReset；全無資訊為 null', () => {
  const r = pickOrder({ ...base, accounts: acc('A'), usage: { A: u(80, 0, '12-03') } });
  assert.deepEqual(r, { order: [], reason: 'unavailable', retryAt: day('12-03') });
  const r2 = pickOrder({ ...base, accounts: acc('A'), usage: { A: { five: 1, week: 50, at: now } } });
  assert.deepEqual(r2, { order: [], reason: 'unavailable', retryAt: null });
});

test('冷卻的 retryAt 取最早的 until', () => {
  const usage = { A: u(80, 50, '12-03'), B: u(80, 60, '12-07') };
  const r = pickOrder({ ...base, cooldowns: { A: now + 9000, B: now + 4000 }, accounts: acc('A', 'B'), usage });
  assert.deepEqual(r, { order: [], reason: 'unavailable', retryAt: now + 4000 });
});

test('沒有啟用帳號：unavailable', () => {
  assert.deepEqual(pickOrder({ ...base, accounts: [], usage: {} }), { order: [], reason: 'unavailable', retryAt: null });
});

test('無效時區不丟錯，排序同台北', () => {
  const A = { five: 80, week: 40, weekReset: Date.parse('2026-12-03T15:30:00Z'), at: now };
  const B = { five: 80, week: 70, weekReset: Date.parse('2026-12-03T17:00:00Z'), at: now };
  const args = { ...base, accounts: acc('A', 'B'), usage: { A, B } };
  const r = pickOrder({ ...args, tz: ':/etc/localtime' });
  assert.deepEqual(r.order, pickOrder({ ...args, tz: 'Asia/Taipei' }).order);
});

test('priority 全被排除：冷卻的放最後', () => {
  const usage = { A: u(80, 50, '12-03'), B: u(80, 60, '12-07'), C: u(80, 60, '12-09') };
  const r = pickOrder({ ...base, keyClass: 'priority', cooldowns: { A: now + 1, B: now + 1, C: now + 1 }, accounts: acc('A', 'B', 'C'), usage });
  assert.deepEqual(r.order, ['A', 'B', 'C']);
  const r2 = pickOrder({ ...base, keyClass: 'priority', cooldowns: { A: now + 1 }, accounts: acc('A', 'B'), usage: { A: u(80, 50, '12-03'), B: u(2, 60, '12-07') } });
  assert.deepEqual(r2.order, ['B', 'A']);
});

test('priority 全被排除：忙的在非冷卻組最後', () => {
  const usage = { A: u(1, 50, '12-03'), B: u(1, 60, '12-07') };
  const r = pickOrder({ ...base, keyClass: 'priority', busy: new Set(['A']), accounts: acc('A', 'B'), usage });
  assert.deepEqual(r.order, ['B', 'A']);
});

test('邊界：未知重置排在已知之後', () => {
  const r = pickOrder({ ...base, accounts: acc('A', 'B'), usage: { A: { five: 80, week: 90, at: now }, B: u(80, 30, '12-20') } });
  assert.deepEqual(r.order, ['B', 'A']);
});

test('邊界：five 為 null 不排除、five===15 保留、week===20 normal 可用', () => {
  const usage = {
    A: { five: null, week: 50, weekReset: day('12-03'), at: now },
    B: u(15, 50, '12-04'),
    C: u(80, 20, '12-05'),
  };
  assert.deepEqual(pickOrder({ ...base, accounts: acc('A', 'B', 'C'), usage }).order, ['A', 'B', 'C']);
});

test('邊界：含未知帳號時的完整順序', () => {
  const usage = { A: undefined, B: u(80, 50, '12-07'), C: u(80, 50, '12-03'), D: undefined };
  assert.deepEqual(pickOrder({ ...base, accounts: acc('A', 'B', 'C', 'D'), usage }).order, ['C', 'B', 'A', 'D']);
});

test('混合原因：保留線加 5 小時不足回 unavailable，retryAt 為 fiveReset', () => {
  const A = u(80, 10, '12-03');
  const B = { ...u(5, 50, '12-03'), fiveReset: now + 7000 };
  const r = pickOrder({ ...base, accounts: acc('A', 'B'), usage: { A, B } });
  assert.deepEqual(r, { order: [], reason: 'unavailable', retryAt: now + 7000 });
});

test('只有 A 且低於保留線回 reserve', () => {
  const r = pickOrder({ ...base, accounts: acc('A'), usage: { A: u(80, 10, '12-03') } });
  assert.deepEqual(r, { order: [], reason: 'reserve' });
});

test('fiveReset 已過去：retryAt 不早於 now', () => {
  const A = { ...u(5, 50, '12-03'), fiveReset: now - 5000 };
  const r = pickOrder({ ...base, accounts: acc('A'), usage: { A } });
  assert.equal(r.reason, 'unavailable');
  assert.ok(r.retryAt >= now);
  assert.equal(r.retryAt, now + 60000);
});

test('fallback:false：priority 全被排除時不硬用，回 unavailable 與 retryAt', () => {
  const usage = { A: { ...u(10, 50, '12-03'), fiveReset: now + 5000 }, B: u(80, 0, '12-07') };
  const cooldowns = { C: now + 9000 };
  const p = { ...base, keyClass: 'priority', accounts: acc('A', 'B', 'C'), usage, cooldowns };
  assert.deepEqual(pickOrder({ ...p, fallback: false }), { order: [], reason: 'unavailable', retryAt: now + 5000 });
  assert.deepEqual(pickOrder(p).order.length, 3, '預設 fallback:true 照舊全部照用');
  // 週低於保留線對 priority 不算排除：fallback:false 仍然借得到
  assert.deepEqual(pickOrder({ ...base, keyClass: 'priority', fallback: false, accounts: acc('A'), usage: { A: u(80, 15, '12-03') } }).order, ['A']);
  // 只有一部分被排除：照常回可用的
  assert.deepEqual(pickOrder({ ...p, fallback: false, usage: { ...usage, A: u(80, 50, '12-03') } }).order, ['A']);
  // normal 不受 fallback 影響
  assert.deepEqual(pickOrder({ ...p, keyClass: 'normal', fallback: false }), pickOrder({ ...p, keyClass: 'normal' }));
});

// ── prefer：可用的帳號裡，prefer 的先試（照給的順序），再照一般排序；不會讓被排除的帳號變可用 ──
const pu = { A: u(80, 50, '12-03'), B: u(80, 50, '12-05'), C: u(80, 50, '12-07') };

test('prefer：可用帳號裡 prefer 的排最前，其餘照一般排序', () => {
  const r = pickOrder({ ...base, accounts: acc('A', 'B', 'C'), usage: pu, prefer: ['C'] });
  assert.deepEqual(r.order, ['C', 'A', 'B']);
});

test('prefer：多個名字照給的順序；沒給 prefer 照舊', () => {
  assert.deepEqual(pickOrder({ ...base, accounts: acc('A', 'B', 'C'), usage: pu, prefer: ['C', 'B'] }).order, ['C', 'B', 'A']);
  assert.deepEqual(pickOrder({ ...base, accounts: acc('A', 'B', 'C'), usage: pu }).order, ['A', 'B', 'C']);
  assert.deepEqual(pickOrder({ ...base, accounts: acc('A', 'B', 'C'), usage: pu, prefer: [] }).order, ['A', 'B', 'C']);
});

test('prefer：不認得的名字與重複的名字被忽略', () => {
  const r = pickOrder({ ...base, accounts: acc('A', 'B', 'C'), usage: pu, prefer: ['ZZ', 'C', 'C'] });
  assert.deepEqual(r.order, ['C', 'A', 'B']);
});

test('prefer：被排除的帳號（冷卻、五小時不足、停用）不會因為 prefer 變可用', () => {
  const cool = pickOrder({ ...base, accounts: acc('A', 'C'), usage: pu, cooldowns: { C: now + 60000 }, prefer: ['C'] });
  assert.deepEqual(cool.order, ['A']);
  const five = pickOrder({ ...base, accounts: acc('A', 'C'), usage: { ...pu, C: u(5, 50, '12-07') }, prefer: ['C'] });
  assert.deepEqual(five.order, ['A']);
  const off = pickOrder({ ...base, accounts: [{ name: 'A', enabled: true }, { name: 'C', enabled: false }], usage: pu, prefer: ['C'] });
  assert.deepEqual(off.order, ['A']);
});

test('prefer：prefer 的帳號忙時仍排在最後', () => {
  const r = pickOrder({ ...base, busy: new Set(['C']), accounts: acc('A', 'B', 'C'), usage: pu, prefer: ['C'] });
  assert.deepEqual(r.order, ['A', 'B', 'C']);
});

test('prefer：全被排除、priority 照用時順序不受 prefer 影響', () => {
  const usage = { A: u(5, 50, '12-03'), C: u(5, 50, '12-07') };
  const r = pickOrder({ ...base, keyClass: 'priority', accounts: acc('A', 'C'), usage, prefer: ['C'] });
  assert.deepEqual(r.order, ['A', 'C']);
});

// minWeek（12-10，試玩在週額度剩不到 40% 時暫停）：週剩低於 minWeek 的帳號排除，priority 也不硬用
test('minWeek：週剩 39% 被擋（reason reserve、why min_week），41% 放行', () => {
  assert.deepEqual(pickOrder({ ...base, accounts: acc('A'), usage: { A: u(80, 39, '12-03') }, minWeek: 40 }), { order: [], reason: 'reserve', why: 'min_week' });
  assert.deepEqual(pickOrder({ ...base, accounts: acc('A'), usage: { A: u(80, 41, '12-03') }, minWeek: 40 }).order, ['A']);
});

test('minWeek：priority 全被擋也不硬用；只擋低於門檻的那個', () => {
  const usage = { A: u(80, 39, '12-03'), B: u(80, 30, '12-07') };
  assert.deepEqual(pickOrder({ ...base, keyClass: 'priority', accounts: acc('A', 'B'), usage, minWeek: 40 }), { order: [], reason: 'reserve', why: 'min_week' });
  const mixed = { A: u(80, 39, '12-03'), B: u(80, 90, '12-07') };
  assert.deepEqual(pickOrder({ ...base, keyClass: 'priority', accounts: acc('A', 'B'), usage: mixed, minWeek: 40 }).order, ['B']);
});

test('minWeek：額度未知的帳號不擋（同保留線）；沒給 minWeek 行為不變', () => {
  assert.deepEqual(pickOrder({ ...base, accounts: acc('A'), usage: {}, minWeek: 40 }).order, ['A']);
  assert.deepEqual(pickOrder({ ...base, accounts: acc('A'), usage: { A: u(80, 39, '12-03') } }).order, ['A']);
});

test('sortBy remaining：五小時與每週取較低者，剩多的先；預設 reset 照週重置', () => {
  const now = Date.now();
  const usage = { a: { at: now, five: 48, week: 54, weekReset: now + 86400e3 }, b: { at: now, five: 96, week: 92, weekReset: now + 4 * 86400e3 } };
  assert.deepEqual(pickOrder({ accounts: ['a', 'b'], usage, now, sortBy: 'remaining' }).order, ['b', 'a']);
  assert.deepEqual(pickOrder({ accounts: ['a', 'b'], usage, now }).order, ['a', 'b']);
});
