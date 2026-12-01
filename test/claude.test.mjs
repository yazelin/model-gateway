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
  assert.deepEqual(l.args, ['-p', '--model', 'sonnet', '--output-format', 'json', '--tools', '', '--no-session-persistence']);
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
  assert.deepEqual(logLines(log)[0].args, ['-p', '--model', 'haiku', '--output-format', 'json', '--json-schema', schema, '--tools', '', '--no-session-persistence']);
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
  assert.deepEqual(l.args, ['-p', '/usage', '--output-format', 'text', '--no-session-persistence']);
  assert.equal(l.configDir, home);
  const bad = tmp();
  fs.writeFileSync(path.join(bad, 'fake-usage.txt'), 'Error: not logged in');
  assert.equal(await fetchUsage({ bin, home: bad, now: NOW }), undefined);
  assert.equal(await fetchUsage({ bin: 'false', home, now: NOW }), undefined);
});
