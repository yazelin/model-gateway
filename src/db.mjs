import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  class TEXT NOT NULL CHECK (class IN ('priority','normal')),
  key_hash TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  no_content INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS accounts (
  name TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  key_id INTEGER,
  task TEXT,
  provider TEXT,
  account TEXT,
  kind TEXT CHECK (kind IN ('chat','lease','report')),
  ms INTEGER,
  ok INTEGER,
  reason TEXT,
  prompt TEXT,
  response TEXT,
  lean INTEGER
);
CREATE INDEX IF NOT EXISTS requests_at ON requests(at);
CREATE TABLE IF NOT EXISTS leases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  key_id INTEGER,
  task TEXT,
  account TEXT,
  "where" TEXT,
  minutes INTEGER,
  returned_at INTEGER,
  outcome TEXT,
  ms INTEGER
);
CREATE TABLE IF NOT EXISTS cooldowns (account TEXT PRIMARY KEY, until INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS admin_sessions (sid_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
`;

// 開啟（必要時建立）資料庫。opts.now 可注入時鐘供測試。
export function openDb(dir, { retentionDays = 7, now = Date.now } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'gateway.db');
  // 建檔期間用 umask 077，避免檔案（含 -wal、-shm）出現過寬權限的空窗。
  const oldMask = process.umask(0o077);
  let db;
  try {
    fs.closeSync(fs.openSync(file, 'a', 0o600));
    db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA secure_delete=ON');
    db.exec(SCHEMA);
    // 舊資料庫的 leases 沒有 ms 欄位：補上（相容既有檔案）
    if (!db.prepare('PRAGMA table_info(leases)').all().some((c) => c.name === 'ms')) {
      db.exec('ALTER TABLE leases ADD COLUMN ms INTEGER');
    }
    // 舊資料庫的 api_keys 沒有 key_prefix 欄位：補上
    if (!db.prepare('PRAGMA table_info(api_keys)').all().some((c) => c.name === 'key_prefix')) {
      db.exec('ALTER TABLE api_keys ADD COLUMN key_prefix TEXT');
    }
    // 舊資料庫的 api_keys 沒有 note 欄位：補上
    if (!db.prepare('PRAGMA table_info(api_keys)').all().some((c) => c.name === 'note')) {
      db.exec('ALTER TABLE api_keys ADD COLUMN note TEXT');
    }
    // 舊資料庫的 api_keys 沒有 no_content 欄位：補上（預設 0＝照常存內文）
    if (!db.prepare('PRAGMA table_info(api_keys)').all().some((c) => c.name === 'no_content')) {
      db.exec('ALTER TABLE api_keys ADD COLUMN no_content INTEGER DEFAULT 0');
    }
    // 舊資料庫的 requests 沒有 lean 欄位：補上（只記這次是否走精簡模式，不記內文）
    if (!db.prepare('PRAGMA table_info(requests)').all().some((c) => c.name === 'lean')) {
      db.exec('ALTER TABLE requests ADD COLUMN lean INTEGER');
    }
    db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  } finally {
    process.umask(oldMask);
  }
  for (const f of [file, file + '-wal', file + '-shm']) {
    try { fs.chmodSync(f, 0o600); } catch { /* 檔案可能尚未產生 */ }
  }

  const keys = {
    // 金鑰只存雜湊，明文只在建立時回傳一次。
    create(name, cls, note = null, { noContent = false } = {}) {
      const key = 'mg_' + crypto.randomBytes(24).toString('base64url');
      const r = db.prepare('INSERT INTO api_keys (name, class, key_hash, key_prefix, note, enabled, created_at, no_content) VALUES (?,?,?,?,?,1,?,?)')
        .run(name, cls, hash(key), key.slice(0, 8), note || null, now(), noContent ? 1 : 0);
      return { id: Number(r.lastInsertRowid), key };
    },
    lookup(key) {
      if (typeof key !== 'string' || !key) return null;
      const row = db.prepare('SELECT id, name, class, no_content FROM api_keys WHERE key_hash = ? AND enabled = 1').get(hash(key));
      if (!row) return null;
      const { no_content, ...rest } = row;
      return { ...rest, noContent: !!no_content };
    },
    setEnabled(id, on) {
      db.prepare('UPDATE api_keys SET enabled = ? WHERE id = ?').run(on ? 1 : 0, id);
    },
    setNoContent(id, on) {
      return db.prepare('UPDATE api_keys SET no_content = ? WHERE id = ?').run(on ? 1 : 0, id).changes > 0;
    },
    // 改名稱；回傳是否真的有這把金鑰
    rename(id, name) {
      return db.prepare('UPDATE api_keys SET name = ? WHERE id = ?').run(name, id).changes > 0;
    },
    // 改備註；空字串存成 NULL；回傳是否真的有這把金鑰
    setNote(id, note) {
      return db.prepare('UPDATE api_keys SET note = ? WHERE id = ?').run(note || null, id).changes > 0;
    },
    delete(id) {
      db.prepare('DELETE FROM api_keys WHERE id = ?').run(id);
    },
    list() {
      return db.prepare('SELECT id, name, class, key_prefix, note, enabled, created_at, no_content FROM api_keys ORDER BY id').all().map(({ no_content, ...r }) => ({ ...r, noContent: !!no_content }));
    },
  };

  const accounts = {
    setEnabled(name, on) {
      db.prepare('INSERT INTO accounts (name, enabled) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled')
        .run(name, on ? 1 : 0);
    },
    // 管理頁的覆寫；沒有紀錄時回 null，由設定檔決定。
    getEnabled(name) {
      const r = db.prepare('SELECT enabled FROM accounts WHERE name = ?').get(name);
      return r ? !!r.enabled : null;
    },
  };

  const requests = {
    // 刪掉保留天數以前的紀錄。寫入與 list 都會呼叫；
    // 閒置時由啟動時一次、之後每小時一次的排程（Task 5）呼叫。
    purge() {
      const r = db.prepare('DELETE FROM requests WHERE at < ?').run(now() - retentionDays * 86400e3);
      // WAL 內已追加的影格仍含舊內容，真的刪了資料就截斷 WAL。
      if (r.changes > 0) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    },
    add(r) {
      const at = r.at ?? now();
      this.purge();
      const res = db.prepare(`INSERT INTO requests (at, key_id, task, provider, account, kind, ms, ok, reason, prompt, response, lean)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(at, r.key_id ?? null, r.task ?? null, r.provider ?? null, r.account ?? null, r.kind ?? null,
          r.ms ?? null, r.ok ?? null, r.reason ?? null, r.prompt ?? null, r.response ?? null, r.lean ?? null);
      return Number(res.lastInsertRowid);
    },
    // 某時間之後各金鑰的請求數（不含 report），只用 COUNT，不讀提示與回應
    countByKeySince(since) {
      return db.prepare("SELECT key_id, COUNT(*) AS count FROM requests WHERE at >= ? AND key_id IS NOT NULL AND kind != 'report' GROUP BY key_id ORDER BY count DESC").all(since).map((x) => ({ ...x }));
    },
    // 某時間之後依帳號、成敗、整點小時（at / 3600000 取整）分組的筆數，只用 COUNT，不讀提示與回應
    summarySince(since) {
      return db.prepare('SELECT account, ok, at / 3600000 AS h, COUNT(*) AS count FROM requests WHERE at >= ? GROUP BY account, ok, h').all(since).map((x) => ({ ...x }));
    },
    list(limit = 200) {
      this.purge();
      return db.prepare('SELECT * FROM requests ORDER BY at DESC, id DESC LIMIT ?').all(limit).map((x) => ({ ...x }));
    },
  };

  const leases = {
    start(l) {
      const r = db.prepare('INSERT INTO leases (at, key_id, task, account, "where", minutes) VALUES (?,?,?,?,?,?)')
        .run(l.at ?? now(), l.key_id ?? null, l.task ?? null, l.account, l.where ?? null, l.minutes ?? null);
      return Number(r.lastInsertRowid);
    },
    // ms：呼叫端回報的實際使用時間（歸還時才有）
    finish(id, outcome, ms = null) {
      db.prepare('UPDATE leases SET returned_at = ?, outcome = ?, ms = ? WHERE id = ? AND returned_at IS NULL').run(now(), outcome, ms ?? null, id);
    },
    open() {
      return db.prepare('SELECT * FROM leases WHERE returned_at IS NULL ORDER BY id').all().map((x) => ({ ...x }));
    },
    list(limit = 200) {
      return db.prepare('SELECT * FROM leases ORDER BY id DESC LIMIT ?').all(limit).map((x) => ({ ...x }));
    },
  };

  const cooldowns = {
    set(account, until) {
      db.prepare('INSERT INTO cooldowns (account, until) VALUES (?,?) ON CONFLICT(account) DO UPDATE SET until = excluded.until')
        .run(account, until);
    },
    get(account) {
      const r = db.prepare('SELECT until FROM cooldowns WHERE account = ?').get(account);
      return r ? r.until : null;
    },
    clear(account) {
      db.prepare('DELETE FROM cooldowns WHERE account = ?').run(account);
    },
  };

  const settings = {
    get(k, def = null) {
      const r = db.prepare('SELECT v FROM settings WHERE k = ?').get(k);
      return r ? JSON.parse(r.v) : def;
    },
    set(k, v) {
      db.prepare('INSERT INTO settings (k, v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v));
    },
  };

  // 管理頁的登入 session：只存 sid 的 SHA-256 與到期時間，不存明文；重啟後仍有效
  const sessions = {
    create(sid, expiresAt) {
      db.prepare('INSERT INTO admin_sessions (sid_hash, created_at, expires_at) VALUES (?,?,?)').run(hash(sid), now(), expiresAt);
    },
    // 回傳到期時間；沒有這筆回 null
    expiresAt(sid) {
      const r = db.prepare('SELECT expires_at FROM admin_sessions WHERE sid_hash = ?').get(hash(sid));
      return r ? r.expires_at : null;
    },
    delete(sid) {
      db.prepare('DELETE FROM admin_sessions WHERE sid_hash = ?').run(hash(sid));
    },
    // 刪掉已過期的；t 預設為現在
    purge(t = now()) {
      return Number(db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(t).changes);
    },
  };

  return { keys, accounts, requests, leases, cooldowns, settings, sessions, close: () => db.close() };
}
