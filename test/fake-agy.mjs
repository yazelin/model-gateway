#!/usr/bin/env node
// 假的 agy：行為由環境變數控制，測試專用，不連任何網路。
//   FAKE_AGY_USAGE   -p /usage 時印出的文字
//   FAKE_AGY_MODE    ok（預設）｜badjson｜quota｜error｜sleep｜badmodel｜badmodeljson
//   FAKE_AGY_RESPONSE ok 模式回的 response 字串
//   FAKE_AGY_SLEEP   sleep 模式睡幾秒
//   FAKE_AGY_LOG     每次呼叫把 argv 以 JSON 一行附加到此檔
//   FAKE_AGY_CONC    把「同時執行數」附加到此檔（進場 +1、離場 -1 的當下值）
//   FAKE_AGY_CHILD   sleep 模式額外開一個子程序，pid 寫到此檔
//   $HOME/fake-usage.txt 存在時，-p /usage 改印這個檔（讓每個帳號的額度不同）
//   $HOME/fake-mode      存在時，內容取代 FAKE_AGY_MODE（讓每個帳號的行為不同）
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const env = process.env;
const args = process.argv.slice(2);
if (env.FAKE_AGY_LOG) fs.appendFileSync(env.FAKE_AGY_LOG, JSON.stringify(args) + '\n');
//   FAKE_AGY_CWD_LOG 每次呼叫把工作目錄附加一行到此檔
if (env.FAKE_AGY_CWD_LOG) fs.appendFileSync(env.FAKE_AGY_CWD_LOG, process.cwd() + '\n');

const conc = (d) => {
  if (!env.FAKE_AGY_CONC) return;
  const lock = env.FAKE_AGY_CONC + '.n';
  const n = (fs.existsSync(lock) ? Number(fs.readFileSync(lock, 'utf8')) : 0) + d;
  fs.writeFileSync(lock, String(n));
  fs.appendFileSync(env.FAKE_AGY_CONC, n + '\n');
};

//   FAKE_AGY_MCP_STATE 檔案，JSON：{ 伺服器名: 'enabled'|'disabled' }，給 mcp list／enable／disable 用
//   FAKE_AGY_MCP_FAIL  逗號分隔，如 'disable:s2,enable:s1'，指定的呼叫回非零結束碼
//   FAKE_AGY_SNAP_FROM／FAKE_AGY_SNAP_TO 呼叫模型時把 FROM 檔內容複製到 TO（驗證呼叫當下狀態檔存在）
//   mode escape：開一個 setsid 的孫程序握著管線不放，自己立刻結束；pid 寫到 FAKE_AGY_CHILD
if (args[0] === 'mcp') {
  const st = env.FAKE_AGY_MCP_STATE;
  const read = () => (st && fs.existsSync(st) ? JSON.parse(fs.readFileSync(st, 'utf8')) : {});
  if (args[1] === 'list') {
    process.stdout.write('NAME  TYPE  STATUS  COMMAND/URL\n');
    for (const [n, v] of Object.entries(read())) process.stdout.write(`${n}  stdio  ${v}  cmd\n`);
    process.exit(0);
  }
  if ((env.FAKE_AGY_MCP_FAIL || '').split(',').includes(`${args[1]}:${args[2]}`)) {
    process.stderr.write('mcp failed\n');
    process.exit(1);
  }
  if (st) { const o = read(); o[args[2]] = args[1] === 'enable' ? 'enabled' : 'disabled'; fs.writeFileSync(st, JSON.stringify(o)); }
  process.exit(0);
}
const pi = args.indexOf('-p');
if (pi >= 0 && args[pi + 1] === '/usage') {
  const f = env.HOME ? `${env.HOME}/fake-usage.txt` : '';
  process.stdout.write(f && fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : env.FAKE_AGY_USAGE || '');
  process.exit(0);
}

conc(1);
if (env.FAKE_AGY_SNAP_FROM && fs.existsSync(env.FAKE_AGY_SNAP_FROM)) fs.copyFileSync(env.FAKE_AGY_SNAP_FROM, env.FAKE_AGY_SNAP_TO);
const modeFile = env.HOME ? `${env.HOME}/fake-mode` : '';
const mode = (modeFile && fs.existsSync(modeFile) ? fs.readFileSync(modeFile, 'utf8').trim() : env.FAKE_AGY_MODE) || 'ok';
if (mode === 'escape') {
  const c = spawn('setsid', ['sleep', '30'], { stdio: 'inherit', detached: true });
  fs.writeFileSync(env.FAKE_AGY_CHILD, String(c.pid));
  setTimeout(() => process.exit(0), 100);
} else if (mode === 'sleep') {
  if (env.FAKE_AGY_CHILD) {
    const c = spawn('sleep', ['60'], { stdio: 'ignore' });
    fs.writeFileSync(env.FAKE_AGY_CHILD, String(c.pid));
  }
  setTimeout(() => { conc(-1); process.exit(0); }, Number(env.FAKE_AGY_SLEEP || 5) * 1000);
} else if (mode === 'quota') {
  process.stderr.write('Error: RESOURCE_EXHAUSTED: quota exceeded\n');
  conc(-1); process.exit(1);
} else if (mode === 'badmodel' || mode === 'badmodeljson') {
  // 模型名稱失效（供應商下架）：agy 的實際訊息。badmodel 寫 stderr，badmodeljson 只寫在 stdout JSON 的 error 欄位
  const mi = args.indexOf('--model');
  const name = mi >= 0 ? args[mi + 1] : '';
  const msg = `error: invalid model selection (--model "${name}") : model ${name} is not recognized as a known model`;
  if (mode === 'badmodel') process.stderr.write(msg + '\n');
  else process.stdout.write(JSON.stringify({ error: msg }));
  conc(-1); process.exit(1);
} else if (mode === 'error') {
  process.stderr.write('connection reset\n');
  conc(-1); process.exit(2);
} else if (mode === 'badjson') {
  process.stdout.write('not json at all');
  conc(-1);
} else if (mode === 'structured') {
  // agy 內的 Claude 模型帶 --json-schema：response 是「文字＋JSON」，正確結果在 structured_output（12-10 在 .11 實測的格式）
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', response: '好冷喔。\n{"pick":1}\n', structured_output: { pick: 2 } }));
  conc(-1);
} else {
  process.stdout.write(JSON.stringify({ response: env.FAKE_AGY_RESPONSE ?? 'hello', usage: { tokens: 1 } }));
  conc(-1);
}
