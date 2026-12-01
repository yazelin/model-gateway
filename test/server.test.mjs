import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, '..', 'src', 'server.mjs');

// 設定裡有 claude 帳號時，進入點要能啟動（帳號池拿得到 claude 供應商）
test('server 進入點：設定含 claude 帳號也能啟動並回應 health', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-test-'));
  const home = path.join(root, 'home-c');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(root, 'c.lock'), '');
  const cfg = path.join(root, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({
    port: 0, dataDir: path.join(root, 'data'), claudeBin: path.join(here, 'fake-claude.mjs'),
    accounts: [{ name: 'c', provider: 'claude', models: ['haiku'], home, lockFile: path.join(root, 'c.lock') }],
  }));
  fs.mkdirSync(path.join(root, 'data'));
  const p = spawn(process.execPath, [server], { env: { ...process.env, GATEWAY_CONFIG: cfg }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err += d; });
  try {
    const port = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('啟動逾時：' + err)), 8000);
      p.on('exit', () => { clearTimeout(t); reject(new Error('進程結束：' + err)); });
      const iv = setInterval(() => { const m = /監聽埠 (\d+)/.exec(out); if (m) { clearInterval(iv); clearTimeout(t); resolve(Number(m[1])); } }, 50);
    });
    const r = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(r.status, 200);
  } finally { p.kill('SIGKILL'); }
});
