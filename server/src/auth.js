import crypto from 'node:crypto';
import { IS_DEPLOYED, ALLOWED_ORIGINS } from './config.js';
import { store } from './store.js';

// "__Host-" cookies must be Secure, Path=/ and have no Domain, so they cannot be set or
// overwritten by other subdomains. Local http dev uses a plain name.
export const SESSION_COOKIE = IS_DEPLOYED ? '__Host-hj_admin' : 'hj_admin';
export const SESSION_MAX_AGE_SECONDS = 8 * 60 * 60; // absolute lifetime
export const SESSION_IDLE_SECONDS = 2 * 60 * 60; // revoked after 2h without activity

export const hashToken = token => crypto.createHash('sha256').update(token).digest('hex');

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k || k in out) continue;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore malformed */ }
  }
  return out;
}

function cookieString(value, maxAge) {
  return [
    `${SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    IS_DEPLOYED ? 'Secure' : '',
    `Max-Age=${maxAge}`
  ].filter(Boolean).join('; ');
}

export const setSessionCookie = (res, token) => res.setHeader('Set-Cookie', cookieString(token, SESSION_MAX_AGE_SECONDS));
export const clearSessionCookie = res => res.setHeader('Set-Cookie', cookieString('', 0));
export const getSessionToken = req => parseCookies(req.headers.cookie)[SESSION_COOKIE] || '';

export function clientIp(req) {
  return String(
    req.headers['x-nf-client-connection-ip'] ||
    String(req.headers['x-forwarded-for'] || '').split(',')[0] ||
    req.socket?.remoteAddress || 'unknown'
  ).trim().slice(0, 64);
}

export async function createSession(req, res, admin) {
  const token = crypto.randomBytes(32).toString('base64url');
  await store.createSession({
    tokenHash: hashToken(token),
    adminId: admin.id,
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
    ip: clientIp(req),
    maxAgeSeconds: SESSION_MAX_AGE_SECONDS
  });
  setSessionCookie(res, token);
}

/**
 * Rejects cross-site state-changing requests. The cookie is SameSite=Strict already; this is a
 * second layer that checks the browser-supplied Origin / Sec-Fetch-Site headers.
 */
export function requireSameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (origin) {
    const hosts = [req.headers['x-forwarded-host'], req.headers.host].filter(Boolean).map(h => String(h).split(',')[0].trim().toLowerCase());
    let ok = ALLOWED_ORIGINS.includes(origin.replace(/\/$/, ''));
    try { ok ||= hosts.includes(new URL(origin).host.toLowerCase()); } catch { ok = false; }
    if (!ok) return res.status(403).json({ message: 'Cross-site request blocked' });
  } else if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) {
    return res.status(403).json({ message: 'Cross-site request blocked' });
  }
  next();
}

/** Loads the admin session from the cookie. Sets req.admin and req.session when valid. */
async function loadSession(req) {
  const token = getSessionToken(req);
  if (!token) return null;
  const session = await store.findActiveSession(hashToken(token), SESSION_IDLE_SECONDS);
  if (!session) return null;
  req.session = session;
  req.admin = { id: session.adminId, username: session.username, mustChangePassword: session.mustChangePassword };
  return session;
}

function authMiddleware({ allowPasswordChangeRequired }) {
  return async (req, res, next) => {
    try {
      const session = await loadSession(req);
      if (!session) {
        if (getSessionToken(req)) clearSessionCookie(res);
        return res.status(401).json({ message: 'Your session has expired. Please sign in again.', code: 'UNAUTHENTICATED' });
      }
      if (session.mustChangePassword && !allowPasswordChangeRequired) {
        return res.status(403).json({ message: 'Please change your password to continue.', code: 'PASSWORD_CHANGE_REQUIRED' });
      }
      res.setHeader('Cache-Control', 'no-store');
      requireSameOrigin(req, res, next);
    } catch (err) { next(err); }
  };
}

// Use for all admin data routes.
export const requireAuth = authMiddleware({ allowPasswordChangeRequired: false });
// Use for account routes that must still work while a password change is pending.
export const requireSession = authMiddleware({ allowPasswordChangeRequired: true });
