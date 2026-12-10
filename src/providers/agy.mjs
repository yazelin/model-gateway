// agy 轉接器：讀額度、呼叫模型、分辨額度錯誤與其他錯誤。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';

// 解析 `agy -p /usage` 的輸出（tab 分隔）。Gemini Models 兩行放最上層（five、week…，挑 Gemini 模型用）；
// Claude and GPT models 兩行是另一條獨立額度，放在 cg（同樣四個欄位，挑 agy 裡的 claude-／gpt 模型用；沒有這兩行就沒有 cg）。
// Gemini 兩行都解析不了回 undefined（挑帳號時視為可用）；只解析到一行，另一半為 null。
const USAGE_GROUP = { 'Gemini Models': 'main', 'Claude and GPT models': 'cg' };
export function parseUsage(text) {
  const out = { five: null, week: null, fiveReset: null, weekReset: null };
  const cg = { five: null, week: null, fiveReset: null, weekReset: null };
  let found = false, cgSeen = false;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const [model, label, pct, reset] = line.split('\t').map((s) => s.trim());
    const group = USAGE_GROUP[model];
    if (!group) continue;
    const key = label === 'Five Hour Limit Remaining' ? 'five' : label === 'Weekly Limit Remaining' ? 'week' : null;
    if (!key) continue;
    if (group === 'cg') cgSeen = true;
    const m = /^(\d+(?:\.\d+)?)%$/.exec(pct ?? '');
    if (!m) continue;
    const dst = group === 'cg' ? cg : out;
    dst[key] = Number(m[1]);
    const t = Date.parse(reset ?? '');
    dst[key + 'Reset'] = Number.isNaN(t) ? null : t;
    if (group === 'main') found = true;
  }
  return found ? { ...out, ...(cgSeen ? { cg } : {}) } : undefined;
}

// 判斷是不是額度錯誤。起點是某個呼叫端自己寫的 looksLikeQuotaError，
// 但刻意比它嚴：那份把裸的 429、exhausted、rate limit 都算，這裡會把行號（file.mjs:429:10）、
// 一般字句誤判成額度錯誤。所以 429 要連著 HTTP／status／Too Many／quota／rate 才算，
// rate limit 要連著 exceeded，並拿掉單獨的 exhausted。
export function looksLikeQuotaError(text = '') {
  return /quota|RESOURCE_EXHAUSTED|credits balance is too low|rate limit(ed)? exceeded|\bHTTP 429\b|status[ :]*429|429 Too Many|\b429\b.*(quota|rate)/i.test(text);
}

// 模型名稱失效（供應商下架或改名）：agy 回
// `error: invalid model selection (--model "…") : model … is not recognized as a known model`。
// 每個帳號都會得到同樣結果，所以另成 bad_model，不換帳號。
export function looksLikeBadModel(text = '') {
  return /invalid model selection|not recognized as a known model/i.test(text);
}

const MAX_OUT = 1024 * 1024; // 每個輸出串流最多保留 1 MB（以字元計），超過只留開頭

// 精簡模式（lean）：純聊天（文字進、文字或 JSON 出、不需工具）用的自訂 agent。
// 排除 agy 預設的寫程式系統說明、內建工具與 skills，只留 finish（--json-schema 靠它交結果，拿掉會空轉）。
// 不繼承 MCP 與個人自訂。實測固定開銷從約 1.6 萬 token 降到約 1,100（docs/agy-overhead-2026-12-10.md）。
export const LEAN_AGENT_NAME = 'leanjson';
export const LEAN_AGENT_MD = `---
name: ${LEAN_AGENT_NAME}
description: Minimal chat agent with no tools.
tools: [finish]
mainAgent: true
subagent: false
excludeDefaultComponents: true
inheritMcp: false
inheritCustomizations: false
---

# System Prompt
Answer the user directly.
`;

// 建好（或修回）精簡 agent 的工作區：<ws>/.agents/agents/leanjson.md，其他什麼都不放。
// 內容跟 LEAN_AGENT_MD 不同就覆寫。回傳 ws。
export function ensureLeanWorkspace(ws) {
  const dir = path.join(ws, '.agents', 'agents');
  const file = path.join(dir, `${LEAN_AGENT_NAME}.md`);
  let cur = null;
  try { cur = fs.readFileSync(file, 'utf8'); } catch { /* 還沒有 */ }
  if (cur !== LEAN_AGENT_MD) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, LEAN_AGENT_MD);
    fs.renameSync(tmp, file);
  }
  return ws;
}

// 執行 agy。HOME 指到該帳號的家目錄，cwd 預設 /tmp（精簡模式改成工作區）。
// 逾時先對整個程序群組送 SIGTERM，killMs 後再 SIGKILL。程序結束（或逾時）後再等 graceMs，
// 管線還沒關（孫程序脫離群組握著管線）就強制關閉管線並回傳，不會永遠卡住。
// signal（AbortSignal）取消時跟逾時一樣殺掉整個程序群組，回傳 aborted:true。
// env 併進子程序環境；input 有給就用 pipe 寫進 stdin 後關閉，沒給維持 ignore。
export function runAgy({ bin = 'agy', home, cwd = '/tmp', args = [], timeoutMs = 240000, graceMs = 2000, killMs = 2000, signal, env: extraEnv, input }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    if (signal?.aborted) {
      resolve({ code: null, stdout: '', stderr: '', ms: 0, timedOut: false, truncated: false, spawnError: false, aborted: true });
      return;
    }
    const env = { ...process.env, ...(extraEnv || {}) };
    if (home) env.HOME = home;
    const hasInput = input !== undefined && input !== null;
    const child = spawn(bin, args, { cwd, env, detached: true, stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (hasInput) {
      child.stdin.on('error', () => { /* 子程序沒讀完就結束：忽略 EPIPE */ });
      child.stdin.end(input);
    }
    let stdout = '', stderr = '', done = false, timedOut = false, truncated = false, spawnError = false, aborted = false;
    let exitCode = null;
    const timers = [];
    const later = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); timers.push(t); return t; };
    const add = (cur, d) => {
      if (cur.length >= MAX_OUT) { truncated = true; return cur; }
      const next = cur + d;
      if (next.length > MAX_OUT) { truncated = true; return next.slice(0, MAX_OUT); }
      return next;
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout = add(stdout, d); });
    child.stderr.on('data', (d) => { stderr = add(stderr, d); });
    const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { /* 已結束 */ } };
    const finish = (code) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      signal?.removeEventListener('abort', onAbort);
      killGroup('SIGKILL'); // 順手清掉群組裡可能殘留的子程序
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code: timedOut || spawnError || aborted ? null : code, stdout, stderr, ms: Date.now() - t0, timedOut, truncated, spawnError, aborted });
    };
    const stop = () => {
      killGroup('SIGTERM');
      later(() => killGroup('SIGKILL'), killMs);
      later(() => finish(exitCode), graceMs);
    };
    function onAbort() { if (done || timedOut || aborted) return; aborted = true; stop(); }
    signal?.addEventListener('abort', onAbort, { once: true });
    later(() => {
      if (aborted) return;
      timedOut = true;
      stop();
    }, timeoutMs);
    child.on('error', (e) => { spawnError = true; stderr += String(e.message); finish(-1); });
    child.on('exit', (code) => { exitCode = code; later(() => finish(code), graceMs); });
    child.on('close', (code) => finish(code));
  });
}

// 查額度：跑 `-p /usage`，結束碼非 0 或解析不了回 undefined（挑帳號時視為可用）。
export async function fetchUsage({ bin = 'agy', home, timeoutMs = 20000 }) {
  const r = await runAgy({ bin, home, args: ['-p', '/usage'], timeoutMs });
  return r.code === 0 ? parseUsage(r.stdout) : undefined;
}

// 解析 `agy mcp list`：欄位 NAME TYPE STATUS COMMAND/URL，回傳 { 名稱: 'enabled'|'disabled' }。
function parseMcpList(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const c = line.trim().split(/\s+/);
    if (c.length >= 3 && (c[2] === 'enabled' || c[2] === 'disabled')) out[c[0]] = c[2];
  }
  return out;
}

// 狀態檔內容：{ nonce, names }。nonce 讓每次呼叫只刪自己寫的檔。
// 先寫同資料夾的暫存檔再改名：寫到一半當掉只會留下暫存檔，狀態檔本身不會只有半個。
const writeState = (file, names, nonce = crypto.randomUUID()) => {
  if (!file) return nonce;
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ nonce, names }), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return nonce;
};
const readState = (file) => {
  if (!file || !fs.existsSync(file)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(j)) return { nonce: null, names: j }; // 舊格式
    return { nonce: j.nonce ?? null, names: Array.isArray(j.names) ? j.names : [] };
  } catch { return { nonce: null, names: [] }; }
};
// 只有檔案內容仍是自己寫的才刪
const dropState = (file, nonce) => {
  if (!file || !nonce) return;
  const cur = readState(file);
  if (cur && cur.nonce === nonce) fs.rmSync(file, { force: true });
};

// 把狀態檔裡的 MCP 全部重新 enable 後刪檔；給啟動時的當機復原用（上次在 disable 之後、enable 之前結束）。
// chat 開頭也會先做一次，避免殘留的狀態檔被覆蓋或刪掉。
export async function restoreMcp({ bin = 'agy', home, mcpStateFile, timeoutMs = 30000 }) {
  const st = readState(mcpStateFile);
  if (!st) return { restored: [], failed: [] };
  const restored = [], failed = [];
  for (const n of st.names) {
    const r = await runAgy({ bin, home, args: ['mcp', 'enable', n], timeoutMs });
    (r.code === 0 ? restored : failed).push(n);
  }
  if (failed.length) writeState(mcpStateFile, failed, st.nonce ?? undefined); else fs.rmSync(mcpStateFile, { force: true });
  return { restored, failed };
}

// 呼叫模型。--settings 無法關閉 MCP（見 README），所以用 mcpOff 清單：
// 先讀 `agy mcp list`，只 disable 目前是 enabled 的，呼叫後只 enable 自己關掉的（finally 保證）。
// disable 前先把名單寫進 mcpStateFile，全部 enable 成功才刪；當機後由 restoreMcp 復原。
// 呼叫端必須已持有該帳號的鎖。mcp 指令的耗時都算在 timeoutMs（預設 timeoutSec+60 秒）預算內。
// 回傳的 detail 只會是固定代碼；privateDetail／privateText 可能含提示或回應內容，
// 只准寫進管理頁的私人請求紀錄，不可進公開輸出或 console。
// signal 只作用在呼叫模型那一步（MCP 的關與還原不受影響，取消後照樣還原）；取消回 reason:'aborted'。
// 模型偶爾把好幾份 JSON 物件黏在一起回（例如先回一份不合格式的、再自己補一份）。
// 照順序切出最外層的 {...}（字串裡的括號不算），從最後一份往前找第一個解析得了的。
export function parseLooseJson(text) {
  try { return { ok: true, value: JSON.parse(text) }; } catch {}
  const parts = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') { if (depth === 0) start = i; depth++; }
    else if (c === '}' && depth > 0) { depth--; if (depth === 0) parts.push(text.slice(start, i + 1)); }
  }
  for (let k = parts.length - 1; k >= 0; k--) {
    try { return { ok: true, value: JSON.parse(parts[k]) }; } catch {}
  }
  return { ok: false };
}

// lean:true 走精簡 agent（leanWorkspace 必填，沒設回 error lean_unconfigured、不呼叫模型）；沒帶或 false 跟舊版完全一樣。
export async function chat({ bin = 'agy', home, model, prompt, schema, image, timeoutSec = 180, timeoutMs, mcpOff = [], mcpStateFile, graceMs, killMs, signal, lean = false, leanWorkspace }) {
  // agy 不支援讀圖：api 已先回 400 image_unsupported，這裡再擋一次，不把圖靜默丟掉
  if (image) return { ok: false, reason: 'error', detail: 'image_unsupported' };
  if (lean === true) {
    if (!leanWorkspace) return { ok: false, reason: 'error', detail: 'lean_unconfigured' };
    try { ensureLeanWorkspace(leanWorkspace); } catch { return { ok: false, reason: 'error', detail: 'lean_unconfigured' }; }
  }
  const leanWs = lean === true ? leanWorkspace : null;
  const deadline = Date.now() + (timeoutMs ?? (timeoutSec + 60) * 1000);
  const left = (floor = 1000) => Math.max(floor, deadline - Date.now());
  const opt = { bin, home, graceMs, killMs };
  const disabled = [];
  let restoreFailed = [];
  let nonce = null;
  const restore = async () => {
    const failed = [];
    for (const n of disabled) {
      const r = await runAgy({ ...opt, args: ['mcp', 'enable', n], timeoutMs: left(10000) });
      if (r.code !== 0) failed.push(n);
    }
    if (failed.length) writeState(mcpStateFile, failed, nonce ?? undefined); else dropState(mcpStateFile, nonce);
    return failed;
  };
  const withRestore = (res) => (restoreFailed.length ? { ...res, mcpRestoreFailed: restoreFailed } : res);
  try {
    if (mcpOff.length) {
      if (readState(mcpStateFile)) { // 上次當機留下的狀態檔：先還原
        const pre = await restoreMcp({ bin, home, mcpStateFile, timeoutMs: left(10000) });
        if (pre.failed.length) return { ok: false, reason: 'error', detail: 'mcp_restore_failed', mcpRestoreFailed: pre.failed };
      }
      const l = await runAgy({ ...opt, args: ['mcp', 'list'], timeoutMs: left() });
      if (l.code !== 0) return { ok: false, reason: 'error', detail: 'mcp_disable_failed' };
      const state = parseMcpList(l.stdout);
      const todo = mcpOff.filter((n) => state[n] === 'enabled');
      if (todo.length) nonce = writeState(mcpStateFile, todo);
      for (const n of todo) {
        const r = await runAgy({ ...opt, args: ['mcp', 'disable', n], timeoutMs: left() });
        disabled.push(n); // 失敗的也列入，回復時 enable 一次無害
        if (r.code !== 0) {
          restoreFailed = await restore();
          disabled.length = 0;
          return withRestore({ ok: false, reason: 'error', detail: 'mcp_disable_failed' });
        }
      }
    }
    const res = signal?.aborted
      ? { ok: false, reason: 'aborted', detail: 'aborted' }
      : await callModel({ ...opt, model, prompt, schema, timeoutSec, timeoutMs: left(), signal, leanWs });
    restoreFailed = await restore();
    disabled.length = 0;
    return withRestore(res);
  } finally {
    if (disabled.length) await restore(); // 例外路徑：盡量還原
  }
}

async function callModel({ bin, home, model, prompt, schema, timeoutSec, timeoutMs, graceMs, killMs, signal, leanWs }) {
  const args = ['--model', model, '--print-timeout', `${timeoutSec}s`, '--output-format', 'json'];
  // 精簡模式：指定自訂 agent，並只對這次呼叫信任工作區（不改帳號的 settings.json；沒信任時 agy 找不到這個 agent）
  if (leanWs) args.push('--agent', LEAN_AGENT_NAME, '--settings', JSON.stringify({ trustedWorkspaces: [leanWs] }));
  if (schema) args.push('--json-schema', schema);
  args.push('-p', prompt);
  const r = await runAgy({ bin, home, args, timeoutMs, graceMs, killMs, signal, ...(leanWs ? { cwd: leanWs } : {}) });
  const priv = r.stderr.slice(0, 300);
  if (r.aborted) return { ok: false, reason: 'aborted', detail: 'aborted' };
  if (r.spawnError) return { ok: false, reason: 'error', detail: 'spawn_error', privateDetail: priv };
  if (r.timedOut) return { ok: false, reason: 'error', detail: 'timeout', privateDetail: priv };
  let j;
  try { j = JSON.parse(r.stdout); } catch { j = undefined; }
  if (r.code !== 0) {
    // 只看 stderr 與 stdout JSON 的 error 欄位，不看一般模型文字
    const errField = j && j.error != null ? (typeof j.error === 'string' ? j.error : JSON.stringify(j.error)) : '';
    if (looksLikeBadModel(`${r.stderr}\n${errField}`)) return { ok: false, reason: 'bad_model', detail: 'bad_model', privateDetail: `${r.stderr}\n${errField}`.trim().slice(0, 300) };
    if (looksLikeQuotaError(`${r.stderr}\n${errField}`)) return { ok: false, reason: 'quota', detail: 'quota', privateDetail: priv };
    return { ok: false, reason: 'error', detail: `exit:${r.code}`, privateDetail: priv };
  }
  if (j === undefined) return { ok: false, reason: 'bad_output', privateText: r.stdout };
  const text = typeof j.response === 'string' ? j.response : j.response == null ? '' : JSON.stringify(j.response);
  if (!schema) return { ok: true, text, ...(r.truncated ? { truncated: true } : {}) };
  // agy 內的 Claude 模型：response 是「文字＋JSON」，照 schema 的結果在 structured_output
  if (j.structured_output != null && typeof j.structured_output === 'object') return { ok: true, text, json: j.structured_output };
  if (typeof j.response !== 'string') return { ok: true, text, json: j.response };
  const parsed = parseLooseJson(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''));
  if (parsed.ok) return { ok: true, text, json: parsed.value };
  return { ok: false, reason: 'bad_output', privateText: text };
}
