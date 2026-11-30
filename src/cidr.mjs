// 受信任代理比對：支援精確 IP 與 CIDR（IPv4、IPv6），不依賴套件。

// 把 IPv4 或 IPv6 字串轉成 BigInt 與位元數；格式不合回 null
export function parseIp(s) {
  s = String(s ?? '').trim();
  const m4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  if (m4) s = m4[1];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    const p = s.split('.').map(Number);
    if (p.some((n) => n > 255)) return null;
    return { v: p.reduce((a, n) => (a << 8n) | BigInt(n), 0n), bits: 32 };
  }
  if (!s.includes(':') || !/^[0-9a-f:.]+$/i.test(s)) return null;
  let tail = [];
  let parts = s;
  const dot = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dot) {
    const v4 = parseIp(dot[1]);
    if (!v4) return null;
    tail = [Number(v4.v >> 16n).toString(16), Number(v4.v & 0xffffn).toString(16)];
    parts = s.slice(0, -dot[1].length) + 'x:x';
  }
  const halves = parts.split('::');
  if (halves.length > 2) return null;
  const toGroups = (h) => (h === '' ? [] : h.split(':'));
  let g = [];
  if (halves.length === 2) {
    const a = toGroups(halves[0]), b = toGroups(halves[1]);
    const fill = 8 - a.length - b.length;
    if (fill < 1) return null;
    g = [...a, ...Array(fill).fill('0'), ...b];
  } else g = toGroups(parts);
  if (g.length !== 8) return null;
  if (tail.length) { g[6] = tail[0]; g[7] = tail[1]; }
  let v = 0n;
  for (const x of g) {
    if (!/^[0-9a-f]{1,4}$/i.test(x)) return null;
    v = (v << 16n) | BigInt(parseInt(x, 16));
  }
  return { v, bits: 128 };
}

// 回傳 (ip 字串) => boolean
export function makeTrustMatcher(list) {
  const rules = [];
  for (const raw of list ?? []) {
    const [addr, len] = String(raw).trim().split('/');
    const ip = parseIp(addr);
    if (!ip) throw new Error(`trustedProxies 格式不合法：${raw}`);
    let n = ip.bits;
    if (len !== undefined) {
      if (!/^\d+$/.test(len) || Number(len) > ip.bits) throw new Error(`trustedProxies 遮罩不合法：${raw}`);
      n = Number(len);
    }
    rules.push({ bits: ip.bits, shift: BigInt(ip.bits - n), net: ip.v >> BigInt(ip.bits - n) });
  }
  return (s) => {
    const ip = parseIp(s);
    return !!ip && rules.some((r) => r.bits === ip.bits && (ip.v >> r.shift) === r.net);
  };
}
