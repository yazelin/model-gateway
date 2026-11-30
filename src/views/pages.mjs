// 各管理頁的內容。資料由 admin.mjs 傳入，這裡只負責組 HTML。
import { esc, csrfField, fmtTime } from './layout.mjs';

const pct = (v) => (typeof v === 'number' ? `${Math.round(v)}%` : '未知');
const bar = (v) => `<div class="bar"><i style="width:${typeof v === 'number' ? Math.max(0, Math.min(100, v)) : 0}%"></i></div>`;

export function loginPage({ base, error }) {
  return `${error ? `<p class="warn">${esc(error)}</p>` : ''}
<form method="post" action="${esc(base)}/admin/login">
<p><label>帳號 <input name="user" autocomplete="username" required></label></p>
<p><label>密碼 <input name="password" type="password" autocomplete="current-password" required></label></p>
<p><button>登入</button></p></form>`;
}

export function overviewPage({ status, leases, today, tz, now }) {
  const cards = status.map((s) => {
    const u = s.usage;
    const state = !s.enabled ? '<span class="warn">已停用</span>'
      : s.restoring ? '<span class="warn">還原中</span>'
      : s.coolUntil && s.coolUntil > now ? `<span class="warn">冷卻到 ${esc(fmtTime(s.coolUntil, tz))}</span>`
      : s.leased ? `借出中（${esc(s.leaseTask ?? '')}）` : s.busy ? '使用中' : '<span class="ok">閒置</span>';
    return `<div class="card"><strong>${esc(s.name)}</strong> ${state}
<div>五小時剩 ${pct(u?.five)}${bar(u?.five)}<span class="muted">重置 ${esc(fmtTime(u?.fiveReset, tz))}</span></div>
<div>每週剩 ${pct(u?.week)}${bar(u?.week)}<span class="muted">重置 ${esc(fmtTime(u?.weekReset, tz))}</span></div>
<div class="muted">額度更新 ${esc(fmtTime(s.usageAt, tz))}</div></div>`;
  }).join('');
  const lrows = leases.map((l) => `<tr><td>${esc(l.account)}</td><td>${esc(l.task)}</td><td>${esc(l.where)}</td><td>${esc(fmtTime(l.at, tz))}</td><td>${esc(l.minutes)} 分</td></tr>`).join('');
  const trows = today.map((t) => `<tr><td>${esc(t.name)}</td><td>${esc(t.class)}</td><td>${t.count}</td></tr>`).join('');
  return `<h2>帳號額度</h2><div class="cards">${cards || '<p class="muted">沒有設定帳號</p>'}</div>
<h2>借出中</h2><table><tr><th>帳號</th><th>任務</th><th>來源</th><th>開始</th><th>預計</th></tr>${lrows || '<tr><td colspan="5" class="muted">目前沒有</td></tr>'}</table>
<h2>今天各身分用量（請求數）</h2><table><tr><th>金鑰</th><th>類別</th><th>次數</th></tr>${trows || '<tr><td colspan="3" class="muted">今天還沒有請求</td></tr>'}</table>`;
}

export function keysPage({ base, csrf, keys, tz, created }) {
  const notice = created ? `<div class="notice"><p>已建立金鑰「${esc(created.name)}」。明文只顯示這一次，離開此頁就看不到了，請現在複製：</p><p><code>${esc(created.key)}</code></p></div>` : '';
  const rows = keys.map((k) => `<tr><td>${k.id}</td><td>${esc(k.name)}</td><td>${esc(k.class)}</td><td><code>${esc(k.key_prefix ?? '')}…</code></td><td>${k.enabled ? '啟用' : '<span class="warn">停用</span>'}</td><td>${esc(fmtTime(k.created_at, tz))}</td>
<td><form class="inline" method="post" action="${esc(base)}/admin/keys">${csrfField(csrf)}<input type="hidden" name="id" value="${k.id}"><button name="action" value="${k.enabled ? 'disable' : 'enable'}">${k.enabled ? '停用' : '啟用'}</button>
<button name="action" value="delete" onclick="return confirm('確定刪除？')">刪除</button></form></td></tr>`).join('');
  return `${notice}<h2>新增金鑰</h2>
<form method="post" action="${esc(base)}/admin/keys">${csrfField(csrf)}<input type="hidden" name="action" value="create">
<label>名稱 <input name="name" maxlength="60" required></label>
<label>類別 <select name="class"><option value="normal">normal（一般）</option><option value="priority">priority（優先）</option></select></label>
<button>建立</button></form>
<h2>金鑰清單</h2><table><tr><th>編號</th><th>名稱</th><th>類別</th><th>開頭</th><th>狀態</th><th>建立時間</th><th>操作</th></tr>${rows || '<tr><td colspan="7" class="muted">還沒有金鑰</td></tr>'}</table>`;
}

export function accountsPage({ base, csrf, status, thresholds }) {
  const rows = status.map((s) => `<tr><td>${esc(s.name)}</td><td>${s.enabled ? '啟用' : '<span class="warn">停用</span>'}</td>
<td><form class="inline" method="post" action="${esc(base)}/admin/accounts">${csrfField(csrf)}<input type="hidden" name="action" value="toggle"><input type="hidden" name="name" value="${esc(s.name)}"><input type="hidden" name="enabled" value="${s.enabled ? 0 : 1}"><button>${s.enabled ? '停用' : '啟用'}</button></form></td></tr>`).join('');
  return `<h2>帳號</h2><table><tr><th>名稱</th><th>狀態</th><th>操作</th></tr>${rows}</table>
<h2>門檻</h2><form method="post" action="${esc(base)}/admin/accounts">${csrfField(csrf)}<input type="hidden" name="action" value="thresholds">
<p><label>五小時剩餘低於 <input name="min5h" type="number" min="0" max="100" step="1" value="${esc(thresholds.min5h)}" required> % 就不挑</label></p>
<p><label>每週剩餘低於 <input name="reserveWeek" type="number" min="0" max="100" step="1" value="${esc(thresholds.reserveWeek)}" required> % 只給優先類別</label></p>
<p><button>儲存</button></p></form>`;
}

export function requestsPage({ rows, keyNames, tz }) {
  const body = rows.map((r) => `<tr><td>${esc(fmtTime(r.at, tz))}</td><td>${esc(keyNames.get(r.key_id) ?? r.key_id ?? '')}</td><td>${esc(r.kind)}</td><td>${esc(r.task)}</td><td>${esc(r.account)}</td><td>${esc(r.ms)}</td><td>${r.ok ? '<span class="ok">成功</span>' : `<span class="warn">失敗 ${esc(r.reason)}</span>`}</td>
<td>${r.prompt != null || r.response != null ? `<details><summary>展開</summary><strong>提示</strong><pre>${esc(r.prompt)}</pre><strong>回應</strong><pre>${esc(r.response)}</pre></details>` : ''}</td></tr>`).join('');
  return `<p class="muted">最近 ${rows.length} 筆（最多 200 筆，保留期限內）。點「展開」看提示與回應。</p>
<table><tr><th>時間</th><th>金鑰</th><th>種類</th><th>任務</th><th>帳號</th><th>毫秒</th><th>結果</th><th>內容</th></tr>${body || '<tr><td colspan="8" class="muted">沒有紀錄</td></tr>'}</table>`;
}

export function leasesPage({ rows, keyNames, tz }) {
  const body = rows.map((l) => `<tr><td>${l.id}</td><td>${esc(fmtTime(l.at, tz))}</td><td>${esc(keyNames.get(l.key_id) ?? l.key_id ?? '')}</td><td>${esc(l.task)}</td><td>${esc(l.account)}</td><td>${esc(l.where)}</td><td>${esc(l.minutes)}</td><td>${esc(fmtTime(l.returned_at, tz))}</td><td>${esc(l.outcome ?? (l.returned_at ? '' : '借出中'))}</td><td>${esc(l.ms)}</td></tr>`).join('');
  return `<table><tr><th>編號</th><th>借出</th><th>金鑰</th><th>任務</th><th>帳號</th><th>來源</th><th>預計分鐘</th><th>歸還</th><th>結果</th><th>毫秒</th></tr>${body || '<tr><td colspan="10" class="muted">沒有紀錄</td></tr>'}</table>`;
}
