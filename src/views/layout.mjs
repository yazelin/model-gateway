// 伺服器端組 HTML 的共用部分：跳脫、版型、側欄導覽、樣式與 CSP。所有值一律經過 esc。
// 版面與兩個姊妹服務的管理頁同一套：固定寬度左側欄、半透明卡片、18px 圓角、柔和陰影；
// 本服務的主色是青綠色，圖示是「⇄」。
import crypto from 'node:crypto';

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// 各帳號在圖表與圖例裡的顏色（與姊妹服務同一組），用 class s0～s4 套用，不用 style 屬性
export const SERIES_COLORS = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4'];

export const CSS = `
:root{color-scheme:light;--ink:#22333b;--ink-soft:#44585f;--muted:#7a8b90;--bg-1:#f8fbf8;--bg-2:#e1f5f0;--bg-3:#fdf3e1;
--accent-1:#14b8a6;--accent-2:#5eead4;--accent-ink:#0f766e;--tint:#e6f7f3;--tint-2:#f2fbf9;--card:#ffffffcc;--card-edge:#d9ebe6;--line:#e7f1ee;
--danger:#e11d48;--shadow:0 6px 30px -8px rgba(20,90,80,.18);--shadow-sm:0 2px 8px -2px rgba(20,90,80,.10);--radius:18px;--sidebar-w:232px}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{font:15px/1.6 "Noto Sans TC",Inter,ui-sans-serif,system-ui,"PingFang TC","Helvetica Neue",sans-serif;color:var(--ink);
background:radial-gradient(ellipse 1200px 600px at 10% -10%,var(--bg-2) 0%,transparent 60%),radial-gradient(ellipse 1100px 500px at 95% 5%,var(--bg-3) 0%,transparent 55%),var(--bg-1);
min-height:100vh;-webkit-font-smoothing:antialiased}
h1{font-size:26px;font-weight:700;letter-spacing:-.02em;margin:0}
h2{font-size:18px;font-weight:700;letter-spacing:-.01em;margin:0 0 16px}
h3{font-size:14px;font-weight:600;color:var(--ink-soft);margin:4px 0 10px}
p{margin:0 0 12px;color:var(--ink-soft)}
.muted{color:var(--muted)}
a{color:var(--accent-ink);text-decoration:none}a:hover{text-decoration:underline}
.topbar{position:sticky;top:0;z-index:5;display:flex;justify-content:space-between;align-items:center;gap:12px;padding:14px 24px;background:#ffffffd8;backdrop-filter:blur(10px);border-bottom:1px solid var(--card-edge)}
.brand{display:flex;align-items:center;gap:10px;min-width:0}
.brand-mark{width:30px;height:30px;border-radius:9px;background:var(--accent-1);color:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:17px;flex:none}
.brand-name{font-weight:700;font-size:16px;letter-spacing:-.01em;white-space:nowrap}
.topbar-actions{display:flex;align-items:center;gap:12px}
.topbar-actions form{margin:0}
.user-chip{padding:6px 12px;border-radius:999px;background:var(--tint);color:var(--ink-soft);font-size:13px;font-weight:500;white-space:nowrap}
.layout{display:grid;grid-template-columns:var(--sidebar-w) minmax(0,1fr);min-height:calc(100vh - 60px)}
.sidebar{border-right:1px solid var(--card-edge);background:#ffffff9c;backdrop-filter:blur(10px);padding:20px 14px}
.nav{display:flex;flex-direction:column;gap:4px}
.nav-item{display:flex;align-items:center;gap:12px;padding:10px 14px;border-radius:12px;color:var(--ink-soft);font-size:14px;font-weight:500;text-decoration:none;border-left:3px solid transparent;transition:background .12s ease,color .12s ease;white-space:nowrap}
.nav-item:hover{background:var(--tint-2);color:var(--ink);text-decoration:none}
.nav-item.active{background:var(--tint);color:var(--ink);border-left-color:var(--accent-1);font-weight:600}
.nav-ico{width:22px;height:22px;border-radius:7px;background:var(--tint);color:var(--accent-ink);display:inline-flex;align-items:center;justify-content:center;font-size:13px;flex:none}
.nav-item.active .nav-ico{background:var(--accent-1);color:#fff}
.content{padding:32px 36px 64px;max-width:1400px;min-width:0}
.page-head{margin-bottom:24px}
.page-head h1{margin:0 0 6px}
.page-sub{margin:0;color:var(--muted);font-size:14.5px}
section{background:var(--card);backdrop-filter:blur(8px);border:1px solid var(--card-edge);border-radius:var(--radius);box-shadow:var(--shadow);padding:24px 26px;margin:0 0 22px}
.section-title{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:16px}
.section-title h2{margin:0}
.section-title span{color:var(--muted);font-size:13px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:14px;margin:0 0 22px}
.stats>div{background:#fff;border:1px solid var(--card-edge);border-radius:14px;padding:18px 20px;box-shadow:var(--shadow-sm)}
.stats strong{display:block;font-size:30px;font-weight:700;line-height:1.1;font-variant-numeric:tabular-nums}
.stats span{color:var(--muted);font-size:13px}
.stats small{display:block;color:var(--muted);font-size:12px}
.account-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px}
.account-card{background:#fff;border:1px solid var(--card-edge);border-radius:14px;padding:16px 18px;box-shadow:var(--shadow-sm);display:flex;flex-direction:column;gap:12px;min-width:0}
.account-head{display:flex;justify-content:space-between;align-items:flex-start;gap:8px}
.acct{display:inline-flex;align-items:baseline;gap:6px;min-width:0;flex-wrap:wrap}
.acct b{font-weight:600;color:var(--ink)}
.acct .prov{color:var(--muted);font-size:11px;border:1px solid var(--line,#e2e8f0);border-radius:999px;padding:0 7px;margin-left:2px}
.acct small{color:var(--muted);font-size:12px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.account-head .acct b{font-size:15.5px}
.dot{display:inline-block;width:10px;height:10px;border-radius:3px;flex:none;align-self:center}
.s0{background:#2a78d6;fill:#2a78d6}.s1{background:#eb6834;fill:#eb6834}.s2{background:#1baf7a;fill:#1baf7a}.s3{background:#eda100;fill:#eda100}.s4{background:#e87ba4;fill:#e87ba4}.sx{background:#a3b1b5;fill:#a3b1b5}
.quota{display:grid;grid-template-columns:52px 1fr;gap:4px 10px;align-items:center}
.quota-label{font-size:13px;color:var(--muted)}
.meter{display:block;width:100%;height:10px}
.meter .track{fill:#e8eeec}
.lvl-ok{fill:#0ca30c}.lvl-warn{fill:#fab219}.lvl-crit{fill:#d03b3b}
.quota-text{grid-column:2;font-size:12.5px;color:var(--ink-soft);display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap}
.quota-text strong{color:var(--ink);font-variant-numeric:tabular-nums}
.lvl-txt-ok{color:#067a06}.lvl-txt-warn{color:#9a6a00}.lvl-txt-crit{color:#b02a2a}
.account-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
.account-stats>div{background:var(--tint-2);border:1px solid var(--line);border-radius:10px;padding:8px 6px;text-align:center}
.account-stats strong{display:block;font-size:19px;font-weight:700;font-variant-numeric:tabular-nums}
.account-stats span{color:var(--muted);font-size:11.5px}
.account-foot{font-size:12px;color:var(--muted);padding-top:8px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:2px}
.chart{background:#fff;border:1px solid var(--card-edge);border-radius:14px;padding:12px 14px 6px}
.legend{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:13px;margin-bottom:6px;align-items:center}
.legend span{display:inline-flex;align-items:center;gap:6px}
.chart .plot{overflow-x:auto;-webkit-overflow-scrolling:touch}
.chart svg{width:100%;min-width:620px;height:auto;display:block}
.chart .g{stroke:#e5eeeb;stroke-width:1}
.chart .t{fill:var(--muted);font-size:11px}
.chart .v{fill:var(--ink);font-size:11.5px;font-weight:600}
.chart .hit{fill:transparent}.chart .hit:hover{fill:rgba(0,0,0,.04)}
.chip{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}
.chip-ok{background:#d1fae5;color:#047857}.chip-run{background:#dbeafe;color:#1d4ed8}.chip-lease{background:#ccfbf1;color:#0f766e}
.chip-queue{background:#fef3c7;color:#b45309}.chip-fail{background:#fee2e2;color:#b91c1c}.chip-mute{background:#f1f5f9;color:#64748b}
.table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th,td{padding:11px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
th{color:var(--muted);font-weight:600;font-size:12px;letter-spacing:.04em;white-space:nowrap}
tr:last-child td{border-bottom:0}
tbody tr:hover{background:var(--tint-2)}
td.empty{text-align:center;color:var(--muted);padding:32px 12px}
td.num{font-variant-numeric:tabular-nums;white-space:nowrap}
td.nowrap,td.actions{white-space:nowrap}
.acts{display:flex;gap:6px;flex-wrap:nowrap;align-items:flex-start}
td form{margin:0}
input,select{width:100%;padding:10px 14px;border:1px solid var(--card-edge);border-radius:10px;font:inherit;color:var(--ink);background:#fff;transition:border-color .12s ease,box-shadow .12s ease}
input:focus,select:focus{outline:none;border-color:var(--accent-1);box-shadow:0 0 0 3px #14b8a633}
label{display:grid;gap:6px;margin:0;font-size:13px;color:var(--ink-soft);font-weight:500}
.form-row{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr) auto;gap:12px;align-items:end;max-width:760px}
.form-grid{display:grid;gap:16px;max-width:560px}
.field-hint{font-size:12.5px;color:var(--muted);font-weight:400}
.suffix{display:flex;align-items:center;gap:8px}.suffix input{width:110px}
button,.btn{padding:10px 22px;border:0;border-radius:999px;background:var(--accent-1);color:#fff;font:inherit;font-size:14px;font-weight:600;cursor:pointer;white-space:nowrap;box-shadow:var(--shadow-sm);transition:transform .12s ease,filter .12s ease}
button:hover{transform:translateY(-1px)}
button:focus-visible,summary:focus-visible{outline:2px solid var(--accent-2);outline-offset:2px}
button.danger{background:var(--danger)}
button.ghost{background:#fff;color:var(--ink-soft);border:1px solid var(--card-edge);box-shadow:none}
button.ghost:hover{background:var(--tint-2)}
td button{padding:5px 14px;font-size:12.5px;box-shadow:none}
code,pre{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
code{background:var(--tint);color:var(--ink);padding:2px 7px;border-radius:6px;font-size:12.5px}
pre{white-space:pre-wrap;word-break:break-word;max-width:560px;max-height:28rem;overflow:auto;background:#f6faf9;border:1px solid var(--card-edge);padding:10px 12px;border-radius:10px;font-size:12.5px;margin:4px 0 10px;line-height:1.55}
details{margin:0}
details summary{cursor:pointer;color:var(--ink-soft);font-weight:500;font-size:13px;list-style:none;white-space:nowrap}
details summary::-webkit-details-marker{display:none}
details summary::before{content:"▸ ";color:var(--muted)}
details[open] summary::before{content:"▾ "}
details.pop summary{display:inline-block;padding:5px 14px;border-radius:999px;border:1px solid var(--card-edge);background:#fff;font-size:12.5px;font-weight:600}
details.pop summary::before{content:none}
details.pop[open] summary{background:var(--tint)}
details.pop .pop-body{margin-top:8px;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
details.pop .pop-body input{width:220px;padding:6px 10px;font-size:13px}
details.pop .pop-edit{flex-direction:column;align-items:stretch}
details.pop .pop-edit button{align-self:flex-start}
details.pop .pop-body span{font-size:12.5px;color:var(--ink-soft)}
.key-note{max-width:420px;overflow-wrap:anywhere}
.detail-label{font-size:12px;color:var(--muted);font-weight:600}
.notice{margin:0 0 22px;padding:16px 20px;border:1px solid #fcd34d;background:#fffbeb;border-radius:14px;box-shadow:var(--shadow-sm)}
.notice p{color:var(--ink)}
.key-reveal{display:block;padding:10px 14px;background:#fff;border:1px dashed #fcd34d;border-radius:10px;color:#92400e;font-size:13px;word-break:break-all;user-select:all;max-width:720px}
.error{margin:0 0 18px;padding:14px 18px;background:#fef2f2;border:1px solid #fecaca;border-radius:14px;color:#b91c1c;font-size:14px;font-weight:500}
.login{max-width:420px;margin:100px auto;padding:36px 32px;background:var(--card);backdrop-filter:blur(8px);border:1px solid var(--card-edge);border-radius:var(--radius);box-shadow:var(--shadow)}
.login-brand{display:flex;align-items:center;gap:14px;margin-bottom:26px}
.brand-mark-lg{width:44px;height:44px;border-radius:12px;font-size:24px}
.login-brand-name{font-size:17px;font-weight:700;display:block}
.login-brand-sub{font-size:13px;color:var(--muted);display:block}
.login form{display:grid;gap:14px}
.login button{width:100%;margin-top:6px}
.login label.remember-row{display:flex;flex-direction:row;align-items:center;gap:8px;font-size:13.5px;color:var(--ink-soft);font-weight:500;cursor:pointer}
.login label.remember-row input{width:auto;accent-color:var(--accent-1)}
@media (max-width:900px){.content{padding:28px 24px 56px}}
@media (max-width:760px){
.topbar{padding:12px 16px}
.user-chip{display:none}
.layout{grid-template-columns:minmax(0,1fr)}
.sidebar{min-width:0;border-right:0;border-bottom:1px solid var(--card-edge);padding:10px 12px;position:sticky;top:57px;z-index:4}
.nav{flex-direction:row;overflow-x:auto;gap:6px}
.nav-item{border-left:0;border-bottom:3px solid transparent;padding:8px 12px;gap:8px}
.nav-item.active{border-left:0;border-bottom-color:var(--accent-1)}
.content{padding:22px 16px 48px}
section{padding:18px 16px}
.stats{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.stats>div{padding:14px 16px}.stats strong{font-size:24px}
.account-grid{grid-template-columns:1fr}
.form-row{grid-template-columns:1fr}
.login{margin:40px 16px;padding:28px 22px}
th,td{white-space:nowrap;padding:10px 10px}
td .key-note{white-space:normal;min-width:160px;max-width:240px}
}
`;

// CSP 只放行這一份內嵌樣式（以雜湊比對），不放行任何腳本；圖示是 data: SVG
const STYLE_HASH = crypto.createHash('sha256').update(CSS).digest('base64');
export const CSP = `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;

const ICON = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%2314b8a6'/%3E%3Ctext x='50%25' y='58%25' text-anchor='middle' font-size='34' fill='white' font-family='ui-sans-serif,system-ui'%3E%E2%87%84%3C/text%3E%3C/svg%3E`;

export const NAV = [['', '總覽', '⌂'], ['/keys', '金鑰', '⌘'], ['/accounts', '帳號與門檻', '⚙'], ['/requests', '請求紀錄', '☰'], ['/leases', '借出紀錄', '⇆']];

const head = (title) => `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}・模型閘道</title><link rel="icon" href="${ICON}"><style>${CSS}</style></head>`;

// base：publicPrefix（可為空字串）；page：目前頁的路徑片段（null 表示不標任何一頁）；
// csrf：有值表示已登入，顯示側欄與登出；sub：標題下的說明
export function layout({ base, title, page, csrf, sub, body }) {
  if (csrf === undefined) return `${head(title)}<body>${body}</body></html>`;
  const nav = NAV.map(([p, t, ico]) => `<a class="nav-item${p === page ? ' active' : ''}" href="${esc(base)}/admin${p}"><span class="nav-ico">${ico}</span><span>${t}</span></a>`).join('');
  return `${head(title)}<body>
<header class="topbar"><div class="brand"><span class="brand-mark">⇄</span><span class="brand-name">模型閘道</span></div>
<div class="topbar-actions"><span class="user-chip">管理員</span><form method="post" action="${esc(base)}/admin/logout"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="ghost">登出</button></form></div></header>
<div class="layout"><aside class="sidebar"><nav class="nav">${nav}</nav></aside>
<main class="content"><div class="page-head"><h1>${esc(title)}</h1>${sub ? `<p class="page-sub">${esc(sub)}</p>` : ''}</div>${body}</main></div></body></html>`;
}

export const csrfField = (csrf) => `<input type="hidden" name="csrf" value="${esc(csrf)}">`;

export const fmtTime = (ms, tz = 'Asia/Taipei') => (ms ? new Date(ms).toLocaleString('zh-TW', { hour12: false, timeZone: tz }) : '—');
// 短格式：11/30 14:05
export const fmtShort = (ms, tz = 'Asia/Taipei') => {
  if (!ms) return '—';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.month}/${p.day} ${p.hour}:${p.minute}`;
};
// 距離：3 小時 12 分、2 天 5 小時、不到 1 分
export const fmtSpan = (ms) => {
  const m = Math.round(ms / 60000);
  if (m < 1) return '不到 1 分';
  if (m < 60) return `${m} 分`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小時 ${m % 60} 分`;
  return `${Math.floor(h / 24)} 天 ${h % 24} 小時`;
};
