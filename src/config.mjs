import fs from 'node:fs';

// 讀設定檔並補上預設值；帳號缺必要欄位就丟錯。
export function loadConfig(path = process.env.GATEWAY_CONFIG || './config.json') {
  const raw = JSON.parse(fs.readFileSync(path, 'utf8'));
  const accounts = (raw.accounts || []).map((a) => {
    for (const f of ['name', 'home', 'lockFile']) {
      if (!a[f]) throw new Error(`帳號缺少欄位 ${f}：${JSON.stringify(a.name ?? a)}`);
    }
    if (a.label !== undefined && (typeof a.label !== 'string' || a.label.trim().length > 60)) throw new Error(`帳號 label 必須是 60 字以內的字串：${JSON.stringify(a.name)}`);
    return {
      name: a.name,
      // 管理頁顯示用的名稱；API 仍以 name 識別帳號
      label: a.label?.trim() || null,
      provider: a.provider || 'agy',
      home: a.home,
      lockFile: a.lockFile,
      callerHomes: a.callerHomes || {},
      enabled: a.enabled !== false,
      // 代跑文字呼叫前要暫時關掉的 MCP 伺服器名稱（持鎖時 disable、結束 enable）
      mcpOff: Array.isArray(a.mcpOff) ? a.mcpOff : [],
    };
  });
  const publicPrefix = (raw.publicPrefix ?? '').replace(/\/+$/, '');
  if (!/^(\/[A-Za-z0-9._~-]+)*$/.test(publicPrefix)) throw new Error('publicPrefix 格式不合法');
  return {
    port: raw.port ?? 8790,
    accounts,
    thresholds: { min5h: 15, reserveWeek: 20, ...(raw.thresholds || {}) },
    retentionDays: raw.retentionDays ?? 7,
    dataDir: raw.dataDir ?? './data',
    // withAccount 等一把鎖最多幾秒，等不到就換下一個帳號
    lockWaitSec: raw.lockWaitSec ?? 60,
    // 借出帳號前先確認還留得下一個別的帳號能代跑文字呼叫（只有明確設 true 才開）
    keepOneForChat: raw.keepOneForChat === true,
    // 掛在反向代理子路徑（例如 /gateway）時填，所有連結、表單、轉址與 cookie 路徑都會帶這個前綴
    publicPrefix,
    // 這些對端位址送來的 X-Real-IP 才會被採用（反向代理）
    trustedProxies: Array.isArray(raw.trustedProxies) ? raw.trustedProxies : ['127.0.0.1', '::1'],
    admin: { user: 'admin', passwordHash: '', sessionSecret: '', ...(raw.admin || {}) },
  };
}
