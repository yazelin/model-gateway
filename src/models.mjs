// 模型名稱規則：封鎖清單、比對、判斷由哪種帳號跑、帳號是否允許該模型。
export const BLOCKED_MODELS = Object.freeze(['fable', 'claude-fable', 'claude-fable-*']);

export function normModel(m) {
  return String(m ?? '').trim().toLowerCase();
}

// 結尾 * 是前綴比對，其他是完全相等（大小寫與前後空白不計）。
export function matchModel(pattern, model) {
  const p = normModel(pattern);
  const m = normModel(model);
  return p.endsWith('*') ? m.startsWith(p.slice(0, -1)) : p === m;
}

// 硬規定：正規化後以 fable 或 claude-fable 開頭的一律封鎖（fable[1m]、fable-5、claude-fable[1m]…），設定拿不掉。
const BLOCKED_PREFIXES = Object.freeze(['fable', 'claude-fable']);

export function isBlocked(model, extra = []) {
  const m = normModel(model);
  if (BLOCKED_PREFIXES.some((p) => m.startsWith(p))) return true;
  return [...BLOCKED_MODELS, ...extra].some((p) => matchModel(p, model));
}

export function providerOf(model) {
  const m = normModel(model);
  return ['haiku', 'sonnet', 'opus', 'fable'].includes(m) || m.startsWith('claude-') ? 'claude' : 'agy';
}

// models 為 null 表示不限；封鎖清單永遠優先。
export function allows(account, model) {
  if (isBlocked(model)) return false;
  return account.models == null || account.models.some((p) => matchModel(p, model));
}

// 額度家族：agy 帳號的 Gemini 與「Claude and GPT models」是兩條獨立額度，挑帳號、冷卻都分開算。
// agy 帳號跑 claude-／gpt 開頭的模型＝'cg'；其他（含 claude 帳號）＝'main'。
export function familyOf(provider, model) {
  const m = normModel(model);
  return provider === 'agy' && (m.startsWith('claude-') || m.startsWith('gpt')) ? 'cg' : 'main';
}
// 冷卻紀錄的鍵：main 沿用帳號名稱（舊紀錄照用），cg 是「帳號名:cg」
export const coolKey = (name, fam = 'main') => (fam === 'cg' ? `${name}:cg` : name);
