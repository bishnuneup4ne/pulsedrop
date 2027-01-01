import type { IncomingMessage, ServerResponse } from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';

// DNS-rebinding / LAN-scope / CSRF guard for the embedded server.
export interface HttpGuardConfig {
  allowedHosts: Set<string>; // exact Host values, lower-case, incl. port
  allowNonLan: boolean;
  strictHttps: boolean;
}

export function isLanIp(ipRaw: string): boolean {
  const ip = ipRaw.startsWith('::ffff:') ? ipRaw.slice(7) : ipRaw;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const norm = ip.toLowerCase();
    if (norm === '::1') return true;
    // Link-local fe80::/10 and unique-local fc00::/7, checked on the first
    // hextet numerically (a startsWith('fc') string check over-matches).
    const first = parseInt(norm.split(':')[0] || '0', 16);
    if ((first & 0xffc0) === 0xfe80) return true;
    if ((first & 0xfe00) === 0xfc00) return true;
    return false;
  }
  return false;
}

export function applySecurityHeaders(res: ServerResponse, nonce: string, strictHttps: boolean): void {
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

export function checkRequestGuard(req: IncomingMessage, cfg: HttpGuardConfig, csrfToken: string): GuardResult {
  const peerIp = req.socket.remoteAddress ?? '';
  if (!cfg.allowNonLan && !isLanIp(peerIp)) return { ok: false, code: 403, reason: 'NON_LAN_PEER_BLOCKED' };
  const host = (req.headers.host ?? '').toLowerCase();
  if (!cfg.allowedHosts.has(host)) return { ok: false, code: 421, reason: 'HOST_NOT_ALLOWED' };
  if (req.method && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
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
    const a = Buffer.from(String(req.headers['x-bylane-csrf'] ?? ''), 'utf8');
    const b = Buffer.from(csrfToken, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, code: 403, reason: 'CSRF_INVALID' };
    }
  }
  return { ok: true };
}
