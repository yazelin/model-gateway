#!/usr/bin/env node
// 假的 claude：行為由環境變數與設定資料夾裡的檔案控制，測試專用，不連任何網路。
//   FAKE_CLAUDE_LOG       每次呼叫附加一行 JSON：{ args, configDir, stdin }
//   FAKE_CLAUDE_MODE      ok（預設）｜quota｜badmodel｜badjson｜error｜sleep
//   FAKE_CLAUDE_RESPONSE  ok 模式的 result 字串（預設 hello）
//   FAKE_CLAUDE_STRUCTURED ok 模式帶 --json-schema 時的 structured_output（JSON 字串，預設 {"ok":true}）
//   FAKE_CLAUDE_SLEEP     sleep 模式睡幾秒
//   $CLAUDE_CONFIG_DIR/fake-usage.txt 存在時，-p /usage 印這個檔
//   $CLAUDE_CONFIG_DIR/fake-mode      存在時，內容取代 FAKE_CLAUDE_MODE
import fs from 'node:fs';

const env = process.env;
const args = process.argv.slice(2);
let stdin = '';
try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* stdin 關閉或沒有 */ }
if (env.FAKE_CLAUDE_LOG) fs.appendFileSync(env.FAKE_CLAUDE_LOG, JSON.stringify({ args, configDir: env.CLAUDE_CONFIG_DIR, stdin }) + '\n');

const dir = env.CLAUDE_CONFIG_DIR || '';
const pi = args.indexOf('-p');
if (pi >= 0 && args[pi + 1] === '/usage') {
  const f = dir ? `${dir}/fake-usage.txt` : '';
  process.stdout.write(f && fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  process.exit(0);
}

const modeFile = dir ? `${dir}/fake-mode` : '';
const mode = (modeFile && fs.existsSync(modeFile) ? fs.readFileSync(modeFile, 'utf8').trim() : env.FAKE_CLAUDE_MODE) || 'ok';
const result = (is_error, text, extra = {}) => process.stdout.write(JSON.stringify({ type: 'result', subtype: is_error ? 'error' : 'success', is_error, result: text, ...extra }));

if (mode === 'quota') {
  result(true, 'Claude AI usage limit reached');
  process.exit(1);
} else if (mode === 'badmodel') {
  const mi = args.indexOf('--model');
  result(true, `There's an issue with the selected model (${mi >= 0 ? args[mi + 1] : ''}). It may not exist or you may not have access to it.`);
  process.exit(1);
} else if (mode === 'error') {
  process.stderr.write('connection reset\n');
  process.exit(2);
} else if (mode === 'badjson') {
  process.stdout.write('not json at all');
} else if (mode === 'sleep') {
  setTimeout(() => process.exit(0), Number(env.FAKE_CLAUDE_SLEEP || 5) * 1000);
} else {
  const extra = args.includes('--json-schema') ? { structured_output: JSON.parse(env.FAKE_CLAUDE_STRUCTURED || '{"ok":true}') } : {};
  result(false, env.FAKE_CLAUDE_RESPONSE ?? 'hello', extra);
}
