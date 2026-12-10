// 各管理頁的內容。資料由 admin.mjs 傳入，這裡只負責組 HTML；所有值都經過 esc。
// 不用 style 屬性與腳本（CSP 不放行）：條狀圖與圖表都用 SVG 屬性畫，顏色用 class。
import { esc, csrfField, fmtTime, fmtShort, fmtSpan } from './layout.mjs';

const pct = (v) => (typeof v === 'number' ? `${Math.round(v)}%` : '未知');
const clamp = (v) => Math.max(0, Math.min(100, v));
const n = (v) => Number(v ?? 0).toLocaleString('en-US');

// 帳號顯示：有 label 時 label 為主、name 為次；沒有就只顯示 name
const acctInner = (name, labels) => {
  const label = labels?.get(name);
  return `<b>${esc(label || name)}</b>${label ? `<small>${esc(name)}</small>` : ''}`;
};
// 帳號的供應商標籤（agy／claude）
const provTag = (s) => `<span class="prov">${esc(s.provider ?? 'agy')}</span>`;
export const acct = (name, labels) => (name == null || name === '' ? '<span class="muted">—</span>' : `<span class="acct">${acctInner(name, labels)}</span>`);
// 金鑰名稱；有備註時滑鼠移上去看得到
const keyLabel = (id, keys) => {
  if (id == null) return '<span class="muted">—</span>';
  const k = keys.get(id);
  if (!k) return `<span class="muted">#${esc(id)}</span>`;
  return k.note ? `<span title="${esc(k.note)}">${esc(k.name)}</span>` : esc(k.name);
};
const classChip = (c) => (c === 'priority' ? '<span class="chip chip-queue">優先</span>' : '<span class="chip chip-mute">一般</span>');
const empty = (cols, text) => `<tr><td colspan="${cols}" class="empty">${text}</td></tr>`;
const table = (head, rows) => `<div class="table-wrap"><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;

export function loginPage({ base, error }) {
  return `<div class="login"><div class="login-brand"><span class="brand-mark brand-mark-lg">⇄</span><span><span class="login-brand-name">模型閘道</span><span class="login-brand-sub">管理頁登入</span></span></div>
${error ? `<div class="error">${esc(error)}</div>` : ''}
<form method="post" action="${esc(base)}/admin/login">
<label>帳號<input name="user" autocomplete="username" required></label>
<label>密碼<input name="password" type="password" autocomplete="current-password" required></label>
<label class="remember-row"><input type="checkbox" name="remember"> 記住我 30 天</label>
<button>登入</button></form></div>`;
}

export function errorPage({ message }) {
  return `<div class="error">${esc(message)}</div>`;
}

// 剩餘額度條：剩得越少顏色越紅。門檻：五小時低於 min5h 不挑；每週低於 reserveWeek 只給優先金鑰
function meter(label, v, reset, limit, critText, now, tz) {
  let cls = 'ok', note = '正常';
  if (typeof v !== 'number') { cls = 'mute'; note = '查不到額度'; }
  else if (v < limit) { cls = 'crit'; note = critText; }
  else if (v < limit + 15) { cls = 'warn'; note = '偏低'; }
  const w = typeof v === 'number' ? clamp(v) : 0;
  const when = reset ? (reset > now ? `${fmtSpan(reset - now)}後重置（${fmtShort(reset, tz)}）` : `已過重置時間（${fmtShort(reset, tz)}）`) : '重置時間未知';
  return `<div class="quota"><span class="quota-label">${label}</span>
<svg class="meter" viewBox="0 0 100 10" preserveAspectRatio="none" role="img" aria-label="${label}剩 ${pct(v)}"><rect class="track" width="100" height="10" rx="1.7" ry="5"/>${w ? `<rect class="lvl-${cls}" width="${w}" height="10" rx="1.7" ry="5"/>` : ''}</svg>
<span class="quota-text"><span>剩 <strong>${pct(v)}</strong>・${esc(when)}</span><span class="lvl-txt-${cls}">${note}</span></span></div>`;
}

function stateChip(s, now, tz) {
  if (!s.enabled) return '<span class="chip chip-mute">已停用</span>';
  if (s.restoring) return '<span class="chip chip-queue">還原中</span>';
  if (s.coolUntil && s.coolUntil > now) return `<span class="chip chip-fail">冷卻到 ${esc(fmtShort(s.coolUntil, tz))}</span>`;
  if (s.leased) return `<span class="chip chip-lease">借出中：${esc(s.leaseTask ?? '未命名')}</span>`;
  if (s.busy) return '<span class="chip chip-run">使用中</span>';
  return '<span class="chip chip-ok">閒置</span>';
}

// 各帳號近 24 小時每小時請求數，堆疊長條（伺服器端畫 SVG，滑鼠移上去看 <title>）
function hourlyChart({ hours, series, tz }) {
  const W = 960, H = 220, ml = 40, mr = 12, mt = 20, mb = 26;
  const totals = hours.map((_, i) => series.reduce((a, s) => a + s.values[i], 0));
  const top = Math.max(1, ...totals);
  const tick = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].find((t) => top * 1.1 / t <= 5) ?? 10000;
  const ymax = (Math.floor(top * 1.1 / tick) + 1) * tick;
  const y = (v) => mt + (H - mt - mb) * (1 - v / ymax);
  const slot = (W - ml - mr) / hours.length, bw = slot * 0.62;
  let out = '';
  for (let v = 0; v <= ymax; v += tick) out += `<line x1="${ml}" x2="${W - mr}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="g"/><text x="${ml - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end" class="t">${v}</text>`;
  hours.forEach((t, i) => {
    const x0 = ml + slot * i + (slot - bw) / 2;
    let acc = 0;
    for (const s of series) {
      const c = s.values[i];
      if (!c) continue;
      const a = y(acc + c), b = y(acc);
      out += `<rect x="${x0.toFixed(1)}" y="${a.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, b - a - Math.min(2, (b - a) / 3)).toFixed(1)}" class="${s.cls}"/>`;
      acc += c;
    }
    const label = fmtShort(t, tz).slice(6, 8) + '時';
    if (totals[i]) out += `<text x="${(x0 + bw / 2).toFixed(1)}" y="${(y(totals[i]) - 5).toFixed(1)}" text-anchor="middle" class="v">${totals[i]}</text>`;
    if (i % 3 === 2 || i === hours.length - 1) out += `<text x="${(x0 + bw / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle" class="t">${i === hours.length - 1 ? '現在' : label}</text>`;
    const tip = `${fmtShort(t, tz)} 起一小時，合計 ${totals[i]} 筆\n${series.map((s) => `${s.label}：${s.values[i]}`).join('\n')}`;
    out += `<rect x="${(ml + slot * i).toFixed(1)}" y="${mt}" width="${slot.toFixed(1)}" height="${H - mt - mb}" class="hit"><title>${esc(tip)}</title></rect>`;
  });
  const legend = series.map((s) => `<span><i class="dot ${s.cls}"></i>${esc(s.label)}</span>`).join('');
  return `<div class="chart"><div class="legend">${legend}<span class="muted">柱頂數字是該小時合計，滑鼠移上去看各帳號</span></div>
<div class="plot"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="各帳號近 24 小時每小時請求數">${out}</svg></div></div>`;
}

// status：pool.status()；labels：name → label；colors：name → s0…；stats：見 admin.mjs overviewData
export function overviewPage({ status, labels, colors, leases, today, stats, thresholds, keys, tz, now }) {
  const usable = status.filter((s) => s.enabled && !s.restoring && !(s.coolUntil && s.coolUntil > now)).length;
  const rate = (ok, fail) => (ok + fail ? `${Math.round((ok / (ok + fail)) * 1000) / 10}%` : '—');
  const head = `<div class="stats">
<div><strong>${n(stats.total)}</strong><span>近 24 小時請求</span></div>
<div><strong>${rate(stats.ok, stats.fail)}</strong><span>成功率</span><small>成功 ${n(stats.ok)}・失敗 ${n(stats.fail)}</small></div>
<div><strong>${usable}／${status.length}</strong><span>目前可用帳號</span></div>
<div><strong>${leases.length}</strong><span>借出中</span></div>
<div><strong>${stats.keysOn}</strong><span>啟用中的金鑰</span></div></div>`;

  const cards = status.map((s) => {
    const u = s.usage, a = stats.byAccount.get(s.name) ?? { ok: 0, fail: 0 };
    return `<div class="account-card"><div class="account-head"><span class="acct"><i class="dot ${colors.get(s.name)}"></i>${acctInner(s.name, labels)}${provTag(s)}</span>${stateChip(s, now, tz)}</div>
${meter('五小時', u?.five, u?.fiveReset, thresholds.min5h, '低於門檻，暫不挑', now, tz)}
${meter('每週', u?.week, u?.weekReset, thresholds.reserveWeek, '只給優先金鑰', now, tz)}
<div class="account-stats"><div><strong>${n(a.ok + a.fail)}</strong><span>24 小時請求</span></div><div><strong>${n(a.ok)}</strong><span>成功</span></div><div><strong>${n(a.fail)}</strong><span>失敗</span></div><div><strong>${rate(a.ok, a.fail)}</strong><span>成功率</span></div></div>
<div class="account-foot"><span>額度更新於 ${esc(s.usageAt ? fmtTime(s.usageAt, tz) : '尚未查詢')}</span>${s.coolUntil && s.coolUntil > now ? `<span>冷卻還要 ${esc(fmtSpan(s.coolUntil - now))}</span>` : ''}</div></div>`;
  }).join('');

  const lrows = leases.map((l) => `<tr><td>${acct(l.account, labels)}</td><td>${esc(l.task)}</td><td>${keyLabel(l.key_id, keys)}</td><td>${esc(l.where ?? '—')}</td><td class="nowrap">${esc(fmtShort(l.at, tz))}</td><td class="num">${esc(l.minutes)} 分</td></tr>`).join('');
  const trows = today.map((t) => `<tr><td>${keyLabel(t.id, keys)}</td><td>${classChip(t.class)}</td><td class="num">${n(t.count)}</td></tr>`).join('');
  return `${head}
<section><div class="section-title"><h2>帳號額度</h2><span>五小時門檻 ${esc(thresholds.min5h)}%・每週保留 ${esc(thresholds.reserveWeek)}%</span></div>
<div class="account-grid">${cards || '<p class="muted">沒有設定帳號</p>'}</div></section>
<section><div class="section-title"><h2>近 24 小時請求數</h2><span>每小時一根，依帳號分色</span></div>${hourlyChart({ hours: stats.hours, series: stats.series, tz })}</section>
<section><div class="section-title"><h2>借出中</h2></div>${table(['帳號', '任務', '金鑰', '來源', '開始', '預計'], lrows || empty(6, '目前沒有借出'))}</section>
<section><div class="section-title"><h2>今天各金鑰用量</h2><span>請求數，不含用量回報</span></div>${table(['金鑰', '類別', '次數'], trows || empty(3, '今天還沒有請求'))}</section>`;
}

export function keysPage({ base, csrf, keys, tz, created }) {
  const act = `${esc(base)}/admin/keys`;
  const notice = created ? `<div class="notice"><p><strong>已建立金鑰「${esc(created.name)}」。</strong>明文只顯示這一次，離開此頁就看不到了，請現在複製：</p><code class="key-reveal">${esc(created.key)}</code></div>` : '';
  const rows = keys.map((k) => `<tr><td class="num">${k.id}</td><td><span class="acct"><b>${esc(k.name)}</b></span>${k.note ? `<div class="muted key-note">${esc(k.note)}</div>` : ''}</td><td>${classChip(k.class)}</td><td><code>${esc(k.key_prefix ?? '')}…</code></td>
<td>${k.enabled ? '<span class="chip chip-ok">啟用</span>' : '<span class="chip chip-mute">停用</span>'}${k.noContent ? ' <span class="chip chip-mute">不存內文</span>' : ''}</td><td class="nowrap">${esc(fmtShort(k.created_at, tz))}</td>
<td class="actions"><div class="acts"><details class="pop"><summary>編輯</summary><form method="post" action="${act}" class="pop-body pop-edit">${csrfField(csrf)}<input type="hidden" name="id" value="${k.id}"><input type="hidden" name="action" value="edit">
<label>名稱<input name="name" value="${esc(k.name)}" maxlength="60" required></label><label>備註<input name="note" value="${esc(k.note ?? '')}" maxlength="200" placeholder="可留空，最多 200 字"></label><button>儲存</button></form></details>
<form method="post" action="${act}">${csrfField(csrf)}<input type="hidden" name="id" value="${k.id}"><button class="ghost" name="action" value="${k.enabled ? 'disable' : 'enable'}">${k.enabled ? '停用' : '啟用'}</button></form>
<form method="post" action="${act}">${csrfField(csrf)}<input type="hidden" name="id" value="${k.id}"><button class="ghost" name="action" value="${k.noContent ? 'nocontent_off' : 'nocontent_on'}">${k.noContent ? '改為存內文' : '改為不存內文'}</button></form>
<details class="pop"><summary>刪除</summary><form method="post" action="${act}" class="pop-body">${csrfField(csrf)}<input type="hidden" name="id" value="${k.id}"><span>刪除後無法復原</span><button class="danger" name="action" value="delete">確定刪除</button></form></details></div></td></tr>`).join('');
  return `${notice}<section><div class="section-title"><h2>新增金鑰</h2><span>優先金鑰在每週額度低於保留門檻時仍可使用</span></div>
<form method="post" action="${act}" class="form-grid">${csrfField(csrf)}<input type="hidden" name="action" value="create">
<div class="form-row"><label>名稱<input name="name" maxlength="60" required placeholder="例如：排程工作"></label>
<label>類別<select name="class"><option value="normal">一般（normal）</option><option value="priority">優先（priority）</option></select></label><button>建立</button></div>
<label>備註<input name="note" maxlength="200" placeholder="用途、負責的人（可留空，最多 200 字）"></label>
<label><input type="checkbox" name="no_content" value="1"> 不存內文（請求紀錄不保留提示與回應）</label></form></section>
<section><div class="section-title"><h2>金鑰清單</h2><span>列表只顯示開頭 8 碼</span></div>${table(['編號', '名稱與備註', '類別', '開頭', '狀態', '建立', '操作'], rows || empty(7, '還沒有金鑰'))}</section>`;
}

export function accountsPage({ base, csrf, status, labels, colors, thresholds }) {
  const act = `${esc(base)}/admin/accounts`;
  const rows = status.map((s) => `<tr><td><span class="acct"><i class="dot ${colors.get(s.name)}"></i>${acctInner(s.name, labels)}${provTag(s)}</span></td><td>${s.enabled ? '<span class="chip chip-ok">啟用</span>' : '<span class="chip chip-mute">停用</span>'}</td>
<td class="actions"><form method="post" action="${act}">${csrfField(csrf)}<input type="hidden" name="action" value="toggle"><input type="hidden" name="name" value="${esc(s.name)}"><input type="hidden" name="enabled" value="${s.enabled ? 0 : 1}"><button class="${s.enabled ? 'ghost' : ''}">${s.enabled ? '停用' : '啟用'}</button></form></td></tr>`).join('');
  return `<section><div class="section-title"><h2>帳號</h2><span>停用的帳號不會被挑到</span></div>${table(['帳號', '狀態', '操作'], rows || empty(3, '沒有設定帳號'))}</section>
<section><div class="section-title"><h2>門檻</h2><span>存進資料庫，下一次挑帳號就生效</span></div>
<form method="post" action="${act}" class="form-grid">${csrfField(csrf)}<input type="hidden" name="action" value="thresholds">
<label>五小時剩餘門檻<span class="suffix"><input name="min5h" type="number" min="0" max="100" step="1" value="${esc(thresholds.min5h)}" required>%</span><span class="field-hint">五小時剩餘低於這個值的帳號不挑。</span></label>
<label>每週保留門檻<span class="suffix"><input name="reserveWeek" type="number" min="0" max="100" step="1" value="${esc(thresholds.reserveWeek)}" required>%</span><span class="field-hint">每週剩餘低於這個值的帳號只給優先金鑰。</span></label>
<div><button>儲存門檻</button></div></form></section>`;
}

const kindName = { chat: '代跑', lease: '借出', report: '回報' };

export function requestsPage({ rows, keys, labels, tz }) {
  const body = rows.map((r) => `<tr><td class="nowrap">${esc(fmtShort(r.at, tz))}</td><td>${keyLabel(r.key_id, keys)}</td><td>${esc(kindName[r.kind] ?? r.kind ?? '')}${r.lean ? ' <span class="chip chip-mute">精簡</span>' : ''}</td><td>${esc(r.task)}</td><td>${acct(r.account, labels)}</td><td class="num">${r.ms == null ? '—' : `${n(r.ms)} 毫秒`}</td>
<td>${r.ok ? '<span class="chip chip-ok">成功</span>' : `<span class="chip chip-fail">失敗</span> <span class="muted">${esc(r.reason)}</span>`}</td>
<td>${r.prompt != null || r.response != null ? `<details><summary>展開</summary><span class="detail-label">提示</span><pre>${esc(r.prompt)}</pre><span class="detail-label">回應</span><pre>${esc(r.response)}</pre></details>` : '<span class="muted">—</span>'}</td></tr>`).join('');
  return `<section><div class="section-title"><h2>最近 ${rows.length} 筆</h2><span>最多顯示 200 筆，保留期限內；點「展開」看提示與回應</span></div>
${table(['時間', '金鑰', '種類', '任務', '帳號', '耗時', '結果', '內容'], body || empty(8, '沒有紀錄'))}</section>`;
}

export function leasesPage({ rows, keys, labels, tz }) {
  const names = { ok: ['chip-ok', '正常歸還'], failed: ['chip-fail', '回報失敗'], timeout: ['chip-queue', '逾時收回'], lock_lost: ['chip-fail', '鎖遺失'] };
  const out = (l) => {
    if (!l.returned_at) return '<span class="chip chip-lease">借出中</span>';
    const [cls, text] = names[l.outcome] ?? ['chip-mute', l.outcome ?? '已歸還'];
    return `<span class="chip ${cls}">${esc(text)}</span>`;
  };
  const body = rows.map((l) => `<tr><td class="num">${l.id}</td><td class="nowrap">${esc(fmtShort(l.at, tz))}</td><td>${keyLabel(l.key_id, keys)}</td><td>${esc(l.task)}</td><td>${acct(l.account, labels)}</td><td>${esc(l.where ?? '—')}</td><td class="num">${esc(l.minutes)} 分</td><td class="nowrap">${esc(fmtShort(l.returned_at, tz))}</td><td>${out(l)}</td><td class="num">${l.ms == null ? '—' : `${n(l.ms)} 毫秒`}</td></tr>`).join('');
  return `<section><div class="section-title"><h2>最近 ${rows.length} 筆</h2><span>最多顯示 200 筆</span></div>
${table(['編號', '借出', '金鑰', '任務', '帳號', '來源', '預計', '歸還', '結果', '實際使用'], body || empty(10, '沒有紀錄'))}</section>`;
}
