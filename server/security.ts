import crypto from 'crypto';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';

export const AUTH_COOKIE_NAME = 'mirrorgram_auth';

export interface SecurityConfig {
  host: string;
  token: string;
  authRequired: boolean;
  loopbackOnly: boolean;
}

function envFlag(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(String(value || '').trim());
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (normalized === 'localhost' || normalized === '::1') return true;
  if (normalized === '::ffff:127.0.0.1') return true;
  const ipv4 = normalized.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  return octets.every((part) => part >= 0 && part <= 255) && octets[0] === 127;
}

export function isLoopbackBind(host: string): boolean {
  return isLoopbackHostname(host);
}

export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  const raw = String(hostHeader || '').trim();
  if (!raw) return false;
  try {
    const hostname = new URL(`http://${raw}`).hostname;
    return isLoopbackHostname(hostname);
  } catch {
    return false;
  }
}

function normalizeHostForProtocol(rawHost: string, protocol: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return '';
  try {
    return new URL(`${protocol}//${trimmed}`).host.toLowerCase();
  } catch {
    return trimmed;
  }
}

/**
 * Verifies that a browser Origin/Referer header matches the target Host,
 * or (behind a trusted reverse proxy) X-Forwarded-Host / APP_URL.
 */
export function isSameHostOrigin(
  originHeader: string | undefined,
  hostHeader: string | string[] | undefined,
  options?: {
    forwardedHostHeader?: string | string[] | undefined;
    appUrl?: string | undefined;
    trustProxy?: boolean;
  }
): boolean {
  if (!originHeader) return true;
  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
    return false;
  }
  const originHost = originUrl.host.toLowerCase();

  const collectHosts = (value: string | string[] | undefined): string[] => {
    if (!value) return [];
    const raw = Array.isArray(value) ? value.join(',') : value;
    return raw
      .split(',')
      .map((entry) => normalizeHostForProtocol(entry, originUrl.protocol))
      .filter(Boolean);
  };

  const expectedHosts = new Set<string>(collectHosts(hostHeader));

  const shouldTrustForwardedHost =
    options?.trustProxy !== undefined ? options.trustProxy : Boolean(options?.forwardedHostHeader);
  if (shouldTrustForwardedHost) {
    for (const host of collectHosts(options?.forwardedHostHeader)) {
      expectedHosts.add(host);
    }
  }

  const rawAppUrl = String(options?.appUrl || '').trim();
  if (rawAppUrl && /^https?:\/\//i.test(rawAppUrl)) {
    try {
      const appUrlHost = new URL(rawAppUrl).host.toLowerCase();
      if (appUrlHost) {
        expectedHosts.add(appUrlHost);
      }
    } catch {
      // Ignore malformed APP_URL
    }
  }

  if (expectedHosts.size === 0) {
    return false;
  }
  return expectedHosts.has(originHost);
}

/**
 * Loopback is always the default. APP_URL is deliberately not treated as a reason
 * to expose the credential-bearing API on every network interface.
 */
export function resolveSecurityConfig(env: NodeJS.ProcessEnv = process.env): SecurityConfig {
  const token = String(env.MIRRORGRAM_API_TOKEN || '').trim();
  const remoteOptIn = envFlag(env.MIRRORGRAM_ALLOW_REMOTE);
  const explicitHost = String(env.HOST || '').trim();
  const host = explicitHost || (remoteOptIn ? '0.0.0.0' : '127.0.0.1');
  const loopbackOnly = isLoopbackBind(host);

  if (!loopbackOnly && !remoteOptIn) {
    throw new Error(
      `Refusing to expose MirrorGram on ${host} without an explicit remote-access opt-in. ` +
        'Set MIRRORGRAM_ALLOW_REMOTE=1 and MIRRORGRAM_API_TOKEN, ' +
        'or bind HOST=127.0.0.1 for local-only use.'
    );
  }
  if (!loopbackOnly && !token) {
    throw new Error(
      `Refusing to expose MirrorGram on ${host} without authentication. ` +
        'Set MIRRORGRAM_API_TOKEN to a random secret of at least 16 characters, ' +
        'or bind HOST=127.0.0.1 for local-only use.'
    );
  }
  if (token && token.length < 16) {
    throw new Error('MIRRORGRAM_API_TOKEN must be at least 16 characters long.');
  }

  return {
    host,
    token,
    authRequired: Boolean(token),
    loopbackOnly,
  };
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function hasValidAuthHeaders(
  headers: Record<string, string | string[] | undefined>,
  expectedToken: string
): boolean {
  if (!expectedToken) return true;
  const normalized: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) normalized[key.toLowerCase()] = value;
  const get = (name: string): string => {
    const value = normalized[name.toLowerCase()];
    return Array.isArray(value) ? String(value[0] || '') : String(value || '');
  };

  const authorization = get('authorization');
  const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || '';
  const headerToken = get('x-mirrorgram-token').trim();
  const cookieToken = parseCookies(get('cookie'))[AUTH_COOKIE_NAME] || '';
  return [bearer, headerToken, cookieToken].some((candidate) => safeEqual(candidate, expectedToken));
}

function isSecureRequest(req: Request): boolean {
  return req.secure || String(req.get('x-forwarded-proto') || '').split(',')[0].trim() === 'https';
}

export function buildAuthCookie(token: string, secure: boolean): string {
  return [
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=2592000',
    secure ? 'Secure' : '',
  ]
    .filter(Boolean)
    .join('; ');
}

export function clearAuthCookie(secure: boolean): string {
  return [
    `${AUTH_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=0',
    secure ? 'Secure' : '',
  ]
    .filter(Boolean)
    .join('; ');
}

function loginPage(errorMessage = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>MirrorGram · Sign in</title>
  <style>
    :root{color-scheme:dark;font-family:Inter,Segoe UI,Arial,sans-serif;background:#0e1621;color:#f4f7fb}
    *{box-sizing:border-box}body{min-height:100vh;margin:0;display:grid;place-items:center;padding:24px;background:radial-gradient(700px 420px at 50% 0%,rgba(42,171,238,.18),transparent 65%),#0e1621}
    main{width:min(420px,100%);padding:32px;border:1px solid rgba(255,255,255,.1);border-radius:20px;background:#17212b;box-shadow:0 24px 70px rgba(0,0,0,.4)}
    h1{margin:0 0 8px;font-size:24px;letter-spacing:-.03em}p{margin:0 0 22px;color:#93a4b8;font-size:14px;line-height:1.6}
    label{display:block;margin-bottom:8px;color:#c4d0dc;font-size:12px;font-weight:600}input{width:100%;height:48px;padding:0 13px;border:1px solid rgba(255,255,255,.14);border-radius:11px;background:#0e1621;color:#fff;font:inherit;outline:none}
    input:focus{border-color:#2aabee;box-shadow:0 0 0 3px rgba(42,171,238,.15)}button{width:100%;height:48px;margin-top:14px;border:0;border-radius:11px;background:#229ed9;color:#fff;font:inherit;font-weight:700;cursor:pointer}
    .error{margin:0 0 14px;padding:10px 12px;border:1px solid rgba(255,100,100,.25);border-radius:9px;background:rgba(255,100,100,.08);color:#ffb4b4;font-size:12px}
    small{display:block;margin-top:17px;color:#6f8299;line-height:1.55}
  </style>
</head>
<body>
  <main>
    <h1>MirrorGram</h1>
    <p>This server is protected. Enter its MirrorGram API token to open the studio.</p>
    ${errorMessage ? `<div class="error">${errorMessage}</div>` : ''}
    <form method="post" action="/auth/login">
      <label for="token">API token</label>
      <input id="token" name="token" type="password" autocomplete="current-password" autofocus required>
      <button type="submit">Unlock studio</button>
    </form>
    <small>The token is set by the server administrator as MIRRORGRAM_API_TOKEN. It is stored only in an HttpOnly, SameSite=Strict cookie.</small>
  </main>
</body>
</html>`;
}

function redirectToLogin(res: Response): void {
  res.redirect(302, '/auth/login');
}

/**
 * Checks whether a request path attempts to read internal workspace files,
 * SQLite databases, encryption keys, logs, or backend source code via static/Vite middleware.
 */
export function isForbiddenFilesystemPath(rawPath: string): boolean {
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return true;
  }
  const normalized = decoded.replace(/\\/g, '/').toLowerCase();
  if (normalized.includes('..') || normalized.includes('\0')) return true;

  // Never serve data directories, backend source, or project config files as static web assets
  if (
    /^\/(?:@fs\/.*)?(?:telegrambackup|server|electron|android|scripts|tests|\.git|\.github|\.audit)(?:\/|$)/i.test(
      normalized
    )
  ) {
    return true;
  }
  if (
    /(?:^|\/)(?:\.mirrorgram-data-key|tele_manager[^/]*\.db|backup\.log|\.env(?:\.[^/]*)?|server\.ts|electron-builder\.yml|package(?:-lock)?\.json|bun\.lock)(?:$|[?#])/i.test(
      normalized
    )
  ) {
    return true;
  }
  if (!/^\/api(?:\/|$)/i.test(normalized) && /\.(?:db|sqlite|sqlite3|key|jks|keystore|log)$/i.test(normalized)) {
    return true;
  }
  return false;
}

export function registerAuthRoutes(app: import('express').Express, config: SecurityConfig): void {
  app.get('/auth/login', (req, res) => {
    if (!config.authRequired) {
      res.redirect(302, '/');
      return;
    }
    const queryToken = typeof req.query.token === 'string' ? req.query.token : '';
    if (queryToken && safeEqual(queryToken, config.token)) {
      res.setHeader('Set-Cookie', buildAuthCookie(config.token, isSecureRequest(req)));
      res.redirect(302, '/');
      return;
    }
    res.status(200).type('html').send(loginPage());
  });

  app.post(
    '/auth/login',
    express.urlencoded({ extended: false, limit: '8kb' }),
    (req, res) => {
      const candidate = String(req.body?.token || '');
      if (!config.authRequired || safeEqual(candidate, config.token)) {
        if (config.authRequired) {
          res.setHeader('Set-Cookie', buildAuthCookie(config.token, isSecureRequest(req)));
        }
        res.redirect(302, '/');
        return;
      }
      res.status(401).type('html').send(loginPage('Invalid API token.'));
    }
  );

  app.post('/auth/logout', (req, res) => {
    res.setHeader('Set-Cookie', clearAuthCookie(isSecureRequest(req)));
    res.json({ ok: true });
  });
}

/**
 * Protects the API and all non-login routes when a token is configured, blocks
 * DNS-rebinding style requests to a loopback-only server, and denies direct HTTP
 * access to data files, keys, and server code in both dev and production modes.
 */
export function createSecurityMiddleware(
  config: SecurityConfig,
  options?: { allowPreviewFrame?: boolean }
): RequestHandler {
  const allowPreviewFrame = Boolean(options?.allowPreviewFrame);
  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (allowPreviewFrame) {
      res.setHeader('Content-Security-Policy', "base-uri 'self'; object-src 'none'");
    } else {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader(
        'Content-Security-Policy',
        "frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
      );
    }
    if (
      /^\/api(?:\/|$)/i.test(req.path) ||
      /^\/auth(?:\/|$)/i.test(req.path) ||
      /^\/healthz\/?$/i.test(req.path)
    ) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
    }

    if (config.loopbackOnly && !isLoopbackHostHeader(req.get('host'))) {
      res.status(403).json({ error: 'Invalid Host header for a loopback-only MirrorGram server.' });
      return;
    }

    const requestPath = req.path.toLowerCase();

    if ((req.method === 'GET' || req.method === 'HEAD') && /^\/healthz\/?$/.test(requestPath)) {
      next();
      return;
    }

    if (config.authRequired && !hasValidAuthHeaders(req.headers, config.token)) {
      if (/^\/auth\/(?:login|logout)\/?$/.test(requestPath)) {
        next();
        return;
      }

      // Allow a one-time ?token= bootstrap URL; immediately move the secret into
      // an HttpOnly cookie and redirect to a clean URL.
      if (req.method === 'GET' && req.path === '/') {
        const queryToken = typeof req.query.token === 'string' ? req.query.token : '';
        if (queryToken && safeEqual(queryToken, config.token)) {
          res.setHeader('Set-Cookie', buildAuthCookie(config.token, isSecureRequest(req)));
          res.redirect(302, '/');
          return;
        }
      }

      if (/^\/api(?:\/|$)/i.test(req.path) || isForbiddenFilesystemPath(req.path)) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const looksLikeAppRoute =
        req.method === 'GET' &&
        (Boolean(req.accepts('html')) ||
          requestPath === '/' ||
          requestPath === '/index.html' ||
          !requestPath.includes('.'));
      if (looksLikeAppRoute) {
        redirectToLogin(res);
        return;
      }

      // Require authentication for all remaining paths (never bypass auth for dot-paths).
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    // Even when authenticated (or on loopback without a token), never expose workspace data or server source files.
    if (!/^\/api(?:\/|$)/i.test(req.path) && isForbiddenFilesystemPath(req.path)) {
      res.status(404).json({ error: 'Not found.' });
      return;
    }

    next();
  };
}
