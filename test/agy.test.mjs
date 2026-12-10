import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUsage, looksLikeQuotaError, runAgy, chat, restoreMcp, fetchUsage } from '../src/providers/agy.mjs';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agy.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-'));
const withEnv = async (vars, fn) => {
  const old = {};
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; process.env[k] = vars[k]; }
  try { return await fn(); } finally { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
};

const USAGE = [
  'Gemini Models\tWeekly Limit Remaining\t50%\t2026-12-03T08:07:01Z',
  'Gemini Models\tFive Hour Limit Remaining\t94%\t2026-11-30T10:17:33Z',
  'Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-02T09:47:26Z',
  'Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t',
].join('\n');

test('parseUsage：Gemini 兩行放最上層，Claude and GPT 兩行放 cg（兩條獨立額度）', () => {
  assert.deepEqual(parseUsage(USAGE), {
    five: 94, week: 50,
    fiveReset: Date.parse('2026-11-30T10:17:33Z'), weekReset: Date.parse('2026-12-03T08:07:01Z'),
    cg: { five: null, week: 0, fiveReset: null, weekReset: Date.parse('2026-12-02T09:47:26Z') },
  });
});

test('parseUsage：沒有 Claude and GPT 行就沒有 cg', () => {
  assert.equal(parseUsage('Gemini Models\tWeekly Limit Remaining\t50%\t2026-12-03T08:07:01Z').cg, undefined);
});

test('chat：agy 回 structured_output 時優先用它（agy 內 Claude 模型的 response 是文字＋JSON）', async () => {
  const home = tmp();
  await withEnv({ FAKE_AGY_MODE: 'structured' }, async () => {
    const r = await chat({ bin, home, model: 'claude-sonnet-5-5-low', prompt: 'x', schema: '{"type":"object"}', timeoutSec: 10 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.json, { pick: 2 });
  });
});

test('parseUsage：只有一行時另一半為 null', () => {
  const r = parseUsage('Gemini Models\tWeekly Limit Remaining\t50%\t2026-12-03T08:07:01Z');
  assert.equal(r.week, 50);
  assert.equal(r.five, null);
  assert.equal(r.fiveReset, null);
});

test('parseUsage：disabled 視為 null；兩行都解析不了回 undefined', () => {
  const r = parseUsage('Gemini Models\tFive Hour Limit Remaining\tdisabled\t\nGemini Models\tWeekly Limit Remaining\t30%\t2026-12-03T08:07:01Z');
  assert.equal(r.five, null);
  assert.equal(r.week, 30);
  assert.equal(parseUsage('Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-02T09:47:26Z'), undefined);
  assert.equal(parseUsage(''), undefined);
  assert.equal(parseUsage(undefined), undefined);
  assert.equal(parseUsage('Gemini Models\tFive Hour Limit Remaining\tdisabled\t'), undefined);
});

test('looksLikeQuotaError', () => {
  assert.ok(looksLikeQuotaError('Error: RESOURCE_EXHAUSTED'));
  assert.ok(looksLikeQuotaError('Rate limit exceeded'));
  assert.ok(!looksLikeQuotaError('connection reset'));
  assert.ok(!looksLikeQuotaError());
});

test('chat：取 response 當 text', async () => {
  await withEnv({ FAKE_AGY_RESPONSE: '你好' }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'm1', prompt: 'hi', timeoutSec: 10 });
    assert.equal(r.ok, true);
    assert.equal(r.text, '你好');
  });
});

test('chat：參數照 decide 的寫法，有 schema 才帶 --json-schema', async () => {
  const log = path.join(tmp(), 'log');
  await withEnv({ FAKE_AGY_LOG: log, FAKE_AGY_RESPONSE: '{"a":1}' }, async () => {
    const schema = '{"type":"object"}';
    const r = await chat({ bin, home: tmp(), model: 'm1', prompt: 'hi', schema, timeoutSec: 10 });
    assert.deepEqual(r.json, { a: 1 });
    const args = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
    assert.deepEqual(args, ['--model', 'm1', '--print-timeout', '10s', '--output-format', 'json', '--json-schema', schema, '-p', 'hi']);
    fs.writeFileSync(log, '');
    await chat({ bin, home: tmp(), model: 'm1', prompt: 'hi', timeoutSec: 10 });
    const a2 = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
    assert.ok(!a2.includes('--json-schema'));
  });
});

test('chat：schema 時 response 為壞 JSON 回 bad_output', async () => {
  await withEnv({ FAKE_AGY_RESPONSE: '這不是 JSON' }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'm', prompt: 'x', schema: '{}', timeoutSec: 10 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'bad_output');
  });
});

test('chat：response 外面包 ```json 圍欄也能解析', async () => {
  await withEnv({ FAKE_AGY_RESPONSE: '```json\n{"k":2}\n```' }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'm', prompt: 'x', schema: '{}', timeoutSec: 10 });
    assert.deepEqual(r.json, { k: 2 });
  });
});

test('chat：stdout 不是 JSON 回 bad_output', async () => {
  await withEnv({ FAKE_AGY_MODE: 'badjson' }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'm', prompt: 'x', timeoutSec: 10 });
    assert.equal(r.reason, 'bad_output');
  });
});

test('chat：額度錯誤回 quota、程序錯誤回 error', async () => {
  await withEnv({ FAKE_AGY_MODE: 'quota' }, async () => {
    assert.equal((await chat({ bin, home: tmp(), model: 'm', prompt: 'x', timeoutSec: 10 })).reason, 'quota');
  });
  await withEnv({ FAKE_AGY_MODE: 'error' }, async () => {
    assert.equal((await chat({ bin, home: tmp(), model: 'm', prompt: 'x', timeoutSec: 10 })).reason, 'error');
  });
});

test('chat：模型名稱失效（stderr 或 stdout JSON 的 error）回 bad_model', async () => {
  for (const mode of ['badmodel', 'badmodeljson']) {
    await withEnv({ FAKE_AGY_MODE: mode }, async () => {
      const r = await chat({ bin, home: tmp(), model: 'gone-model', prompt: 'x', timeoutSec: 10 });
      assert.equal(r.ok, false, mode);
      assert.equal(r.reason, 'bad_model', mode);
      assert.equal(r.detail, 'bad_model', mode);
      assert.equal(typeof r.privateDetail, 'string', mode);
      assert.ok(r.privateDetail.length <= 300, mode);
    });
  }
});

test('chat：逾時回 error，且整個程序群組被殺', async () => {
  const childFile = path.join(tmp(), 'child.pid');
  await withEnv({ FAKE_AGY_MODE: 'sleep', FAKE_AGY_SLEEP: '30', FAKE_AGY_CHILD: childFile }, async () => {
    const t0 = Date.now();
    const r = await chat({ bin, home: tmp(), model: 'm', prompt: 'x', timeoutSec: 1, timeoutMs: 800 });
    assert.equal(r.reason, 'error');
    assert.ok(Date.now() - t0 < 5000);
    const pid = Number(fs.readFileSync(childFile, 'utf8'));
    await new Promise((res) => setTimeout(res, 200));
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    assert.equal(alive, false);
  });
});

test('chat：signal 取消時回 aborted，整個程序群組被殺，MCP 照樣還原', async () => {
  const d = tmp();
  const childFile = path.join(d, 'child.pid');
  const mcp = path.join(d, 'mcp.json');
  fs.writeFileSync(mcp, JSON.stringify({ s1: 'enabled' }));
  await withEnv({ FAKE_AGY_MODE: 'sleep', FAKE_AGY_SLEEP: '30', FAKE_AGY_CHILD: childFile, FAKE_AGY_MCP_STATE: mcp }, async () => {
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 500);
    const r = await chat({ bin, home: d, model: 'm', prompt: 'x', timeoutSec: 30, mcpOff: ['s1'], mcpStateFile: path.join(d, 'st.json'), signal: ac.signal });
    assert.equal(r.reason, 'aborted');
    assert.ok(Date.now() - t0 < 5000);
    const pid = Number(fs.readFileSync(childFile, 'utf8'));
    await new Promise((res) => setTimeout(res, 200));
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    assert.equal(alive, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(mcp, 'utf8')), { s1: 'enabled' });
  });
});

test('runAgy：signal 已取消就不啟動', async () => {
  const ac = new AbortController();
  ac.abort();
  const r = await runAgy({ bin, home: tmp(), args: ['-p', 'x'], signal: ac.signal });
  assert.equal(r.aborted, true);
  assert.equal(r.code, null);
});

test('runAgy：HOME 與 cwd', async () => {
  const home = tmp();
  const r = await runAgy({ bin, home, args: ['-p', '/usage'], timeoutMs: 5000 });
  assert.equal(r.code, 0);
  assert.equal(typeof r.ms, 'number');
});

const origRead = (p) => fs.readFileSync(p, 'utf8');
const callsOf = (log) => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const mcpCalls = (log) => callsOf(log).filter((c) => c[0] === 'mcp' && c[1] !== 'list').map((c) => c.slice(1).join(' '));
const setup = (state, extra = {}) => {
  const d = tmp();
  const f = { log: path.join(d, 'log'), st: path.join(d, 'mcp.json'), sf: path.join(d, 'state.json'), snap: path.join(d, 'snap') };
  fs.writeFileSync(f.st, JSON.stringify(state));
  return { f, env: { FAKE_AGY_LOG: f.log, FAKE_AGY_MCP_STATE: f.st, FAKE_AGY_SNAP_FROM: f.sf, FAKE_AGY_SNAP_TO: f.snap, ...extra } };
};
const args = (f) => ({ bin, home: tmp(), model: 'm', prompt: 'x', timeoutSec: 10, mcpStateFile: f.sf });

test('mcpOff：只關原本 enabled 的，之後只開自己關的（錯誤時也會）', async () => {
  for (const mode of ['ok', 'error']) {
    const { f, env } = setup({ s1: 'enabled', s2: 'disabled', s3: 'enabled' }, { FAKE_AGY_MODE: mode });
    await withEnv(env, async () => {
      await chat({ ...args(f), mcpOff: ['s1', 's2'] });
      assert.deepEqual(mcpCalls(f.log), ['disable s1', 'enable s1']);
      assert.deepEqual(JSON.parse(fs.readFileSync(f.st, 'utf8')), { s1: 'enabled', s2: 'disabled', s3: 'enabled' });
      assert.deepEqual(JSON.parse(fs.readFileSync(f.snap, 'utf8')).names, ['s1']); // 呼叫當下狀態檔在
      assert.ok(!fs.existsSync(f.sf));
    });
  }
});

test('mcpOff：狀態檔權限 600', async () => {
  const { f, env } = setup({ s1: 'enabled' }, { FAKE_AGY_MODE: 'sleep', FAKE_AGY_SLEEP: '0' });
  await withEnv(env, async () => {
    await chat({ ...args(f), mcpOff: ['s1'], timeoutMs: 20000 });
    assert.equal(fs.statSync(f.snap).mode & 0o777, 0o600);
  });
});

test('mcpOff：disable 失敗不呼叫模型並還原已關的', async () => {
  const { f, env } = setup({ s1: 'enabled', s2: 'enabled' }, { FAKE_AGY_MCP_FAIL: 'disable:s2' });
  await withEnv(env, async () => {
    const r = await chat({ ...args(f), mcpOff: ['s1', 's2'] });
    assert.equal(r.ok, false);
    assert.equal(r.detail, 'mcp_disable_failed');
    assert.ok(!callsOf(f.log).some((c) => c[0] === '--model'));
    assert.equal(JSON.parse(fs.readFileSync(f.st, 'utf8')).s1, 'enabled');
    assert.ok(!fs.existsSync(f.sf));
  });
});

test('mcpOff：enable 失敗回 mcpRestoreFailed 並保留狀態檔', async () => {
  const { f, env } = setup({ s1: 'enabled', s2: 'enabled' }, { FAKE_AGY_MCP_FAIL: 'enable:s2' });
  await withEnv(env, async () => {
    const r = await chat({ ...args(f), mcpOff: ['s1', 's2'] });
    assert.equal(r.ok, true);
    assert.deepEqual(r.mcpRestoreFailed, ['s2']);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.sf, 'utf8')).names, ['s2']);
  });
});

test('mcpOff：狀態檔先寫暫存檔再改名，不直接寫進狀態檔（寫到一半當掉不會留下半個檔）', async () => {
  const { f, env } = setup({ s1: 'enabled', s2: 'enabled' }, { FAKE_AGY_MCP_FAIL: 'enable:s2' });
  const writes = [], renames = [];
  const origWrite = fs.writeFileSync, origRename = fs.renameSync;
  fs.writeFileSync = function (file, ...rest) { writes.push(String(file)); return origWrite.call(this, file, ...rest); };
  fs.renameSync = function (from, to) { renames.push([String(from), String(to)]); return origRename.call(this, from, to); };
  try {
    await withEnv(env, async () => { await chat({ ...args(f), mcpOff: ['s1', 's2'] }); });
  } finally { fs.writeFileSync = origWrite; fs.renameSync = origRename; }
  assert.ok(!writes.includes(f.sf), '不直接寫狀態檔');
  assert.equal(renames.filter(([, to]) => to === f.sf).length, 2, '開頭寫一次、還原失敗再寫一次，都是改名');
  for (const [from] of renames) assert.equal(path.dirname(from), path.dirname(f.sf), '暫存檔在同一個資料夾（改名才是原子的）');
  assert.deepEqual(JSON.parse(origRead(f.sf)).names, ['s2']);
  assert.equal(fs.statSync(f.sf).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(f.sf)).filter((n) => n.includes('.tmp')), [], '不留暫存檔');
});

test('restoreMcp：當機後狀態檔還在，啟動時復原', async () => {
  const { f, env } = setup({ s1: 'disabled', s2: 'disabled' });
  fs.writeFileSync(f.sf, JSON.stringify(['s1']));
  await withEnv(env, async () => {
    const r = await restoreMcp({ bin, home: tmp(), mcpStateFile: f.sf });
    assert.deepEqual(r.restored, ['s1']);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.st, 'utf8')), { s1: 'enabled', s2: 'disabled' });
    assert.ok(!fs.existsSync(f.sf));
    assert.deepEqual(await restoreMcp({ bin, home: tmp(), mcpStateFile: f.sf }), { restored: [], failed: [] });
  });
});

test('孫程序脫離群組握著管線：仍在逾時加寬限內回來', async () => {
  const childFile = path.join(tmp(), 'c.pid');
  await withEnv({ FAKE_AGY_MODE: 'escape', FAKE_AGY_CHILD: childFile }, async () => {
    const t0 = Date.now();
    const r = await runAgy({ bin, home: tmp(), args: [], timeoutMs: 5000, graceMs: 300 });
    assert.ok(Date.now() - t0 < 3000);
    assert.equal(r.code, 0);
    try { process.kill(Number(fs.readFileSync(childFile, 'utf8')), 'SIGKILL'); } catch { /* 已結束 */ }
  });
});

test('逾時加孫程序握管線：仍會回來', async () => {
  const childFile = path.join(tmp(), 'c.pid');
  await withEnv({ FAKE_AGY_MODE: 'escape', FAKE_AGY_CHILD: childFile }, async () => {
    const t0 = Date.now();
    const r = await runAgy({ bin, home: tmp(), args: [], timeoutMs: 20, graceMs: 300, killMs: 100 });
    assert.ok(Date.now() - t0 < 3000);
    assert.ok(r);
    try { process.kill(Number(fs.readFileSync(childFile, 'utf8')), 'SIGKILL'); } catch { /* 已結束 */ }
  });
});

test('超過 64KB 的中文回應沒有亂碼', async () => {
  const big = '測試中文回應'.repeat(5000);
  await withEnv({ FAKE_AGY_RESPONSE: big }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'm', prompt: 'x', timeoutSec: 10 });
    assert.equal(r.text, big);
    assert.ok(!r.text.includes('\uFFFD'));
  });
});

test('額度判斷：負控制', async () => {
  await withEnv({ FAKE_AGY_RESPONSE: '這個 429 與 rate limit 只是文字' }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'm', prompt: 'x', timeoutSec: 10 });
    assert.equal(r.ok, true);
  });
  assert.ok(!looksLikeQuotaError('at file.mjs:429:10'));
  assert.ok(!looksLikeQuotaError('resources exhausted locally'));
  assert.ok(looksLikeQuotaError('RESOURCE_EXHAUSTED'));
  assert.ok(looksLikeQuotaError('HTTP 429'));
  assert.ok(looksLikeQuotaError('rate limit exceeded'));
});

test('exit 0 且 stdout 不是 JSON，即使含額度字樣也是 bad_output；原文只在 privateText', async () => {
  await withEnv({ FAKE_AGY_MODE: 'badjson' }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'm', prompt: 'x', timeoutSec: 10 });
    assert.equal(r.reason, 'bad_output');
    assert.equal(r.text, undefined);
    assert.equal(r.privateText, 'not json at all');
  });
});

test('detail 只會是固定代碼', async () => {
  const ok = /^(timeout|exit:\d+|spawn_error|quota|bad_model|mcp_disable_failed)$/;
  for (const [vars, want] of [[{ FAKE_AGY_MODE: 'quota' }, 'quota'], [{ FAKE_AGY_MODE: 'error' }, 'exit:2'], [{ FAKE_AGY_MODE: 'badmodel' }, 'bad_model']]) {
    await withEnv(vars, async () => {
      const r = await chat({ bin, home: tmp(), model: 'm', prompt: 'x', timeoutSec: 10 });
      assert.equal(r.detail, want);
      assert.match(r.detail, ok);
      assert.ok(r.privateDetail.length <= 300);
    });
  }
  const t = await withEnv({ FAKE_AGY_MODE: 'sleep', FAKE_AGY_SLEEP: '30' }, () => chat({ bin, home: tmp(), model: 'm', prompt: 'x', timeoutSec: 1, timeoutMs: 300, graceMs: 200, killMs: 100 }));
  assert.equal(t.detail, 'timeout');
  const s = await chat({ bin: '/nonexistent/agy', home: tmp(), model: 'm', prompt: 'x', timeoutSec: 1 });
  assert.equal(s.detail, 'spawn_error');
});

test('chat 開頭先處理當機留下的狀態檔，之後照原流程', async () => {
  const { f, env } = setup({ box: 'disabled' });
  fs.writeFileSync(f.sf, JSON.stringify(['box']));
  await withEnv(env, async () => {
    const r = await chat({ ...args(f), mcpOff: ['box'] });
    assert.equal(r.ok, true);
    assert.deepEqual(mcpCalls(f.log), ['enable box', 'disable box', 'enable box']);
    assert.equal(JSON.parse(fs.readFileSync(f.st, 'utf8')).box, 'enabled');
    assert.ok(!fs.existsSync(f.sf));
  });
});

test('殘留狀態檔、mcpOff 都已是 disabled 時，復原後狀態檔不會被當成自己的刪錯', async () => {
  const { f, env } = setup({ box: 'disabled', other: 'enabled' });
  fs.writeFileSync(f.sf, JSON.stringify({ nonce: 'old', names: ['box'] }));
  await withEnv(env, async () => {
    await chat({ ...args(f), mcpOff: ['other'] });
    assert.equal(JSON.parse(fs.readFileSync(f.st, 'utf8')).box, 'enabled');
    assert.equal(JSON.parse(fs.readFileSync(f.st, 'utf8')).other, 'enabled');
  });
});

test('殘留狀態檔復原失敗：不呼叫模型、檔案保留', async () => {
  const { f, env } = setup({ box: 'disabled' }, { FAKE_AGY_MCP_FAIL: 'enable:box' });
  fs.writeFileSync(f.sf, JSON.stringify(['box']));
  await withEnv(env, async () => {
    const r = await chat({ ...args(f), mcpOff: ['box'] });
    assert.equal(r.ok, false);
    assert.equal(r.detail, 'mcp_restore_failed');
    assert.deepEqual(r.mcpRestoreFailed, ['box']);
    assert.ok(!callsOf(f.log).some((c) => c[0] === '--model'));
    assert.ok(fs.existsSync(f.sf));
  });
});

test('chat：response 是好幾份 JSON 黏在一起時取最後一份完整的', async () => {
  await withEnv({ FAKE_AGY_RESPONSE: '{"a":null,"k":1}\n{"a":{"t":"x"},"k":2,"s":"含 } 與 { 的字串"}' }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'm', prompt: 'x', schema: '{}', timeoutSec: 10 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.json, { a: { t: 'x' }, k: 2, s: '含 } 與 { 的字串' });
  });
});

test('chat：黏在一起但最後一份不完整時，取前面那份完整的', async () => {
  await withEnv({ FAKE_AGY_RESPONSE: '{"k":1} {"k":' }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'm', prompt: 'x', schema: '{}', timeoutSec: 10 });
    assert.deepEqual(r.json, { k: 1 });
  });
});

test('runAgy：input 寫進 stdin、env 併進子程序環境', async () => {
  const r = await runAgy({ bin: 'cat', input: 'from stdin' });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'from stdin');
  const e = await runAgy({ bin: 'sh', args: ['-c', 'printf %s "$GW_TEST_VAR"'], env: { GW_TEST_VAR: 'v1' } });
  assert.equal(e.stdout, 'v1');
});

test('runAgy：沒給 input 時 stdin 是 ignore（讀到立即結束）', async () => {
  const r = await runAgy({ bin: 'cat' });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
});

test('fetchUsage：跑 -p /usage 並解析；結束碼非 0 回 undefined', async () => {
  await withEnv({ FAKE_AGY_USAGE: USAGE }, async () => {
    const u = await fetchUsage({ bin, home: tmp() });
    assert.equal(u.five, 94);
    assert.equal(u.week, 50);
  });
  await withEnv({ FAKE_AGY_USAGE: '' }, async () => assert.equal(await fetchUsage({ bin, home: tmp() }), undefined));
  assert.equal(await fetchUsage({ bin: 'false', home: tmp() }), undefined);
});

// ── 精簡模式（lean）：純聊天不帶 agy 預設的寫程式系統說明與工具 ──
import { LEAN_AGENT_NAME, LEAN_AGENT_MD, ensureLeanWorkspace } from '../src/providers/agy.mjs';

const lastLine = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').pop();

test('ensureLeanWorkspace：建出 .agents/agents/leanjson.md，工具只有 finish、排除預設元件；重跑不變', () => {
  const ws = path.join(tmp(), 'lean-ws');
  assert.equal(ensureLeanWorkspace(ws), ws);
  const f = path.join(ws, '.agents', 'agents', `${LEAN_AGENT_NAME}.md`);
  const md = fs.readFileSync(f, 'utf8');
  assert.equal(md, LEAN_AGENT_MD);
  assert.match(md, /^tools: \[finish\]$/m);
  assert.match(md, /^excludeDefaultComponents: true$/m);
  assert.match(md, /^inheritMcp: false$/m);
  assert.match(md, /^inheritCustomizations: false$/m);
  // 負控制：不給任何讀寫檔、shell、網路工具
  assert.doesNotMatch(md, /run_command|edit_file|read_file|write_file|web|browser|shell/i);
  // 工作區裡除了 agent 檔沒有別的檔案
  assert.deepEqual(fs.readdirSync(ws), ['.agents']);
  fs.writeFileSync(f, '被改掉');
  ensureLeanWorkspace(ws);
  assert.equal(fs.readFileSync(f, 'utf8'), LEAN_AGENT_MD, '內容被改會寫回');
});

test('chat lean：參數多 --agent leanjson 與只信任工作區的 --settings，cwd 是工作區', async () => {
  const d = tmp(), log = path.join(d, 'log'), cwdLog = path.join(d, 'cwd');
  const ws = path.join(d, 'lean-ws');
  const schema = '{"type":"object"}';
  await withEnv({ FAKE_AGY_LOG: log, FAKE_AGY_CWD_LOG: cwdLog, FAKE_AGY_RESPONSE: '{"a":1}' }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'm1', prompt: 'hi', schema, timeoutSec: 10, lean: true, leanWorkspace: ws });
    assert.equal(r.ok, true);
    assert.deepEqual(r.json, { a: 1 });
  });
  assert.deepEqual(JSON.parse(lastLine(log)), ['--model', 'm1', '--print-timeout', '10s', '--output-format', 'json',
    '--agent', 'leanjson', '--settings', JSON.stringify({ trustedWorkspaces: [ws] }), '--json-schema', schema, '-p', 'hi']);
  assert.equal(fs.realpathSync(lastLine(cwdLog)), fs.realpathSync(ws));
  assert.ok(fs.existsSync(path.join(ws, '.agents', 'agents', 'leanjson.md')), '呼叫時自動建好 agent 檔');
});

test('chat 負控制：沒帶 lean（或 lean:false）時參數與舊版完全相同、cwd 是 /tmp，不建工作區', async () => {
  const d = tmp(), log = path.join(d, 'log'), cwdLog = path.join(d, 'cwd');
  const ws = path.join(d, 'lean-ws');
  await withEnv({ FAKE_AGY_LOG: log, FAKE_AGY_CWD_LOG: cwdLog }, async () => {
    for (const lean of [undefined, false]) {
      await chat({ bin, home: tmp(), model: 'm1', prompt: 'hi', timeoutSec: 10, lean, leanWorkspace: ws });
      assert.deepEqual(JSON.parse(lastLine(log)), ['--model', 'm1', '--print-timeout', '10s', '--output-format', 'json', '-p', 'hi']);
      assert.equal(fs.realpathSync(lastLine(cwdLog)), fs.realpathSync('/tmp'));
    }
  });
  assert.ok(!fs.existsSync(ws));
});

test('chat lean 但沒設工作區：回 error lean_unconfigured，不呼叫模型', async () => {
  const log = path.join(tmp(), 'log');
  await withEnv({ FAKE_AGY_LOG: log }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'm1', prompt: 'hi', timeoutSec: 10, lean: true });
    assert.equal(r.ok, false);
    assert.equal(r.detail, 'lean_unconfigured');
  });
  assert.ok(!fs.existsSync(log));
});

test('chat lean：MCP 關開照舊（行為不變）', async () => {
  const d = tmp(), log = path.join(d, 'log'), st = path.join(d, 'mcp.json');
  fs.writeFileSync(st, JSON.stringify({ s1: 'enabled' }));
  await withEnv({ FAKE_AGY_LOG: log, FAKE_AGY_MCP_STATE: st }, async () => {
    const r = await chat({ bin, home: tmp(), model: 'm', prompt: 'x', timeoutSec: 10, mcpOff: ['s1'], mcpStateFile: path.join(d, 'sf'), lean: true, leanWorkspace: path.join(d, 'ws') });
    assert.equal(r.ok, true);
  });
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls.filter((c) => c[0] === 'mcp').map((c) => c.slice(1).join(' ')), ['list', 'disable s1', 'enable s1']);
  assert.deepEqual(JSON.parse(fs.readFileSync(st, 'utf8')), { s1: 'enabled' });
});
