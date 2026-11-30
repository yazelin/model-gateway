// 伺服器端組 HTML 的共用部分：跳脫、版型、導覽。所有值一律經過 esc。
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const CSS = `
body{font:15px/1.6 system-ui,"Noto Sans TC",sans-serif;margin:0;background:#f5f5f2;color:#222}
header{background:#2b3a42;color:#fff;padding:.6rem 1rem;display:flex;gap:1rem;align-items:center;flex-wrap:wrap}
header a{color:#cfe3ea;text-decoration:none}header a.on{color:#fff;font-weight:bold}
header form{margin:0 0 0 auto}
main{max-width:1000px;margin:1rem auto;padding:0 1rem}
h1{font-size:1.3rem}h2{font-size:1.1rem;margin-top:1.5rem}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:.8rem}
.card{background:#fff;border:1px solid #d8d8d0;border-radius:6px;padding:.7rem 1rem}
table{border-collapse:collapse;width:100%;background:#fff}
th,td{border:1px solid #d8d8d0;padding:.35rem .6rem;text-align:left;vertical-align:top}
th{background:#ebebe5}
.bar{height:8px;background:#e0e0d8;border-radius:4px;overflow:hidden}.bar i{display:block;height:100%;background:#4a8f6a}
.warn{color:#a33}.muted{color:#777}.ok{color:#2a7a4a}
.notice{background:#fff7d6;border:1px solid #e0c85a;padding:.7rem 1rem;border-radius:6px}
code,pre{background:#eee;padding:.1rem .3rem;border-radius:3px;word-break:break-all}
pre{white-space:pre-wrap;padding:.5rem;max-height:30rem;overflow:auto}
input,select,button{font:inherit;padding:.25rem .5rem}
details summary{cursor:pointer}
form.inline{display:inline;margin:0}
`;

const NAV = [['', '總覽'], ['/keys', '金鑰'], ['/accounts', '帳號與門檻'], ['/requests', '請求紀錄'], ['/leases', '借出紀錄']];

// base：publicPrefix（可為空字串）；page：目前頁的路徑片段；csrf：登出表單用
export function layout({ base, title, page, csrf, body }) {
  const nav = csrf === undefined ? '' : `<header><strong>模型閘道</strong>${NAV.map(([p, t]) =>
    `<a href="${esc(base)}/admin${p}"${p === page ? ' class="on"' : ''}>${t}</a>`).join('')}
<form method="post" action="${esc(base)}/admin/logout"><input type="hidden" name="csrf" value="${esc(csrf)}"><button>登出</button></form></header>`;
  return `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head>
<body>${nav}<main><h1>${esc(title)}</h1>${body}</main></body></html>`;
}

export const csrfField = (csrf) => `<input type="hidden" name="csrf" value="${esc(csrf)}">`;

export const fmtTime = (ms, tz = 'Asia/Taipei') => (ms ? new Date(ms).toLocaleString('zh-TW', { hour12: false, timeZone: tz }) : '—');
