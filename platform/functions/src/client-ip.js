/**
 * Client IP extraction for per-IP rate-limit keys.
 *
 * Prefers the proxy-appended rightmost X-Forwarded-For hop (Cloud Run / Cloud
 * Functions router), then the platform socket/ip attribute, and only falls
 * back to `x-appengine-user-ip` when nothing else is present. The selected
 * value is validated with a strict IPv4/IPv6 parser before hashing so a client
 * cannot rotate a spoofed header to mint a fresh rate-limit bucket per request.
 */

import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

function normalizeIp(value) {
  if (typeof value !== 'string') return '';
  let candidate = value.trim();
  if (!candidate) return '';
  // [IPv6]:port or bare IPv6 with brackets.
  if (candidate.startsWith('[')) {
    const end = candidate.indexOf(']');
    if (end <= 0) return '';
    candidate = candidate.slice(1, end);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(candidate)) {
    candidate = candidate.slice(0, candidate.lastIndexOf(':'));
  }
  if (candidate.startsWith('::ffff:') && isIP(candidate.slice(7)) === 4) {
    candidate = candidate.slice(7);
  }
  return isIP(candidate) ? candidate : '';
}

/** Return the validated raw client IP (or 'unknown'). */
export function rawClientIp(req) {
  const xffParts = typeof req?.headers?.['x-forwarded-for'] === 'string'
    ? req.headers['x-forwarded-for'].split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const xffClient = normalizeIp(xffParts[xffParts.length - 1] || '');
  if (xffClient) return xffClient;

  const reqIp = normalizeIp(req?.ip);
  if (reqIp) return reqIp;

  const socketIp = normalizeIp(req?.socket?.remoteAddress);
  if (socketIp) return socketIp;

  // x-appengine-user-ip is deliberately ignored: it is not guaranteed to be
  // overwritten by Cloud Run/Functions and a client can rotate it per request
  // to mint a fresh rate-limit bucket. A stable 'unknown' key fails safely.
  return 'unknown';
}

/** Stable hashed per-IP rate-limit key (`ip:<24 hex>`). */
export function ipKey(req) {
  const raw = rawClientIp(req);
  const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24);
  return `ip:${hash}`;
}
