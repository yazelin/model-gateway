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

export function pickOrder({
  accounts, usage = {}, cooldowns = {}, busy = new Set(), keyClass = 'normal',
  thresholds = {}, now = Date.now(), tz = DEFAULT_TZ,
}) {
  const min5h = thresholds.min5h ?? 15;
  const reserveWeek = thresholds.reserveWeek ?? 20;
  const priority = keyClass === 'priority';
  const f = fmt(tz);
  // 取得時間戳在指定時區的日期字串（YYYY-MM-DD），可直接字串比較
  const dayKey = (ts) => (ts ? f.format(new Date(ts)) : '9999-99-99');

  const names = accounts
    .map((a) => (typeof a === 'string' ? { name: a, enabled: true } : a))
    .filter((a) => a.enabled !== false)
    .map((a) => a.name);

  // 用量查不到或快取過期：視為可用，沒有重置資訊就排在有資訊的後面
  const info = (n) => {
    const x = usage[n];
    return x && now - x.at <= STALE_MS ? x : null;
  };
  const sortKey = (n) => {
    const x = info(n);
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
  const usable = names.filter((n) => {
    if (cooling(n)) { retry.push(cooldowns[n]); otherHit = true; return false; }
    const x = info(n);
    if (!x) return true;
    if (x.five != null && x.five < min5h) {
      otherHit = true;
      if (x.fiveReset) retry.push(x.fiveReset);
      return false;
    }
    if (x.week != null && x.week <= 0) {
      otherHit = true;
      if (x.weekReset) retry.push(x.weekReset);
      return false;
    }
    if (x.week != null && x.week < reserveWeek && !priority) { reserveHit = true; return false; }
    return true;
  });

  if (usable.length) return { order: busyLast(usable.sort(sorter)) };
  if (priority) {
    // 全被排除仍照用：冷卻中的放最後，各組內維持原排序、忙的在後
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
