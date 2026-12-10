import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseResetTime, parseClaudeUsage, looksLikeClaudeQuota, looksLikeClaudeBadModel, chat, fetchUsage } from '../src/providers/claude.mjs';
import * as mod from '../src/providers/claude.mjs';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'claude-test-'));
const withEnv = async (vars, fn) => {
  const old = {};
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; process.env[k] = vars[k]; }
  try { return await fn(); } finally { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
};
const logLines = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

// 2026-12-01 實測的 /usage 輸出
// 沒有 Current session 行：session 已用 0%
const C = [
  'Current session: 0% used · resets Dec 1, 1pm (Asia/Taipei)',
  'Current week (all models): 1% used · resets Dec 1, 3pm (Asia/Taipei)',
].join('\n');
// 沒有 session 行，all models 與 Fable 兩行都有
const D = [
  'Current week (all models): 85% used · resets Dec 2, 5:59pm (Asia/Taipei)',
  'Current week (Fable): 24% used · resets Dec 2, 5:59pm (Asia/Taipei)',
].join('\n');
const NOW = Date.parse('2026-12-01T03:00:00Z');

test('parseClaudeUsage：c 有兩行', () => {
  assert.deepEqual(parseClaudeUsage(C, NOW), {
    five: 100, week: 99,
    fiveReset: Date.parse('2026-12-01T13:00:00+08:00'), weekReset: Date.parse('2026-12-01T15:00:00+08:00'),
  });
});

test('parseClaudeUsage：d 沒有 session 行，Fable 行不讀', () => {
  assert.deepEqual(parseClaudeUsage(D, NOW), {
    five: 100, fiveReset: null, week: 15, weekReset: Date.parse('2026-12-02T17:59:00+08:00'),
  });
});

test('parseClaudeUsage：只有 Fable 或 Sonnet only 行 → week null；其餘文字 → undefined', () => {
  const only = 'Current session: 10% used\nCurrent week (Fable): 24% used · resets Dec 2, 5:59pm (Asia/Taipei)\nCurrent week (Sonnet only): 3% used';
  const r = parseClaudeUsage(only, NOW);
  assert.equal(r.week, null);
  assert.equal(r.weekReset, null);
  assert.equal(r.five, 90);
  assert.equal(r.fiveReset, null); // 沒有 resets 段
  // 只有 Fable 行、什麼都沒有可讀 → 兩行都沒有，依規格回 undefined（不能拿 24 當週額度）
  assert.equal(parseClaudeUsage('Current week (Fable): 24% used', NOW), undefined);
  assert.equal(parseClaudeUsage('', NOW), undefined);
  assert.equal(parseClaudeUsage('Error: not logged in', NOW), undefined);
  assert.equal(parseClaudeUsage(undefined, NOW), undefined);
});

test('parseResetTime：各種寫法', () => {
  assert.equal(parseResetTime('Dec 1, 1pm (Asia/Taipei)', NOW), Date.parse('2026-12-01T13:00:00+08:00'));
  assert.equal(parseResetTime('Dec 2, 5:59pm (Asia/Taipei)', NOW), Date.parse('2026-12-02T17:59:00+08:00'));
  assert.equal(parseResetTime('Dec 1, 12am (Asia/Taipei)', NOW), Date.parse('2026-12-01T00:00:00+08:00'));
  assert.equal(parseResetTime('Dec 1, 12pm (Asia/Taipei)', NOW), Date.parse('2026-12-01T12:00:00+08:00'));
  assert.equal(parseResetTime('Dec 1, 1pm (America/New_York)', NOW), Date.parse('2026-12-01T13:00:00-05:00'));
  // 沒有括號：用預設時區
  assert.equal(parseResetTime('Dec 1, 1pm', NOW), Date.parse('2026-12-01T13:00:00+08:00'));
  assert.equal(parseResetTime('Dec 1, 1pm', NOW, 'UTC'), Date.parse('2026-12-01T13:00:00Z'));
});

test('parseResetTime：沒有日期＝今天，已過就明天', () => {
  // NOW 是台北 11:00
  assert.equal(parseResetTime('1pm (Asia/Taipei)', NOW), Date.parse('2026-12-01T13:00:00+08:00'));
  assert.equal(parseResetTime('9am (Asia/Taipei)', NOW), Date.parse('2026-12-02T09:00:00+08:00'));
});

test('parseResetTime：沒有年份，早太多就是明年', () => {
  const t = parseResetTime('Jan 1, 1am (Asia/Taipei)', Date.parse('2026-12-31T00:00:00Z'));
  assert.equal(t, Date.parse('2027-01-01T01:00:00+08:00'));
  // 只早 1 天仍算今年
  assert.equal(parseResetTime('Dec 1, 1pm (Asia/Taipei)', Date.parse('2026-12-02T00:00:00Z')), Date.parse('2026-12-01T13:00:00+08:00'));
});

test('parseResetTime：認不得回 null', () => {
  for (const s of ['', 'soon', 'Foo 1, 1pm (Asia/Taipei)', 'Dec 1, 25pm (Asia/Taipei)', 'Dec 1, 1pm (Not/AZone)', null, undefined]) assert.equal(parseResetTime(s, NOW), null, String(s));
});

test('looksLikeClaudeQuota、looksLikeClaudeBadModel', () => {
  for (const s of ['Claude AI usage limit reached', 'You have hit your session limit', 'hit your weekly limit', 'You are out of extra usage', 'limit reached']) assert.equal(looksLikeClaudeQuota(s), true, s);
  for (const s of ['connection reset', 'file.mjs:429:10', '']) assert.equal(looksLikeClaudeQuota(s), false, s);
  for (const s of ["There's an issue with the selected model (x). It may not exist", 'not_found_error', 'model foo does not exist', 'model foo not found', 'invalid model']) assert.equal(looksLikeClaudeBadModel(s), true, s);
  assert.equal(looksLikeClaudeBadModel('usage limit reached'), false);
});

test('不匯出 restoreMcp', () => assert.equal(mod.restoreMcp, undefined));

test('chat：參數完全照規定、prompt 走 stdin、帶設定資料夾', async () => {
  const home = tmp(), log = path.join(tmp(), 'log');
  await withEnv({ FAKE_CLAUDE_LOG: log }, async () => {
    const r = await chat({ bin, home, model: 'sonnet', prompt: 'SECRET-PROMPT' });
    assert.deepEqual(r, { ok: true, text: 'hello' });
  });
  const [l] = logLines(log);
  assert.deepEqual(l.args, ['-p', '--model', 'sonnet', '--output-format', 'json', '--tools', '', '--no-session-persistence', '--strict-mcp-config']);
  assert.equal(l.stdin, 'SECRET-PROMPT');
  assert.equal(l.configDir, home);
  assert.ok(!l.args.join(' ').includes('SECRET-PROMPT'));
});

test('chat：有 schema 取 structured_output，參數多 --json-schema', async () => {
  const home = tmp(), log = path.join(tmp(), 'log');
  const schema = '{"type":"object"}';
  await withEnv({ FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_STRUCTURED: '{"a":1}' }, async () => {
    const r = await chat({ bin, home, model: 'haiku', prompt: 'p', schema });
    assert.equal(r.ok, true);
    assert.deepEqual(r.json, { a: 1 });
  });
  assert.deepEqual(logLines(log)[0].args, ['-p', '--model', 'haiku', '--output-format', 'json', '--json-schema', schema, '--tools', '', '--no-session-persistence', '--strict-mcp-config']);
});

test('chat：有 schema 但沒有 structured_output 時解析 result；解析不了 bad_output', async () => {
  const home = tmp();
  // FAKE_CLAUDE_STRUCTURED=null 讓 structured_output 為 null
  await withEnv({ FAKE_CLAUDE_STRUCTURED: 'null', FAKE_CLAUDE_RESPONSE: '```json\n{"b":2}\n```' }, async () => {
    const r = await chat({ bin, home, model: 'sonnet', prompt: 'p', schema: '{}' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.json, { b: 2 });
  });
  await withEnv({ FAKE_CLAUDE_STRUCTURED: 'null', FAKE_CLAUDE_RESPONSE: 'plain words' }, async () => {
    const r = await chat({ bin, home, model: 'sonnet', prompt: 'p', schema: '{}' });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'bad_output');
    assert.equal(r.privateText, 'plain words');
  });
});

test('chat：quota／badmodel／badjson／error 分類，detail 不含原文', async () => {
  const run = async (mode) => {
    const home = tmp();
    fs.writeFileSync(path.join(home, 'fake-mode'), mode);
    return chat({ bin, home, model: 'sonnet', prompt: 'p' });
  };
  const q = await run('quota');
  assert.equal(q.ok, false);
  assert.equal(q.reason, 'quota');
  assert.ok(!/usage limit/i.test(q.detail));
  assert.match(q.privateDetail, /usage limit reached/);
  const b = await run('badmodel');
  assert.equal(b.reason, 'bad_model');
  assert.ok(!/issue|selected/i.test(b.detail));
  assert.match(b.privateDetail, /selected model/);
  const j = await run('badjson');
  assert.equal(j.reason, 'bad_output');
  assert.equal(j.privateText, 'not json at all');
  const e = await run('error');
  assert.equal(e.reason, 'error');
  assert.equal(e.detail, 'exit:2');
  assert.match(e.privateDetail, /connection reset/);
});

test('chat：逾時、取消、找不到程式', async () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, 'fake-mode'), 'sleep');
  const t = await chat({ bin, home, model: 'sonnet', prompt: 'p', timeoutMs: 300, graceMs: 100, killMs: 100 });
  assert.equal(t.reason, 'error');
  assert.equal(t.detail, 'timeout');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const a = await chat({ bin, home, model: 'sonnet', prompt: 'p', signal: ac.signal, graceMs: 100, killMs: 100 });
  assert.equal(a.reason, 'aborted');
  const s = await chat({ bin: '/nonexistent/claude', home, model: 'sonnet', prompt: 'p' });
  assert.equal(s.detail, 'spawn_error');
});

test('fetchUsage：參數、設定資料夾、解析', async () => {
  const home = tmp(), log = path.join(tmp(), 'log');
  fs.writeFileSync(path.join(home, 'fake-usage.txt'), C);
  await withEnv({ FAKE_CLAUDE_LOG: log }, async () => {
    const u = await fetchUsage({ bin, home, now: NOW });
    assert.equal(u.week, 99);
    assert.equal(u.five, 100);
  });
  const [l] = logLines(log);
  assert.deepEqual(l.args, ['-p', '/usage', '--output-format', 'text', '--no-session-persistence', '--strict-mcp-config']);
  assert.equal(l.configDir, home);
  const bad = tmp();
  fs.writeFileSync(path.join(bad, 'fake-usage.txt'), 'Error: not logged in');
  assert.equal(await fetchUsage({ bin, home: bad, now: NOW }), undefined);
  assert.equal(await fetchUsage({ bin: 'false', home, now: NOW }), undefined);
});

test('parseClaudeUsage：已用超過 100% 時剩餘夾在 0', () => {
  const r = parseClaudeUsage('Current session: 104% used\nCurrent week (all models): 100.5% used', NOW);
  assert.equal(r.five, 0);
  assert.equal(r.week, 0);
});

test('chat：bad_output 帶 detail bad_output（無 schema 的壞 JSON、有 schema 解析不了都是）', async () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, 'fake-mode'), 'badjson');
  const j = await chat({ bin, home, model: 'sonnet', prompt: 'p' });
  assert.equal(j.reason, 'bad_output');
  assert.equal(j.detail, 'bad_output');
  await withEnv({ FAKE_CLAUDE_STRUCTURED: 'null', FAKE_CLAUDE_RESPONSE: 'plain words' }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'sonnet', prompt: 'p', schema: '{}' });
    assert.equal(r.reason, 'bad_output');
    assert.equal(r.detail, 'bad_output');
  });
});

test('chat 與 fetchUsage：子程序環境拿掉 ANTHROPIC_API_KEY、ANTHROPIC_AUTH_TOKEN、CLAUDE_CODE_OAUTH_TOKEN，只留 CLAUDE_CONFIG_DIR', async () => {
  const dir = tmp(), home = tmp();
  const out = path.join(dir, 'env.txt');
  const envBin = path.join(dir, 'env-claude');
  // 假 claude：把看得到的環境變數名稱附加到 out，再印一行合法輸出
  fs.writeFileSync(envBin, `#!/bin/sh\nenv >> "${out}"\necho '{"type":"result","is_error":false,"result":"ok"}'\n`, { mode: 0o755 });
  const vars = { ANTHROPIC_API_KEY: 'k1', ANTHROPIC_AUTH_TOKEN: 'k2', CLAUDE_CODE_OAUTH_TOKEN: 'k3', KEEP_ME: 'yes' };
  await withEnv(vars, async () => {
    const r = await chat({ bin: envBin, home, model: 'sonnet', prompt: 'p' });
    assert.equal(r.ok, true);
    await fetchUsage({ bin: envBin, home });
  });
  const lines = fs.readFileSync(out, 'utf8').split('\n');
  const names = lines.map((l) => l.split('=')[0]);
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) assert.ok(!names.includes(k), k);
  assert.equal(lines.filter((l) => l === `CLAUDE_CONFIG_DIR=${home}`).length, 2, '兩次呼叫都帶設定資料夾');
  assert.equal(lines.filter((l) => l === 'KEEP_ME=yes').length, 2, '其他環境變數照常傳');
});

// 測試用的假圖：只有 PNG 檔頭加幾個位元組，不是真實圖片
const FAKE_PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-image-bytes')]);

test('chat 帶圖：改用 stream-json 從 stdin 送圖，工具仍全關、argv 不含任何檔案路徑', async () => {
  const home = tmp(), log = path.join(tmp(), 'log');
  await withEnv({ FAKE_CLAUDE_LOG: log }, async () => {
    const r = await chat({ bin, home, model: 'sonnet', prompt: 'SECRET-PROMPT', image: { data: FAKE_PNG.toString('base64'), mediaType: 'image/png' } });
    assert.deepEqual(r, { ok: true, text: `saw 1 image/png ${FAKE_PNG.length}` });
  });
  const [l] = logLines(log);
  assert.deepEqual(l.args, ['-p', '--model', 'sonnet', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--tools', '', '--no-session-persistence', '--strict-mcp-config']);
  // 負控制：不開 Read、不給 allowedTools、不寫暫存檔讓 CLI 讀
  assert.ok(!l.args.some((a) => /Read|allowed|\//.test(a)), l.args.join(' '));
  const lines = l.stdin.trim().split('\n');
  assert.equal(lines.length, 1);
  const msg = JSON.parse(lines[0]);
  assert.equal(msg.type, 'user');
  assert.deepEqual(msg.message.content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: FAKE_PNG.toString('base64') } },
    { type: 'text', text: 'SECRET-PROMPT' },
  ]);
});

test('chat 帶圖＋schema：取最後一行 result 的 structured_output', async () => {
  const home = tmp(), log = path.join(tmp(), 'log');
  await withEnv({ FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_STRUCTURED: '{"guess":"房子"}' }, async () => {
    const r = await chat({ bin, home, model: 'sonnet', prompt: 'p', schema: '{}', image: { data: FAKE_PNG.toString('base64'), mediaType: 'image/png' } });
    assert.equal(r.ok, true);
    assert.deepEqual(r.json, { guess: '房子' });
  });
  assert.ok(logLines(log)[0].args.includes('--json-schema'));
});

test('chat 帶圖：quota、badmodel 照樣分類；stream 輸出沒有 result 行算 bad_output', async () => {
  const image = { data: FAKE_PNG.toString('base64'), mediaType: 'image/png' };
  const run = async (mode) => {
    const home = tmp();
    fs.writeFileSync(path.join(home, 'fake-mode'), mode);
    return chat({ bin, home, model: 'sonnet', prompt: 'p', image });
  };
  assert.equal((await run('quota')).reason, 'quota');
  assert.equal((await run('badmodel')).reason, 'bad_model');
  const j = await run('badjson');
  assert.equal(j.reason, 'bad_output');
});

test('chat lean：加 --system-prompt 與 --disable-slash-commands，工具仍全關；負控制：不帶 lean 參數不變', async () => {
  const home = tmp(), log = path.join(tmp(), 'log');
  await withEnv({ FAKE_CLAUDE_LOG: log }, async () => {
    assert.equal((await chat({ bin, home, model: 'sonnet', prompt: 'p', lean: true })).ok, true);
    await chat({ bin, home, model: 'sonnet', prompt: 'p', lean: false });
    await chat({ bin, home, model: 'sonnet', prompt: 'p' });
  });
  const [lean, off, none] = logLines(log);
  assert.deepEqual(lean.args, ['-p', '--model', 'sonnet', '--output-format', 'json', '--tools', '', '--no-session-persistence', '--strict-mcp-config',
    '--system-prompt', 'Answer the user directly.', '--disable-slash-commands']);
  const old = ['-p', '--model', 'sonnet', '--output-format', 'json', '--tools', '', '--no-session-persistence', '--strict-mcp-config'];
  assert.deepEqual(off.args, old);
  assert.deepEqual(none.args, old);
  assert.equal(lean.stdin, 'p');
});
