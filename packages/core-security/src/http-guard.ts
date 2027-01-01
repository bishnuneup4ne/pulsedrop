import type { IncomingMessage, ServerResponse } from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';

// DNS-rebinding / LAN-scope / CSRF guard for the embedded server.
export interface HttpGuardConfig {
  allowedHosts: Set<string>; // exact Host values, lower-case, incl. port
  allowNonLan: boolean;
  strictHttps: boolean;
}

function isLanIpv4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number) as [number, number];
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

/** Expand an IPv6 literal to 8 hextets, or undefined if malformed. */
function ipv6Hextets(ip: string): number[] | undefined {
  const zone = ip.indexOf('%');
  const bare = zone === -1 ? ip : ip.slice(0, zone);
  if (!net.isIPv6(bare)) return undefined;
  const norm = bare.toLowerCase();
  // Embedded IPv4 tail (::ffff:192.168.1.1) -> two hextets.
  let body = norm;
  const lastColon = norm.lastIndexOf(':');
  const tail = norm.slice(lastColon + 1);
  if (net.isIPv4(tail)) {
    const [a, b, c, d] = tail.split('.').map(Number) as [number, number, number, number];
    body = `${norm.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [left, right] = body.split('::');
  const leftParts = left ? left.split(':') : [];
  const rightParts = right ? right.split(':') : [];
  if (right === undefined && leftParts.length !== 8) return undefined;
  const missing = 8 - leftParts.length - rightParts.length;
  if (missing < 0) return undefined;
  const parts = [...leftParts, ...Array(missing).fill('0'), ...rightParts];
  if (parts.length !== 8) return undefined;
  const hextets = parts.map((p) => parseInt(p, 16));
  return hextets.every((h) => Number.isInteger(h) && h >= 0 && h <= 0xffff)
    ? hextets : undefined;
}

export function isLanIp(ipRaw: string): boolean {
  if (net.isIPv4(ipRaw)) return isLanIpv4(ipRaw);
  const h = ipv6Hextets(ipRaw);
  if (!h) return false;
  // Loopback in any spelling (::1, 0:0:0:0:0:0:0:1, ...).
  if (h.every((v, i) => v === (i === 7 ? 1 : 0))) return true;
  // IPv4-mapped ::ffff:a.b.c.d (incl. hex form ::ffff:c0a8:0101).
  if (h.slice(0, 5).every((v) => v === 0) && h[5] === 0xffff) {
    return isLanIpv4(`${(h[6] as number) >> 8}.${(h[6] as number) & 0xff}.${(h[7] as number) >> 8}.${(h[7] as number) & 0xff}`);
  }
  const first = h[0] as number;
  // Link-local fe80::/10 and unique-local fc00::/7, checked numerically
  // (a startsWith('fc') string check over-matches).
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xfe00) === 0xfc00) return true;
  return false;
}

export function applySecurityHeaders(res: ServerResponse, nonce: string, strictHttps: boolean): void {
  // The nonce is interpolated into CSP; reject anything that could break
  // out of the quoted directive.
  if (!/^[A-Za-z0-9+/=_-]{8,128}$/.test(nonce)) throw new RangeError('invalid CSP nonce');
  res.setHeader('Content-Security-Policy',
    `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; ` +
    `img-src 'self' data: blob:; connect-src 'self' ws: wss:; object-src 'none'; ` +
    `frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (strictHttps) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

export type GuardResult = { ok: true } | { ok: false; code: number; reason: string };

export function checkRequestGuard(
  req: IncomingMessage, cfg: HttpGuardConfig, csrfToken: string,
  options: { csrfExempt?: boolean } = {},
): GuardResult {
  const peerIp = req.socket.remoteAddress ?? '';
  if (!cfg.allowNonLan && !isLanIp(peerIp)) return { ok: false, code: 403, reason: 'NON_LAN_PEER_BLOCKED' };
  const host = (req.headers.host ?? '').toLowerCase();
  if (!cfg.allowedHosts.has(host)) return { ok: false, code: 421, reason: 'HOST_NOT_ALLOWED' };
  // WebSocket upgrades are GETs but are stateful and cross-site hijackable;
  // they get the same Origin/CSRF treatment as mutations.
  const isUpgrade = String(req.headers.upgrade ?? '').toLowerCase() === 'websocket';
  if (isUpgrade || (req.method && !['GET', 'HEAD', 'OPTIONS'].includes(req.method))) {
    if (!options.csrfExempt && csrfToken.length < 16) return { ok: false, code: 500, reason: 'CSRF_TOKEN_NOT_CONFIGURED' };
    const sfs = req.headers['sec-fetch-site'];
    if (sfs && sfs !== 'same-origin' && sfs !== 'none') {
      return { ok: false, code: 403, reason: 'CROSS_SITE_BLOCKED' };
    }
    const origin = req.headers.origin;
    if (origin) {
      let originHost = '';
      try { originHost = new URL(origin).host.toLowerCase(); } catch { /* fall through */ }
      if (originHost !== host) return { ok: false, code: 403, reason: 'ORIGIN_MISMATCH' };
    }
    if (options.csrfExempt) return { ok: true }; // Origin/Sec-Fetch checks above still apply
    const a = Buffer.from(String(req.headers['x-bylane-csrf'] ?? ''), 'utf8');
    const b = Buffer.from(csrfToken, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, code: 403, reason: 'CSRF_INVALID' };
    }
  }
  return { ok: true };
}
