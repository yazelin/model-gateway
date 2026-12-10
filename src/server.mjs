#!/usr/bin/env node
// 閘道進入點：載入設定、開資料庫、建帳號池、開始監聽。console 只印單行，不含提示與金鑰。
import { loadConfig } from './config.mjs';
import { openDb } from './db.mjs';
import { createPool } from './pool.mjs';
import { createApi } from './api.mjs';
import * as agy from './providers/agy.mjs';
import * as claude from './providers/claude.mjs';
import path from 'node:path';

const config = loadConfig();
const db = openDb(config.dataDir, { retentionDays: config.retentionDays });
// 精簡模式（lean）的 agy 工作區：只放一份 agent 檔的空資料夾，啟動時建好
const leanWorkspace = agy.ensureLeanWorkspace(config.leanWorkspace ?? path.join(path.resolve(config.dataDir), 'lean-ws'));
const providers = { agy: { ...agy, leanWorkspace }, claude: { ...claude, bin: config.claudeBin } };
const pool = await createPool({ config, db, providers, autoSweep: false, autoRefresh: true });
const api = createApi({ config, db, pool, providers });

db.requests.purge();
db.sessions.purge();
await new Promise((resolve, reject) => { api.server.once('error', reject); api.server.listen(config.port, process.env.GATEWAY_HOST || '127.0.0.1', resolve); });
console.log(`[server] 監聽埠 ${api.server.address().port}`);

const sweepTimer = setInterval(() => { pool.sweep().catch(() => console.error('[server] sweep 失敗')); }, 60e3);
const purgeTimer = setInterval(() => { try { db.requests.purge(); db.sessions.purge(); } catch { console.error('[server] purge 失敗'); } }, 3600e3);

let closing = false;
async function shutdown(sig) {
  if (closing) return;
  closing = true;
  console.log(`[server] 收到 ${sig}，關閉`);
  clearInterval(sweepTimer);
  clearInterval(purgeTimer);
  await api.shutdown(10000); // 先中止進行中的呼叫並等 agy 被殺，再放鎖
  pool.close();
  try { db.close(); } catch { /* 已關 */ }
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
