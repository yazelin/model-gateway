// 帳號池：每帳號一把主機鎖檔（flock）、照挑選順序代跑、借出帳號、額度快取、冷卻、重開後復原。
// 不在 console 印任何金鑰、登入資訊或提示內容。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pickOrder, exclusions } from './picker.mjs';
import { allows, familyOf, coolKey } from './models.mjs';

const USAGE_TTL_MS = 2 * 60 * 1000; // 額度快取 2 分鐘
const USAGE_TIMEOUT_MS = 20 * 1000; // 查一次 /usage 最多 20 秒
const LEASE_GRACE_MS = 5 * 60 * 1000; // 借出超過 minutes＋5 分鐘就收回
const QUOTA_FALLBACK_MS = 3600 * 1000; // 撞額度但查不到重置時間：冷卻 1 小時
const SWEEP_EVERY_MS = 60 * 1000;
const REFRESH_EVERY_MS = 2 * 60 * 1000; // 背景更新閒置帳號額度的間隔
const RETRY_REASONS = new Set(['error', 'quota']); // 只有這兩種換帳號（bad_model、bad_output 每個帳號結果都一樣，不換）

const fail = (code, name) => Object.assign(new Error(`${code}：帳號 ${name}`), { code, account: name });

// 啟動檢查：鎖檔必須已存在（不自動建立，路徑寫錯就不會悄悄失去互斥），flock 必須跑得動。
// 結束碼 0（拿得到）或 1（別人拿著）都算可用；啟動不了是 flock_unavailable，其他是 lockfile_unreadable。
function checkLockFile(flockBin, a) {
  if (!fs.existsSync(a.lockFile)) throw fail('lockfile_missing', a.name);
  const r = spawnSync(flockBin, ['-n', '-w', '0', a.lockFile, '-c', 'true'], { stdio: 'ignore', timeout: 10000 });
  if (r.error) throw fail('flock_unavailable', a.name);
  if (r.status !== 0 && r.status !== 1) throw fail('lockfile_unreadable', a.name);
}

// 拿一把主機鎖：起常駐的 flock 子程序當持有者，拿到後印一行；關掉它的 stdin 就放開。
// waitSec 為 0 時不等（-n），否則最多等 waitSec 秒（-w）。
// 回傳 { holder } 拿到；{ error:true } 是 flock 啟動不了；{} 是拿不到。附 cancel() 可中途取消等待。
// 持有者在 release() 之前結束（cat 或 flock 被殺）＝鎖已經放開，透過 holder.onLost 回報。
// 閘道整個掛掉時 stdin 跟著關閉，cat 結束，鎖自動放開。
function acquireLock(flockBin, lockFile, waitSec, pending) {
  let p;
  let cancel = () => {};
  const promise = new Promise((resolve) => {
    const wait = waitSec > 0 ? ['-w', String(waitSec)] : ['-n'];
    try {
      p = spawn(flockBin, [...wait, lockFile, '-c', 'echo locked; exec cat >/dev/null'], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { resolve({ error: true }); return; }
    pending.add(p);
    let got = false, exited = false, released = false, spawnErr = false;
    let lostCb = null;
    const exitP = new Promise((r) => {
      p.once('error', () => { spawnErr = true; exited = true; pending.delete(p); r(); });
      p.once('exit', () => { exited = true; pending.delete(p); r(); });
    });
    p.stdin.on('error', () => {});
    cancel = () => { if (!got) { try { p.kill('SIGKILL'); } catch { /* 已結束 */ } } };
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      if (got || exited || !d.includes('locked')) return;
      got = true;
      pending.delete(p);
      resolve({
        holder: {
          get lost() { return exited && !released; },
          onLost(fn) { lostCb = fn; if (exited && !released) fn(); },
          release: async () => {
            if (released) return;
            released = true;
            if (!exited) { p.stdin.end(); await exitP; }
          },
        },
      });
    });
    exitP.then(() => {
      if (!got) resolve(spawnErr ? { error: true } : {});
      else if (!released && lostCb) lostCb();
    });
  });
  return { promise, cancel: () => cancel() };
}

// providers：{ agy, claude }，每個帶自己的 bin；只給 provider 時當成 { agy: provider }。
// 每個帳號的 provider（沒寫就是 agy）必須有對應的供應商，否則拒絕啟動。
export async function createPool({ config, db, providers, provider, now = Date.now, dataDir, autoSweep = true, autoRefresh = false, scheduler = { setInterval, clearInterval }, flockBin }) {
  const dir = dataDir ?? config.dataDir ?? './data';
  const flock = flockBin ?? config.flockBin ?? 'flock';
  const provs = providers ?? { agy: provider };
  const provOf = (a) => a.provider ?? 'agy';
  for (const a of config.accounts) if (!provs[provOf(a)]) throw fail('provider_missing', a.name);
  for (const a of config.accounts) checkLockFile(flock, a);
  fs.mkdirSync(dir, { recursive: true });
  const defaultWaitSec = config.lockWaitSec ?? 60;
  const binOf = (p) => provs[p].bin ?? p;
  const isAgy = (a) => provOf(a) === 'agy';
  const byName = new Map(config.accounts.map((a) => [a.name, a]));
  const pending = new Set(); // 還在等鎖的 flock 子程序
  const holders = new Set(); // 所有拿著的鎖
  const running = new Map(); // 帳號 → 正在 withAccount 代跑的次數
  const leases = new Map(); // leaseId → { account, holder, at, minutes, task, keyId }
  const ended = new Map(); // 已被收回或失去鎖的 leaseId → { reason, keyId }（晚到的歸還用）
  const recovering = new Map(); // 重開後還在重新拿鎖的 leaseId → { keyId, returned }
  const restoring = new Set(); // 啟動時還在還原 MCP 的帳號，還原完之前不交出去
  const cache = new Map(); // 帳號 → { value, at }；value 為 undefined 表示讀不到
  const inflight = new Map(); // 帳號 → 進行中的額度查詢
  let closed = false;
  let timer = null;
  let refreshTimer = null;
  let refreshing = Promise.resolve();

  const ctxOf = (a) => ({
    ...a,
    provider: provOf(a),
    mcpOff: a.mcpOff ?? [],
    mcpStateFile: path.join(dir, `mcp-${a.name}.json`),
  });
  const leasedNames = () => new Set([...leases.values()].map((l) => l.account));
  const isBusy = (name) => (running.get(name) ?? 0) > 0 || leasedNames().has(name);
  const enabledOf = (a) => db.accounts.getEnabled(a.name) ?? a.enabled !== false;
  const thresholds = () => ({ ...config.thresholds, ...(db.settings.get('thresholds') || {}) });

  // 拿鎖；回傳 { promise → { holder } | { error } | {}, cancel }。holder.release 會順手從 holders 拿掉。
  const lock = (a, waitSec) => {
    if (closed) return { promise: Promise.resolve({}), cancel: () => {} };
    const r = acquireLock(flock, a.lockFile, waitSec, pending);
    return {
      cancel: r.cancel,
      promise: r.promise.then((x) => {
        if (!x.holder) return x;
        const h = x.holder;
        holders.add(h);
        const orig = h.release;
        h.release = async () => { holders.delete(h); await orig(); };
        return { holder: h };
      }),
    };
  };

  // 依最新額度設冷卻：five 或 week 為 0 時冷卻到對應的重置時間（不知道就 1 小時）。
  // agy 的 Claude and GPT 那條（u.cg）另外冷卻在「帳號名:cg」，不影響 Gemini
  const coolOne = (key, u) => {
    if (!u) return;
    const t = now();
    const ends = [];
    if (u.five === 0) ends.push(u.fiveReset && u.fiveReset > t ? u.fiveReset : t + QUOTA_FALLBACK_MS);
    if (u.week === 0) ends.push(u.weekReset && u.weekReset > t ? u.weekReset : t + QUOTA_FALLBACK_MS);
    if (ends.length) {
      const until = Math.max(...ends);
      if (until > (db.cooldowns.get(key) ?? 0)) db.cooldowns.set(key, until);
    }
  };
  const coolFromUsage = (name, u) => { coolOne(name, u); if (u?.cg) coolOne(coolKey(name, 'cg'), u.cg); };
  // 某個家族看到的額度：main 就是整份；cg 只看 u.cg（沒有＝未知，不排除）
  const famUsage = (u, fam) => (fam === 'cg' ? (u?.cg ? { ...u.cg, at: u.at } : undefined) : u);

  // 持鎖時讀一次額度並寫進快取
  const readUsageLocked = async (a) => {
    let value;
    try {
      const p = provOf(a);
      value = await provs[p].fetchUsage({ bin: binOf(p), home: a.home, timeoutMs: USAGE_TIMEOUT_MS });
    } catch { value = undefined; }
    cache.set(a.name, { value, at: now() });
    coolFromUsage(a.name, value);
    return value;
  };

  const fromCache = (name) => {
    const c = cache.get(name);
    return c && c.value ? { ...c.value, at: c.at } : undefined;
  };

  // 額度：快取 2 分鐘；帳號忙（借出、代跑中、還原中）或鎖被別人拿著時不查、回快取
  async function usage(name) {
    const a = byName.get(name);
    if (!a) return undefined;
    const c = cache.get(name);
    if (c && now() - c.at < USAGE_TTL_MS) return fromCache(name);
    if (isBusy(name) || restoring.has(name) || closed) return fromCache(name);
    if (inflight.has(name)) return inflight.get(name);
    const job = (async () => {
      const { holder } = await lock(a, 0).promise;
      if (!holder) return fromCache(name);
      try { await readUsageLocked(a); } finally { await holder.release(); }
      return fromCache(name);
    })();
    inflight.set(name, job);
    try { return await job; } finally { inflight.delete(name); }
  }

  const hasHome = (a, where) => { const h = a.callerHomes?.[where]; return typeof h === 'string' && h.length > 0; };
  // 這些帳號的額度與冷卻。query:false 只讀快取、不跑 /usage（給 keepOneForChat 看候選以外的帳號：
  // 判斷備用時不為不允許該模型的帳號跑任何指令）。
  async function snapshot(names, { query = true, fam = 'main' } = {}) {
    const us = query ? await Promise.all(names.map((n) => usage(n))) : names.map((n) => fromCache(n));
    const usageMap = {}, cooldowns = {};
    names.forEach((n, i) => { const f = famUsage(us[i], fam); if (f) usageMap[n] = f; });
    for (const n of names) { const u = db.cooldowns.get(coolKey(n, fam)); if (u != null) cooldowns[n] = u; }
    return { names, usage: usageMap, cooldowns };
  }

  // 候選＝同一個 provider、且（沒給 model 或帳號允許這個 model）。設定上一個候選都沒有回 bad_model，
  // 這一步在看啟用、冷卻、額度之前；不符合的帳號連額度都不查。fallback 照傳給 pickOrder。
  // where（只有 lease 帶）：若是任一帳號 callerHomes 裡有值的鍵，候選只留下有這個 home 的帳號；
  // 一個都沒有回 no_home（設定對不上，等多久都一樣）。不是任何帳號的鍵＝只當紀錄用的標籤，不篩（glitch 的 repair、kb-exp）。
  // only：帳號名稱清單，給了就只在這些帳號裡挑（嚴格指定，不換到別的帳號）；篩完一個都沒有回 no_account。
  async function order(keyClass, { provider: prov = 'agy', model, fallback = true, prefer = [], where, only = [], minWeek = 0 } = {}) {
    let cands = config.accounts.filter((a) => provOf(a) === prov && (model === undefined || model === null || allows(a, model)));
    if (!cands.length) return { order: [], reason: 'bad_model' };
    if (only.length) {
      cands = cands.filter((a) => only.includes(a.name));
      if (!cands.length) return { order: [], reason: 'no_account' };
    }
    if (typeof where === 'string' && where && config.accounts.some((a) => hasHome(a, where))) {
      // keepOneForChat 判斷「借出後還有沒有別的帳號能代跑」只讀快取：被 where 篩掉、但模型允許的帳號照舊查額度（跟沒篩之前一樣），
      // 不然快取空著會被當成不能代跑而一直回 keep_for_chat
      const dropped = cands.filter((a) => !hasHome(a, where) && enabledOf(a));
      cands = cands.filter((a) => hasHome(a, where));
      if (!cands.length) return { order: [], reason: 'no_home' };
      if (config.keepOneForChat && dropped.length) await Promise.all(dropped.map((a) => usage(a.name)));
    }
    const accounts = cands.map((a) => ({ name: a.name, enabled: enabledOf(a) }));
    const names = accounts.filter((a) => a.enabled).map((a) => a.name);
    const fam = familyOf(prov, model);
    const seen = await snapshot(names, { fam });
    const busy = new Set(names.filter(isBusy));
    const o = pickOrder({ accounts, usage: seen.usage, cooldowns: seen.cooldowns, busy, keyClass, thresholds: thresholds(), now: now(), tz: config.tz, fallback, prefer, minWeek, sortBy: fam === 'cg' ? 'remaining' : 'reset' });
    return o.reason ? o : { ...o, order: o.order.filter((n) => !restoring.has(n)) };
  }

  // keepOneForChat：每個啟用帳號何時能代跑文字呼叫。0＝現在就能；null＝不能且不知道何時恢復。
  // 排除規則照 pickOrder 的（exclusions，不看保留線），再加上「借出中」；只是被短呼叫鎖住不算不能用。
  function chatReadyAt({ names, usage: usageMap, cooldowns }) {
    const t = now();
    const leaseEnd = new Map();
    for (const l of leases.values()) leaseEnd.set(l.account, Math.max(leaseEnd.get(l.account) ?? 0, l.at + (l.minutes ?? 0) * 60e3));
    const out = new Map();
    for (const n of names) {
      const blocks = exclusions(n, { usage: usageMap, cooldowns, thresholds: thresholds(), priority: true, now: t });
      if (leaseEnd.has(n)) blocks.push({ kind: 'leased', until: leaseEnd.get(n) });
      // 沒有快取額度、也沒有別的排除原因＝不知道，不算能代跑（也不為了知道而去查）
      if (!blocks.length && !usageMap[n]) out.set(n, null);
      else if (!blocks.length) out.set(n, 0);
      else out.set(n, blocks.every((b) => b.until) ? Math.max(...blocks.map((b) => b.until)) : null);
    }
    return out;
  }
  // 借出 name 之後還有沒有別的帳號能代跑
  const spareFor = (ready, name) => [...ready].some(([m, at]) => m !== name && at === 0);
  // 拒絕時的重試時間：別的帳號最早恢復的時間；不知道或已過去就 60 秒後
  function keepForChat(ready) {
    const t = now();
    const ends = [...ready.values()].filter((x) => x);
    const earliest = ends.length ? Math.min(...ends) : null;
    return { ok: false, reason: 'busy', why: 'keep_for_chat', retryAt: earliest === null || earliest <= t ? t + 60e3 : earliest };
  }

  // 從候選帳號拿一把鎖：先照順序每個不等地試一次；都拿不到再同時等所有候選（自己借出的不等），
  // 最先拿到的勝出，其餘取消（晚一步也拿到的立刻放掉）。
  // 回傳 { name, holder } | { reason:'aborted'|'lock_error' } | null（拿不到）。
  async function acquireAny(names, waitSec, signal) {
    let spawnErrors = 0;
    if (signal?.aborted) return { reason: 'aborted' };
    for (const n of names) {
      if (closed) return null;
      if (signal?.aborted) return { reason: 'aborted' }; // 第一輪中途取消也要生效
      const r = await lock(byName.get(n), 0).promise;
      if (r.holder) {
        if (signal?.aborted) { await r.holder.release(); return { reason: 'aborted' }; }
        return { name: n, holder: r.holder };
      }
      if (r.error) spawnErrors++;
    }
    if (signal?.aborted) return { reason: 'aborted' };
    const leased = leasedNames();
    const waitFor = names.filter((n) => !leased.has(n));
    if (waitSec > 0 && waitFor.length && !closed) {
      const tries = waitFor.map((n) => ({ n, ...lock(byName.get(n), waitSec) }));
      let winner = null, aborted = false;
      const cancelAll = () => { for (const t of tries) t.cancel(); };
      const onAbort = () => { aborted = true; cancelAll(); };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort(); // 掛上監聽之前就取消了
      try {
        await new Promise((resolve) => {
          let left = tries.length;
          for (const t of tries) {
            t.promise.then(async (r) => {
              if (r.holder) {
                if (!winner && !aborted) { winner = { name: t.n, holder: r.holder }; cancelAll(); resolve(); } else await r.holder.release();
              } else if (r.error) spawnErrors++;
              if (--left === 0) resolve();
            });
          }
        });
      } finally { signal?.removeEventListener('abort', onAbort); }
      if (aborted) {
        if (winner) await winner.holder.release();
        return { reason: 'aborted' };
      }
      if (winner) return winner;
    }
    return spawnErrors ? { reason: 'lock_error' } : null;
  }

  // 撞額度：持鎖時重讀一次額度，冷卻到較早且晚於現在的重置時間；都不知道就 1 小時。
  // fam：撞的是哪一條額度（agy 的 Claude 模型撞額度只冷卻「帳號名:cg」）
  async function coolForQuota(a, fam = 'main') {
    const u = famUsage((await readUsageLocked(a)) ?? cache.get(a.name)?.value, fam);
    const t = now();
    const ends = [u?.fiveReset, u?.weekReset].filter((x) => x && x > t);
    const until = ends.length ? Math.min(...ends) : t + QUOTA_FALLBACK_MS;
    const key = coolKey(a.name, fam);
    if (until > (db.cooldowns.get(key) ?? 0)) db.cooldowns.set(key, until);
  }

  const passReason = (o) => ({ ok: false, reason: o.reason, ...(o.why ? { why: o.why } : {}), ...(o.retryAt !== undefined ? { retryAt: o.retryAt } : {}) });

  // signal（AbortSignal）：等鎖時取消就殺掉等鎖的 flock 回 aborted；已在跑時交給 run（ctx.signal）。
  // provider（預設 agy）與 model 決定候選帳號，見 order()。
  // prefer：帳號名稱清單，可用的帳號裡這些先試（同 lease，只調順序）
  async function withAccount({ keyClass = 'normal', task, run, waitSec = defaultWaitSec, signal, provider: prov = 'agy', model, prefer = [], only = [], minWeek = 0 }) {
    void task;
    const o = await order(keyClass, { provider: prov, model, prefer, only, minWeek });
    if (o.reason) return passReason(o);
    const attempts = [];
    const tried = new Set();
    for (;;) {
      const left = o.order.filter((n) => !tried.has(n));
      if (!left.length) break;
      const got = await acquireAny(left, waitSec, signal);
      if (!got) break;
      if (got.reason) return { ok: false, reason: got.reason, ...(attempts.length ? { attempts } : {}) };
      const { name, holder } = got;
      tried.add(name);
      const a = byName.get(name);
      running.set(name, (running.get(name) ?? 0) + 1);
      let res;
      try {
        try { res = await run({ ...ctxOf(a), signal }); } catch { res = { ok: false, reason: 'error', detail: 'exception' }; }
        if (!res || typeof res !== 'object') res = { ok: false, reason: 'error', detail: 'no_result' };
        if (holder.lost) {
          console.error(`[pool] 帳號 ${name} 代跑期間鎖被放開（持有者程序已結束）`);
          res = { ...res, lockLost: true };
        }
        if (res.reason === 'quota') await coolForQuota(a, familyOf(provOf(a), model));
      } finally {
        running.set(name, running.get(name) - 1);
        await holder.release();
      }
      if (signal?.aborted && !res.ok) return { ...res, ok: false, reason: 'aborted', account: name };
      if (res.ok || !RETRY_REASONS.has(res.reason)) return { ...res, account: name };
      attempts.push({ account: name, reason: res.reason, detail: res.detail, ...(res.privateDetail ? { privateDetail: String(res.privateDetail).slice(0, 300) } : {}) });
    }
    // 一個帳號都沒真的試到（鎖都被別人拿著）：暫時的，回 busy（API 對應 429），不是 all_failed（502）
    if (!attempts.length) return { ok: false, reason: 'busy', retryAt: busyRetryAt() };
    return { ok: false, reason: 'all_failed', attempts };
  }

  // busy 時建議的重試時間：有借出就取最早的借據到期時間（還在未來的），否則現在＋60 秒
  function busyRetryAt() {
    const t = now();
    const ends = [...leases.values()].map((l) => l.at + (l.minutes ?? 0) * 60e3).filter((x) => x > t);
    return ends.length ? Math.min(...ends) : t + 60e3;
  }

  function endLease(id, outcome, ms) {
    const l = leases.get(id);
    if (!l) return null;
    leases.delete(id);
    // ms 不是有限數字（true、陣列、字串…）一律記 null；不管寫庫成不成功，鎖一定放開
    const msNum = typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
    if (outcome === 'timeout' || outcome === 'lock_lost') ended.set(id, { reason: outcome === 'timeout' ? 'reclaimed' : 'lock_lost', keyId: l.keyId ?? null });
    let released;
    try {
      db.leases.finish(id, outcome, msNum);
    } finally {
      released = l.holder.release();
    }
    return released;
  }

  // 借帳號：拿鎖並一直握著，直到歸還、收回、鎖遺失或關閉。拿不到任何一把回 reason:'busy'。
  // provider 沒給就是 agy（現有的借用者不變）；strict:true 時 priority 全被排除也不硬借（回 unavailable）。
  // prefer：帳號名稱清單，可借的帳號裡這些先試（排序在 pickOrder 做，不會讓不能借的帳號變能借）。
  // where：是某帳號 callerHomes 的鍵時只借有這個 home 的帳號，都沒有回 no_home（見 order()）。
  async function lease({ keyClass = 'normal', task, minutes = 30, where, keyId, waitSec = defaultWaitSec, signal, provider: prov = 'agy', model, strict = false, prefer = [], only = [], minWeek = 0 } = {}) {
    const o = await order(keyClass, { provider: prov, model, fallback: !strict, prefer, where, only, minWeek });
    if (o.reason) return passReason(o);
    // agy 帳號還有 MCP 狀態檔（上次關掉的 MCP 還沒開回來）就不借：借用者拿到的會是少了 MCP 的帳號；等 chat 開頭還原完再借
    let names = o.order.filter((n) => { const a = byName.get(n); return !isAgy(a) || !fs.existsSync(ctxOf(a).mcpStateFile); });
    // keepOneForChat：只借「借出後同一個 provider 還留得下一個別的帳號能代跑」的帳號（不管 model）。
    // 候選帳號的額度 order() 剛查過，這裡只讀快取。
    let chatSeen = null;
    const sameProv = () => config.accounts.filter((a) => provOf(a) === prov && enabledOf(a)).map((a) => a.name);
    if (config.keepOneForChat && names.length) {
      chatSeen = await snapshot(sameProv(), { query: false });
      // 已借出的帳號本來就借不到，不算候選（不然會等鎖等到 busy，失去 why）
      const ready = chatReadyAt(chatSeen);
      const leased = leasedNames();
      names = names.filter((n) => !leased.has(n) && spareFor(ready, n));
      if (!names.length) return keepForChat(ready);
    }
    if (!names.length) return { ok: false, reason: 'busy', retryAt: busyRetryAt() };
    const got = await acquireAny(names, waitSec, signal);
    if (!got) return { ok: false, reason: 'busy', retryAt: busyRetryAt() };
    if (got.reason) return { ok: false, reason: got.reason };
    const { name, holder } = got;
    // 等鎖期間別人可能借走了另一個帳號：拿到鎖後再確認一次
    if (config.keepOneForChat) {
      const ready = chatReadyAt(chatSeen);
      if (!spareFor(ready, name)) { await holder.release(); return keepForChat(ready); }
    }
    const a = byName.get(name);
    const at = now();
    let leaseId;
    try {
      leaseId = db.leases.start({ at, key_id: keyId, task, account: name, where, minutes });
    } catch (e) {
      await holder.release();
      throw e;
    }
    keep(leaseId, { account: name, holder, at, minutes, task, keyId: keyId ?? null });
    return { leaseId, account: name, homes: a.callerHomes ?? {} };
  }

  // 把借據放進 leases 並監看鎖：持有者程序結束就記 lock_lost
  function keep(leaseId, l) {
    leases.set(leaseId, l);
    l.holder.onLost(() => {
      if (leases.get(leaseId)?.holder !== l.holder) return;
      console.error(`[pool] 借據 ${leaseId}（帳號 ${l.account}）的鎖被放開（持有者程序已結束）`);
      endLease(leaseId, 'lock_lost');
    });
  }

  // 歸還。keyId 有給（API 一定給）而借據記著借出的金鑰時，兩者要相同，否則回 not_owner、什麼都不動。
  function returnLease(id, { ok, ms, keyId } = {}) {
    const n = Number(id);
    const owner = leases.get(n)?.keyId ?? recovering.get(n)?.keyId ?? ended.get(n)?.keyId ?? null;
    if (keyId !== undefined && owner != null && keyId !== owner) return { ok: false, reason: 'not_owner' };
    const outcome = ok === false ? 'failed' : 'ok';
    if (endLease(n, outcome, ms) !== null) return { ok: true };
    const r = recovering.get(n);
    if (r && !r.returned) {
      // 重開後還在等鎖：先記成歸還，拿到鎖時立刻放掉
      r.returned = true;
      db.leases.finish(n, outcome, typeof ms === 'number' && Number.isFinite(ms) ? ms : null);
      return { ok: true };
    }
    if (ended.has(n)) return { ok: false, reason: ended.get(n).reason };
    return { ok: false, reason: 'not_found' };
  }

  // 收回逾時借據（超過 minutes＋5 分鐘），順便清掉鎖已遺失的借據
  async function sweep() {
    const t = now();
    const done = [];
    for (const [id, l] of [...leases]) {
      if (l.holder.lost) done.push(endLease(id, 'lock_lost'));
      else if (t - l.at > (l.minutes ?? 0) * 60e3 + LEASE_GRACE_MS) done.push(endLease(id, 'timeout'));
    }
    await Promise.all(done);
  }

  // 背景更新：啟用、閒著、快取過期的帳號重查額度（同 usage：拿不到鎖就跳過、同帳號只查一次）
  async function refreshIdle() {
    const t = now();
    await Promise.all(config.accounts.map((a) => {
      const c = cache.get(a.name);
      if (c && t - c.at < USAGE_TTL_MS) return null;
      if (!enabledOf(a) || isBusy(a.name) || restoring.has(a.name) || closed) return null;
      return usage(a.name).catch(() => {});
    }));
  }

  // 給管理頁與 /v1/accounts 的狀態（不含路徑與登入資訊）；只讀快取、不等查額度（額度由背景更新）
  function status() {
    const leased = new Map([...leases.values()].map((l) => [l.account, l]));
    return config.accounts.map((a) => {
      const c = cache.get(a.name);
      return {
        name: a.name,
        provider: provOf(a),
        enabled: enabledOf(a),
        usage: fromCache(a.name),
        usageAt: c?.at ?? null,
        coolUntil: db.cooldowns.get(a.name),
        cgCoolUntil: db.cooldowns.get(coolKey(a.name, 'cg')),
        busy: isBusy(a.name),
        restoring: restoring.has(a.name),
        leased: leased.has(a.name),
        leaseTask: leased.get(a.name)?.task ?? null,
      };
    });
  }

  function close() {
    closed = true;
    if (timer) clearInterval(timer);
    if (refreshTimer) scheduler.clearInterval(refreshTimer);
    for (const p of pending) { try { p.kill('SIGKILL'); } catch { /* 已結束 */ } }
    leases.clear(); // 借據留在資料庫裡沒歸還，下次啟動沒過期就重新拿鎖、過期標 restart（先清，避免放鎖時被當成遺失）
    for (const h of [...holders]) h.release();
    holders.clear();
  }

  // 啟動：上次沒歸還的借據，沒過期（at＋minutes＋5 分鐘還在未來）的重新拿鎖、握到到期，放回 leases 照常收回與歸還；
  // 已過期、帳號已不在設定裡、或鎖拿不到的標 restart。同一帳號有多筆時只接最新一筆。
  const t0 = now();
  const recover = new Map(); // 帳號 → 要接回的借據
  for (const l of db.leases.open()) {
    const live = byName.has(l.account) && l.at + (l.minutes ?? 0) * 60e3 + LEASE_GRACE_MS > t0;
    if (!live) { db.leases.finish(l.id, 'restart'); continue; }
    const prev = recover.get(l.account);
    if (prev) db.leases.finish(prev.id, 'restart');
    recover.set(l.account, l);
  }
  for (const l of recover.values()) recovering.set(l.id, { keyId: l.key_id ?? null, returned: false });

  // 要接回借據、或有殘留 MCP 狀態檔的帳號，在背景持鎖處理（同一套流程）：處理完之前不交出去。
  // 有要接回的借據就把鎖留給借據、不動 MCP；沒有借據才還原 MCP 並放鎖。ready 給測試與啟動流程等。
  // MCP 狀態檔只有 agy 帳號才有意義：claude 帳號不還原 MCP
  const toRestore = config.accounts.filter((a) => recover.has(a.name) || (isAgy(a) && fs.existsSync(ctxOf(a).mcpStateFile)));
  for (const a of toRestore) restoring.add(a.name);
  const ready = Promise.all(toRestore.map(async (a) => {
    const rl = recover.get(a.name);
    try {
      const { holder } = await lock(a, defaultWaitSec).promise;
      if (!holder) {
        // 拿不到鎖：MCP 留給下次 chat 開頭復原；借據標 restart（關閉中就留給下次啟動）
        if (rl && !closed) {
          const r = recovering.get(rl.id);
          recovering.delete(rl.id);
          if (r && !r.returned) db.leases.finish(rl.id, 'restart');
        }
        return;
      }
      let kept = false;
      try {
        // 有要接回的借據就不還原 MCP：借用者可能正在用這個帳號，改由歸還後下一次 chat 開頭還原（lease 會跳過有狀態檔的帳號）
        if (!rl && isAgy(a) && fs.existsSync(ctxOf(a).mcpStateFile)) {
          try { await provs.agy.restoreMcp({ bin: binOf('agy'), home: a.home, mcpStateFile: ctxOf(a).mcpStateFile }); } catch { /* 留檔給下次 */ }
        }
        if (rl) {
          const r = recovering.get(rl.id);
          recovering.delete(rl.id);
          if (r && !r.returned && !closed) {
            keep(rl.id, { account: a.name, holder, at: rl.at, minutes: rl.minutes, task: rl.task, keyId: rl.key_id ?? null });
            kept = true;
          }
        }
      } finally { if (!kept) await holder.release(); }
    } finally { restoring.delete(a.name); }
  })).then(() => {});

  if (autoSweep) {
    timer = setInterval(() => { sweep().catch(() => {}); }, SWEEP_EVERY_MS);
    timer.unref?.();
  }

  const tickRefresh = () => { refreshing = refreshIdle().catch(() => {}); return refreshing; };
  if (autoRefresh) {
    refreshTimer = scheduler.setInterval(tickRefresh, REFRESH_EVERY_MS);
    refreshTimer.unref?.();
    refreshing = ready.then(tickRefresh); // 啟動時在背景先跑一次（等還原完）
  }

  return { ready, get refreshing() { return refreshing; }, usage, withAccount, lease, returnLease, sweep, status, close };
}
