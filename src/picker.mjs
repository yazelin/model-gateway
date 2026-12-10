// 帳號挑選：排除冷卻與額度不足的帳號、週重置最早者先用，再加週額度保留線。純函式，不碰資料庫。

const STALE_MS = 30 * 60 * 1000;

const DEFAULT_TZ = 'Asia/Taipei';

function fmt(tz) {
  const opt = { year: 'numeric', month: '2-digit', day: '2-digit' };
  try {
    return new Intl.DateTimeFormat('en-CA', { ...opt, timeZone: tz });
  } catch {
    // 時區無效（例如 TZ=:/etc/localtime）就退回台北
    return new Intl.DateTimeFormat('en-CA', { ...opt, timeZone: DEFAULT_TZ });
  }
}

// 用量查不到或快取過期一律視為未知（不排除）
const freshUsage = (usage, n, now) => {
  const x = usage[n];
  return x && now - x.at <= STALE_MS ? x : null;
};

// 一個帳號被哪些規則排除：回傳 [{ kind, until? }]，空陣列＝可用。
// kind：cooling（冷卻中）、five（五小時低於 min5h）、week（週額度用光）、reserve（週額度低於保留線，priority 不算）。
// until 是該規則解除的時間（不知道就沒有）。pickOrder 與借出時的「留一個給文字呼叫」共用這一套。
export function exclusions(n, {
  usage = {}, cooldowns = {}, thresholds = {}, priority = false, now = Date.now(),
}) {
  const min5h = thresholds.min5h ?? 15;
  const reserveWeek = thresholds.reserveWeek ?? 20;
  const out = [];
  if ((cooldowns[n] ?? 0) > now) out.push({ kind: 'cooling', until: cooldowns[n] });
  const x = freshUsage(usage, n, now);
  if (!x) return out;
  if (x.five != null && x.five < min5h) out.push({ kind: 'five', ...(x.fiveReset ? { until: x.fiveReset } : {}) });
  if (x.week != null && x.week <= 0) out.push({ kind: 'week', ...(x.weekReset ? { until: x.weekReset } : {}) });
  else if (x.week != null && x.week < reserveWeek && !priority) out.push({ kind: 'reserve' });
  return out;
}

export function pickOrder({
  accounts, usage = {}, cooldowns = {}, busy = new Set(), keyClass = 'normal',
  thresholds = {}, now = Date.now(), tz = DEFAULT_TZ, fallback = true, prefer = [], minWeek = 0, sortBy = 'reset',
}) {
  const min5h = thresholds.min5h ?? 15;
  const reserveWeek = thresholds.reserveWeek ?? 20;
  const priority = keyClass === 'priority';
  const f = fmt(tz);
  // 取得時間戳在指定時區的日期字串（YYYY-MM-DD），可直接字串比較
  const dayKey = (ts) => (ts ? f.format(new Date(ts)) : '9999-99-99');

  const enabledNames = accounts
    .map((a) => (typeof a === 'string' ? { name: a, enabled: true } : a))
    .filter((a) => a.enabled !== false)
    .map((a) => a.name);
  // minWeek（呼叫端選填，例如試玩 40）：週剩低於它的帳號整個不算候選，priority 全被擋也不硬用；額度未知的不擋（同保留線）
  const lowWeek = (n) => { const x = freshUsage(usage, n, now); return minWeek > 0 && !!x && x.week != null && x.week < minWeek; };
  const names = enabledNames.filter((n) => !lowWeek(n));
  if (enabledNames.length && !names.length) return { order: [], reason: 'reserve', why: 'min_week' };

  // 用量查不到或快取過期：視為可用，沒有重置資訊就排在有資訊的後面
  const info = (n) => freshUsage(usage, n, now);
  // sortBy 'remaining'（agy 的 Claude/GPT 家族用，亞澤 12-10）：五小時與每週取較低者，剩得多的先用，讓帳號輪流扛；
  // 'reset'（預設）：週重置最早者先用、同天週剩多的先
  const sortKey = (n) => {
    const x = info(n);
    if (sortBy === 'remaining') {
      if (!x) return ['', 0];
      const left = Math.min(x.five ?? 100, x.week ?? 100);
      return ['', -left];
    }
    return x ? [dayKey(x.weekReset), -(x.week ?? 0)] : ['9999-99-99', 0];
  };
  const sorter = (a, b) => {
    const [da, wa] = sortKey(a);
    const [db, wb] = sortKey(b);
    return da < db ? -1 : da > db ? 1 : wa - wb;
  };
  const busyLast = (list) => [
    ...list.filter((n) => !busy.has(n)),
    ...list.filter((n) => busy.has(n)),
  ];

  const cooling = (n) => (cooldowns[n] ?? 0) > now;
  const retry = [];
  let reserveHit = false;
  let otherHit = false;
  // 只看第一條排除原因（冷卻＞五小時＞週額度＞保留線），與原本的判斷順序一致
  const usable = names.filter((n) => {
    const [first] = exclusions(n, { usage, cooldowns, thresholds: { min5h, reserveWeek }, priority, now });
    if (!first) return true;
    if (first.kind === 'reserve') { reserveHit = true; return false; }
    otherHit = true;
    if (first.until) retry.push(first.until);
    return false;
  });

  if (usable.length) {
    // prefer：只在已經可用的帳號裡調順序（不認得、被排除的名字自然落空），照給的順序排最前，其餘照一般排序；忙的仍在最後
    const sorted = usable.sort(sorter);
    const first = [...new Set(prefer)].filter((n) => sorted.includes(n));
    return { order: busyLast([...first, ...sorted.filter((n) => !first.includes(n))]) };
  }
  if (priority && fallback) {
    // 全被排除仍照用（fallback:false 時不照用，跟 normal 一樣回 unavailable）：冷卻中的放最後，各組內維持原排序、忙的在後
    const sorted = [...names].sort(sorter);
    return {
      order: [
        ...busyLast(sorted.filter((n) => !cooling(n))),
        ...busyLast(sorted.filter(cooling)),
      ],
    };
  }
  // 只有全部被排除的帳號都是因保留線才回 reserve；混有其他原因就回 unavailable
  if (reserveHit && !otherHit) return { order: [], reason: 'reserve' };
  // 已過去的重置時間不可信，至少 60 秒後再試
  const earliest = retry.length ? Math.min(...retry) : null;
  const retryAt = earliest === null ? null : earliest < now ? now + 60000 : earliest;
  return { order: [], reason: 'unavailable', retryAt };
}
