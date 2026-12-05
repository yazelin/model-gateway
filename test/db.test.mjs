import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mg-'));

test('建金鑰回明文，用明文查得到，停用後查不到，庫裡只有雜湊', () => {
  const dir = tmp();
  const db = openDb(dir);
  const { id, key } = db.keys.create('測試', 'priority');
  assert.ok(key.length >= 32);
  const who = db.keys.lookup(key);
  assert.equal(who.id, id);
  assert.equal(who.name, '測試');
  assert.equal(who.class, 'priority');
  assert.equal(db.keys.lookup('不存在'), null);
  const row = db.keys.list().find((k) => k.id === id);
  assert.ok(!JSON.stringify(row).includes(key));
  db.keys.setEnabled(id, false);
  assert.equal(db.keys.lookup(key), null);
  db.close();
});

test('金鑰等級只收 priority 與 normal', () => {
  const db = openDb(tmp());
  assert.throws(() => db.keys.create('x', 'vip'));
  db.close();
});

test('requests 超過保留天數的在下一次寫入後被刪', () => {
  let now = Date.parse('2026-01-10T00:00:00Z');
  const db = openDb(tmp(), { retentionDays: 7, now: () => now });
  const old = now - 8 * 86400e3;
  db.requests.add({ at: old, task: 'old', kind: 'chat', ok: 1 });
  now = old + 1000;
  db.requests.add({ at: now, task: 'old2', kind: 'chat', ok: 1 });
  assert.equal(db.requests.list().length, 2);
  now = Date.parse('2026-01-10T00:00:00Z');
  db.requests.add({ at: now, task: 'new', kind: 'chat', ok: 1, prompt: 'p', response: 'r' });
  const rows = db.requests.list();
  assert.deepEqual(rows.map((r) => r.task), ['new']);
  assert.equal(rows[0].prompt, 'p');
  db.close();
});

test('資料庫檔權限是 600', () => {
  const dir = tmp();
  const db = openDb(dir);
  db.close();
  const f = fs.readdirSync(dir).find((n) => n.endsWith('.db'));
  assert.ok(f);
  assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600);
});

test('leases、cooldowns、settings 基本存取', () => {
  const db = openDb(tmp());
  const id = db.leases.start({ key_id: 1, task: 't', account: 'a', where: 'x', minutes: 10 });
  assert.equal(db.leases.open().length, 1);
  db.leases.finish(id, 'returned');
  assert.equal(db.leases.open().length, 0);
  db.cooldowns.set('a', 5000);
  assert.equal(db.cooldowns.get('a'), 5000);
  assert.equal(db.cooldowns.get('b'), null);
  db.settings.set('min5h', 20);
  assert.equal(db.settings.get('min5h'), 20);
  assert.equal(db.settings.get('nope', 7), 7);
  db.close();
});

test('loadConfig 讀 example 並補預設值', () => {
  const c = loadConfig(new URL('../config.example.json', import.meta.url).pathname);
  assert.equal(c.port, 8790);
  assert.equal(c.accounts[0].provider, 'agy');
  assert.deepEqual(c.thresholds, { min5h: 15, reserveWeek: 20 });
  assert.equal(c.retentionDays, 7);
  assert.ok(Array.isArray(c.accounts[0].mcpOff) && c.accounts[0].mcpOff.length > 0, '範例檔寫出 mcpOff');
});

test('loadConfig 缺欄位補預設，壞帳號丟錯', () => {
  const dir = tmp();
  const p = path.join(dir, 'c.json');
  fs.writeFileSync(p, JSON.stringify({ accounts: [{ name: 'a', home: '/h', lockFile: '/l' }] }));
  const c = loadConfig(p);
  assert.equal(c.port, 8790);
  assert.equal(c.accounts[0].enabled, true);
  assert.deepEqual(c.accounts[0].callerHomes, {});
  assert.deepEqual(c.accounts[0].mcpOff, []);
  assert.equal(c.dataDir, './data');
  assert.equal(c.lockWaitSec, 60);
  fs.writeFileSync(p, JSON.stringify({ accounts: [{ name: 'a' }] }));
  assert.throws(() => loadConfig(p));
});

test('寫入後 .db、-wal、-shm 權限都是 600', () => {
  const dir = tmp();
  const db = openDb(dir);
  db.keys.create('k', 'normal');
  db.requests.add({ task: 't', kind: 'chat', ok: 1 });
  const files = fs.readdirSync(dir);
  assert.ok(files.some((n) => n.endsWith('-wal')) && files.some((n) => n.endsWith('-shm')));
  for (const n of files) assert.equal(fs.statSync(path.join(dir, n)).mode & 0o777, 0o600, n);
  db.close();
});

test('只呼叫 list 也會清掉過期紀錄，且位元組不殘留', () => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  const dir = tmp();
  const db = openDb(dir, { now: () => now });
  db.requests.add({ task: 't', kind: 'chat', ok: 1, prompt: '機密提示甲', response: 'r' });
  now += 8 * 86400e3;
  assert.equal(db.requests.list().length, 0);
  db.keys.create('k', 'normal');
  const raw = new DatabaseSync(path.join(dir, 'gateway.db'));
  assert.equal(raw.prepare("SELECT count(*) c FROM requests WHERE prompt LIKE '%機密提示甲%'").get().c, 0);
  raw.close();
  const needle = Buffer.from('機密提示甲');
  for (const n of fs.readdirSync(dir)) {
    assert.ok(!fs.readFileSync(path.join(dir, n)).includes(needle), n);
  }
  db.close();
});

test('leases 記歸還的 ms；舊資料庫沒有 ms 欄位時自動補上', () => {
  const dir = tmp();
  const old = new DatabaseSync(path.join(dir, 'gateway.db'));
  old.exec('CREATE TABLE leases (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, key_id INTEGER, task TEXT, account TEXT, "where" TEXT, minutes INTEGER, returned_at INTEGER, outcome TEXT)');
  old.exec("INSERT INTO leases (at, account, minutes) VALUES (1, 'a', 5)");
  old.close();
  const db = openDb(dir);
  db.leases.finish(1, 'ok', 1234);
  const id = db.leases.start({ account: 'b', minutes: 5 });
  db.leases.finish(id, 'timeout');
  const rows = db.leases.list();
  assert.equal(rows.find((r) => r.id === 1).ms, 1234);
  assert.equal(rows.find((r) => r.id === id).ms, null);
  db.close();
});

test('keys.delete 刪掉金鑰', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbdel-'));
  const db = openDb(dir);
  const { id, key } = db.keys.create('k', 'normal');
  db.keys.delete(id);
  assert.equal(db.keys.lookup(key), null);
  assert.equal(db.keys.list().length, 0);
  db.close();
});

test('requests.countByKeySince 只算 chat/lease、依金鑰分組', () => {
  const db = openDb(fs.mkdtempSync(path.join(os.tmpdir(), 'dbcnt-')));
  const t = Date.now();
  db.requests.add({ key_id: 1, kind: 'chat', at: t, prompt: 'p' });
  db.requests.add({ key_id: 1, kind: 'lease', at: t });
  db.requests.add({ key_id: 1, kind: 'report', at: t });
  db.requests.add({ key_id: 2, kind: 'chat', at: t });
  assert.deepEqual(db.requests.countByKeySince(t - 1000), [{ key_id: 1, count: 2 }, { key_id: 2, count: 1 }]);
  assert.deepEqual(db.requests.countByKeySince(t + 1000), []);
  db.close();
});

test('publicPrefix 不合法就拒絕載入', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
  const load = (prefix) => { const f = path.join(dir, 'c.json'); fs.writeFileSync(f, JSON.stringify({ publicPrefix: prefix })); return loadConfig(f); };
  assert.equal(load('/gateway/').publicPrefix, '/gateway');
  assert.equal(load('').publicPrefix, '');
  for (const bad of ['gateway', '/a b', '//x', '/x"><script>', '/a/../b/<']) assert.throws(() => load(bad), /publicPrefix/);
});

test('keys.rename 與 keys.setNote：改名、寫備註、清空備註；不存在的編號回 false', () => {
  const db = openDb(tmp());
  const { id, key } = db.keys.create('舊名', 'normal', '最初的備註');
  assert.equal(db.keys.list()[0].note, '最初的備註');
  assert.equal(db.keys.rename(id, '新名'), true);
  assert.equal(db.keys.setNote(id, '新的備註'), true);
  let k = db.keys.list()[0];
  assert.equal(k.name, '新名');
  assert.equal(k.note, '新的備註');
  assert.equal(db.keys.lookup(key).name, '新名');
  db.keys.setNote(id, '');
  assert.equal(db.keys.list()[0].note, null);
  assert.equal(db.keys.rename(999, 'x'), false);
  assert.equal(db.keys.setNote(999, 'x'), false);
  k = db.keys.create('沒備註', 'normal');
  assert.equal(db.keys.list().find((r) => r.id === k.id).note, null);
  db.close();
});

test('舊資料庫的 api_keys 沒有 note 欄位時自動補上，既有金鑰仍可用', () => {
  const dir = tmp();
  const old = new DatabaseSync(path.join(dir, 'gateway.db'));
  old.exec("CREATE TABLE api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, class TEXT NOT NULL CHECK (class IN ('priority','normal')), key_hash TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)");
  old.exec("INSERT INTO api_keys (name, class, key_hash, created_at) VALUES ('舊金鑰', 'normal', 'h', 1)");
  old.close();
  const db = openDb(dir);
  const k = db.keys.list()[0];
  assert.equal(k.name, '舊金鑰');
  assert.equal(k.note, null);
  assert.equal(db.keys.setNote(k.id, '補上的備註'), true);
  assert.equal(db.keys.list()[0].note, '補上的備註');
  db.close();
  const again = openDb(dir); // 再開一次不會重複加欄位
  assert.equal(again.keys.list()[0].note, '補上的備註');
  again.close();
});

test('requests.summarySince 依帳號、成敗、整點小時分組', () => {
  const db = openDb(tmp());
  const h = 3600e3, t = Math.floor(Date.now() / h) * h;
  db.requests.add({ account: 'a', ok: 1, at: t + 1 });
  db.requests.add({ account: 'a', ok: 1, at: t + 2 });
  db.requests.add({ account: 'a', ok: 0, at: t + 3 });
  db.requests.add({ account: 'b', ok: 1, at: t - h + 5 });
  db.requests.add({ account: 'b', ok: 1, at: t - 30 * h });
  const rows = db.requests.summarySince(t - 24 * h);
  const get = (acc, ok, hh) => rows.find((r) => r.account === acc && r.ok === ok && r.h === hh)?.count;
  assert.equal(get('a', 1, t / h), 2);
  assert.equal(get('a', 0, t / h), 1);
  assert.equal(get('b', 1, t / h - 1), 1);
  assert.equal(rows.reduce((s, r) => s + r.count, 0), 4);
  db.close();
});

test('loadConfig：label 可省略；有填就去頭尾空白；不是字串或超過 60 字丟錯', () => {
  const dir = tmp();
  const p = path.join(dir, 'c.json');
  const w = (accounts) => fs.writeFileSync(p, JSON.stringify({ accounts }));
  w([{ name: 'a', home: '/h', lockFile: '/l', label: ' 主要 ' }, { name: 'b', home: '/h', lockFile: '/l' }]);
  const c = loadConfig(p);
  assert.equal(c.accounts[0].label, '主要');
  assert.equal(c.accounts[1].label, null);
  w([{ name: 'a', home: '/h', lockFile: '/l', label: 5 }]);
  assert.throws(() => loadConfig(p), /label/);
  w([{ name: 'a', home: '/h', lockFile: '/l', label: 'x'.repeat(61) }]);
  assert.throws(() => loadConfig(p), /label/);
  const ex = loadConfig(new URL('../config.example.json', import.meta.url).pathname);
  assert.equal(ex.accounts[0].label, '主要帳號');
});

test('loadConfig 讀 keepOneForChat：預設 false，設 true 才開', () => {
  const dir = tmp();
  const p = path.join(dir, 'c.json');
  const acc = [{ name: 'a', home: '/h', lockFile: '/l' }];
  fs.writeFileSync(p, JSON.stringify({ accounts: acc }));
  assert.equal(loadConfig(p).keepOneForChat, false);
  fs.writeFileSync(p, JSON.stringify({ accounts: acc, keepOneForChat: true }));
  assert.equal(loadConfig(p).keepOneForChat, true);
  fs.writeFileSync(p, JSON.stringify({ accounts: acc, keepOneForChat: 'yes' }));
  assert.equal(loadConfig(p).keepOneForChat, false);
});

test('舊資料庫遷移後 api_keys 有 no_content 欄位，預設 0；create／setNoContent／lookup 正確', () => {
  const dir = tmp();
  const old = new DatabaseSync(path.join(dir, 'gateway.db'));
  old.exec("CREATE TABLE api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, class TEXT NOT NULL CHECK (class IN ('priority','normal')), key_hash TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)");
  old.exec("INSERT INTO api_keys (name, class, key_hash, created_at) VALUES ('舊金鑰', 'normal', 'h', 1)");
  old.close();
  const db = openDb(dir);
  assert.equal(db.keys.list()[0].noContent, false);
  const raw = new DatabaseSync(path.join(dir, 'gateway.db'));
  assert.equal(raw.prepare('SELECT no_content FROM api_keys').get().no_content, 0);
  raw.close();
  const a = db.keys.create('a', 'normal');
  const b = db.keys.create('b', 'normal', null, { noContent: true });
  assert.equal(db.keys.lookup(a.key).noContent, false);
  assert.equal(db.keys.lookup(b.key).noContent, true);
  assert.equal(db.keys.setNoContent(a.id, true), true);
  assert.equal(db.keys.lookup(a.key).noContent, true);
  db.keys.setNoContent(a.id, false);
  assert.equal(db.keys.lookup(a.key).noContent, false);
  db.close();
});
