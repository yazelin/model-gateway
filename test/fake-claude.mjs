#!/usr/bin/env node
// 假的 claude：行為由環境變數與設定資料夾裡的檔案控制，測試專用，不連任何網路。
//   FAKE_CLAUDE_LOG       每次呼叫附加一行 JSON：{ args, configDir, stdin }
//   FAKE_CLAUDE_MODE      ok（預設）｜quota｜badmodel｜badjson｜error｜sleep
//   FAKE_CLAUDE_RESPONSE  ok 模式的 result 字串（預設 hello）
//   FAKE_CLAUDE_STRUCTURED ok 模式帶 --json-schema 時的 structured_output（JSON 字串，預設 {"ok":true}）
//   FAKE_CLAUDE_SLEEP     sleep 模式睡幾秒
//   帶 --input-format stream-json 時：stdin 每行一個 JSON 訊息，輸出改成一行一個 JSON（stream-json），
//   最後一行是 result；ok 模式沒設 FAKE_CLAUDE_RESPONSE 時回「saw <圖數> <media_type> <位元組數>」。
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
const stream = args[args.indexOf('--input-format') + 1] === 'stream-json' && args.includes('--input-format');
const result = (is_error, text, extra = {}) => {
  const line = JSON.stringify({ type: 'result', subtype: is_error ? 'error' : 'success', is_error, result: text, ...extra });
  // stream-json：前面先印幾行別種訊息，result 在最後一行
  process.stdout.write(stream ? `${JSON.stringify({ type: 'system', subtype: 'init' })}\n${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } })}\n${line}\n` : line);
};
// stream-json 輸入裡的圖片：回報看到幾張、型別、解碼後幾個位元組
const sawImages = () => {
  const imgs = [];
  for (const l of stdin.split('\n')) {
    if (!l.trim()) continue;
    for (const c of JSON.parse(l).message?.content ?? []) if (c.type === 'image') imgs.push(c.source);
  }
  return `saw ${imgs.length} ${imgs.map((i) => `${i.media_type} ${Buffer.from(i.data, 'base64').length}`).join(' ')}`.trim();
};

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
  result(false, env.FAKE_CLAUDE_RESPONSE ?? (stream ? sawImages() : 'hello'), extra);
}
