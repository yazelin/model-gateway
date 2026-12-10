// claude 轉接器：代跑 `claude -p`、讀 /usage 額度、分辨額度與模型名稱錯誤。
// 與 agy 共用 runAgy（啟動、逾時、取消、輸出上限）與 parseLooseJson。
import { runAgy, parseLooseJson } from './agy.mjs';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_MS = 24 * 3600 * 1000;

// 某個時區在 t（毫秒）當下的本地時間欄位；時區不存在會丟錯。
function zonedParts(t, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const p = {};
  for (const x of f.formatToParts(new Date(t))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return p;
}

// 該時區本地時間 → UTC 毫秒（用 Intl 算偏移，跨夏令時間取兩輪收斂）；本地時間不存在（例如 2月31日）回 null。
function zonedToUtc(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let t = guess;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(t, tz);
    const off = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
    t = guess - off;
  }
  const p = zonedParts(t, tz);
  return p.year === y && p.month === mo && p.day === d && p.hour === h && p.minute === mi ? t : null;
}

// 解析 `Dec 2, 5:59pm (Asia/Taipei)`、`1pm (Asia/Taipei)`（沒有日期＝今天，已過就明天）。
// 括號裡的 IANA 時區優先，沒有就用 defaultTz。沒有年份：先放今年，比 now 早超過 2 天就放明年。認不得回 null。
export function parseResetTime(text, now = Date.now(), defaultTz = 'Asia/Taipei') {
  const m = /^\s*(?:([A-Za-z]{3,9})\.?\s+(\d{1,2})\s*,?\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*(?:\(([^)]+)\))?\s*$/i.exec(String(text ?? ''));
  if (!m) return null;
  const tz = (m[6] ?? defaultTz).trim();
  let hour = Number(m[3]);
  const minute = m[4] === undefined ? 0 : Number(m[4]);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  hour = (hour % 12) + (m[5].toLowerCase() === 'pm' ? 12 : 0);
  let today;
  try { today = zonedParts(now, tz); } catch { return null; }
  if (m[1]) {
    const mon = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1;
    const day = Number(m[2]);
    if (!mon || day < 1 || day > 31) return null;
    let t = zonedToUtc(today.year, mon, day, hour, minute, tz);
    if (t !== null && t < now - 2 * DAY_MS) t = zonedToUtc(today.year + 1, mon, day, hour, minute, tz);
    return t;
  }
  const t = zonedToUtc(today.year, today.month, today.day, hour, minute, tz);
  if (t === null || t >= now) return t;
  const n = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
  return zonedToUtc(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate(), hour, minute, tz);
}

const lineRe = (label) => new RegExp(`^\\s*${label}\\s*:\\s*(\\d+(?:\\.\\d+)?)%\\s*used(?:\\s*·\\s*resets\\s+(.+?))?\\s*$`, 'i');
const SESSION = lineRe('Current session');
const WEEK = lineRe('Current week \\(all models\\)');

// 解析 `claude -p /usage` 的輸出（CLI 印「已用」，這裡回「剩餘」百分比）。範例（2026-12-01 實測）：
//   Current session: 0% used · resets Dec 1, 1pm (Asia/Taipei)
//   Current week (all models): 1% used · resets Dec 1, 3pm (Asia/Taipei)
// 只讀 session 與 all models 兩行；沒有 session 行視為已用 0%；沒有週行 week 為 null；
// 兩行都沒有（別的語系、錯誤訊息）回 undefined。Fable、Sonnet only 等其他行不讀。
export function parseClaudeUsage(text, now = Date.now()) {
  let session, week;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    session ??= SESSION.exec(line) ?? undefined;
    week ??= WEEK.exec(line) ?? undefined;
  }
  if (!session && !week) return undefined;
  const left = (m) => Math.max(0, 100 - Number(m[1]));
  const reset = (m) => (m?.[2] ? parseResetTime(m[2], now) : null);
  return {
    five: session ? left(session) : 100,
    week: week ? left(week) : null,
    fiveReset: session ? reset(session) : null,
    weekReset: week ? reset(week) : null,
  };
}

export function looksLikeClaudeQuota(text = '') {
  return /usage limit|limit reached|hit your (session |weekly )?limit|out of extra usage/i.test(text);
}

// 模型名稱不存在或沒權限：每個帳號結果都一樣，所以另成 bad_model，不換帳號。
export function looksLikeClaudeBadModel(text = '') {
  return /issue with the selected model|not_found_error|model .*(does not exist|not found)|invalid model/i.test(text);
}

// 子程序環境：只用帳號自己 CLAUDE_CONFIG_DIR 裡的登入。閘道環境裡的金鑰或權杖要拿掉，
// 不然 claude 會改用它們、不管是哪個帳號。值設成 undefined，spawn 就不會傳這個變數。
const accountEnv = (home) => ({
  CLAUDE_CONFIG_DIR: home,
  ANTHROPIC_API_KEY: undefined,
  ANTHROPIC_AUTH_TOKEN: undefined,
  CLAUDE_CODE_OAUTH_TOKEN: undefined,
});

// 呼叫模型。prompt 走 stdin（不進 argv），設定資料夾用 CLAUDE_CONFIG_DIR 指定，工具全關。
// 不支援 mcpOff（claude 帳號不關 MCP）。呼叫端必須已持有該帳號的鎖。
// 回傳的 detail 只會是固定代碼；privateDetail／privateText 可能含提示或回應內容，只准進私人請求紀錄。
// image（選填）：{ data: base64 字串, mediaType: 'image/png'|'image/jpeg'|'image/webp' }，由 api 驗過。
// 帶圖時改用 stream-json：圖跟提示包成一則使用者訊息從 stdin 送進去，工具照樣全關（不開 Read、不寫暫存檔）；
// 輸出是一行一個 JSON，取最後一行 type 為 result 的那行，欄位跟 json 輸出相同。
// lean:true（純聊天）：換掉 Claude Code 預設的系統提示、關掉斜線指令，固定開銷約 2,957 → 564 token；工具本來就全關。
export async function chat({ bin = 'claude', home, model, prompt, schema, image, timeoutSec = 180, timeoutMs, signal, graceMs, killMs, lean = false }) {
  const io = image ? ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'] : ['--output-format', 'json'];
  const args = ['-p', '--model', model, ...io, ...(schema ? ['--json-schema', schema] : []), '--tools', '', '--no-session-persistence', '--strict-mcp-config',
    ...(lean === true ? ['--system-prompt', 'Answer the user directly.', '--disable-slash-commands'] : [])];
  const input = image ? `${JSON.stringify({ type: 'user', message: { role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } },
    { type: 'text', text: prompt },
  ] } })}\n` : prompt;
  const r = await runAgy({ bin, args, input, env: accountEnv(home), timeoutMs: timeoutMs ?? (timeoutSec + 60) * 1000, graceMs, killMs, signal });
  const priv = r.stderr.slice(0, 300);
  if (r.aborted) return { ok: false, reason: 'aborted', detail: 'aborted' };
  if (r.spawnError) return { ok: false, reason: 'error', detail: 'spawn_error', privateDetail: priv };
  if (r.timedOut) return { ok: false, reason: 'error', detail: 'timeout', privateDetail: priv };
  let j;
  try { j = image ? lastResult(r.stdout) : JSON.parse(r.stdout); } catch { j = undefined; }
  const isObj = j && typeof j === 'object' && !Array.isArray(j);
  if (r.code !== 0 || (isObj && j.is_error === true)) {
    const result = isObj && j.result != null ? (typeof j.result === 'string' ? j.result : JSON.stringify(j.result)) : '';
    const all = `${result}\n${r.stderr}`;
    const privateDetail = all.trim().slice(0, 300);
    if (looksLikeClaudeBadModel(all)) return { ok: false, reason: 'bad_model', detail: 'bad_model', privateDetail };
    if (looksLikeClaudeQuota(all)) return { ok: false, reason: 'quota', detail: 'quota', privateDetail };
    return { ok: false, reason: 'error', detail: `exit:${r.code}`, privateDetail };
  }
  if (!isObj) return { ok: false, reason: 'bad_output', detail: 'bad_output', privateText: r.stdout };
  const text = typeof j.result === 'string' ? j.result : j.result == null ? '' : JSON.stringify(j.result);
  if (!schema) return { ok: true, text, ...(r.truncated ? { truncated: true } : {}) };
  if (j.structured_output != null) return { ok: true, text, json: j.structured_output };
  const parsed = parseLooseJson(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''));
  if (parsed.ok) return { ok: true, text, json: parsed.value };
  return { ok: false, reason: 'bad_output', detail: 'bad_output', privateText: text };
}

// stream-json 輸出：從最後一行往前找 type 為 result 的那行；沒有回 undefined
function lastResult(out) {
  const lines = String(out).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l) continue;
    try { const o = JSON.parse(l); if (o && o.type === 'result') return o; } catch { /* 不是 JSON 的行跳過 */ }
  }
  return undefined;
}

export async function fetchUsage({ bin = 'claude', home, timeoutMs = 20000, now = Date.now() }) {
  const r = await runAgy({ bin, args: ['-p', '/usage', '--output-format', 'text', '--no-session-persistence', '--strict-mcp-config'], env: accountEnv(home), timeoutMs });
  return r.code === 0 ? parseClaudeUsage(r.stdout, now) : undefined;
}
