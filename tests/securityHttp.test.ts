import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import test from 'node:test';
import {
  AUTH_COOKIE_NAME,
  createSecurityMiddleware,
  isSameHostOrigin,
  registerAuthRoutes,
  resolveSecurityConfig,
  type SecurityConfig,
} from '../server/security.ts';

const TOKEN = 'http-test-token-12345';

async function rawGet(
  baseUrl: string,
  path: string,
  headers: Record<string, string>
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const url = new URL(path, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'GET',
        headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function withSecurityServer(
  config: SecurityConfig,
  run: (baseUrl: string) => Promise<void>
): Promise<void> {
  const app = express();
  const trustProxy = !config.loopbackOnly;
  if (trustProxy) {
    app.set('trust proxy', 1);
  }
  app.use(express.json());
  app.use(createSecurityMiddleware(config));
  registerAuthRoutes(app, config);
  app.get('/healthz', (_req, res) => {
    res.status(200).json({ ok: true });
  });
  app.post('/api/mutate', (req, res) => {
    const origin = req.get('origin');
    const ok = isSameHostOrigin(origin, req.get('host'), {
      forwardedHostHeader: req.headers['x-forwarded-host'],
      appUrl: 'https://configured-app.example.com',
      trustProxy,
    });
    if (!ok) {
      res.status(403).json({ error: 'Cross-origin request blocked.' });
      return;
    }
    res.json({ ok: true });
  });
  app.get('/api/secret', (_req, res) => {
    res.json({ ok: true, secret: 'local-only' });
  });
  app.get('/', (_req, res) => {
    res.type('html').send('<html><body>MirrorGram shell</body></html>');
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('loopback server rejects unexpected Host headers and adds framing protections', async () => {
  const config: SecurityConfig = {
    host: '127.0.0.1',
    token: '',
    authRequired: false,
    loopbackOnly: true,
  };
  await withSecurityServer(config, async (baseUrl) => {
    const ok = await fetch(`${baseUrl}/api/secret`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('x-frame-options'), 'DENY');
    assert.match(ok.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);

    const rebound = await rawGet(baseUrl, '/api/secret', { Host: 'attacker.example' });
    assert.equal(rebound.status, 403);

    const loopbackAlias = await rawGet(baseUrl, '/api/secret', { Host: '127.0.0.2:3000' });
    assert.equal(loopbackAlias.status, 200);
  });
});

test('remote mode requires a token and supports bearer, header, and login cookies', async () => {
  const config = resolveSecurityConfig({
    MIRRORGRAM_ALLOW_REMOTE: '1',
    MIRRORGRAM_API_TOKEN: TOKEN,
  });
  await withSecurityServer(config, async (baseUrl) => {
    const anonymous = await fetch(`${baseUrl}/api/secret`);
    assert.equal(anonymous.status, 401);

    // Express route matching is case-insensitive; authentication must be too.
    const upperCaseApi = await fetch(`${baseUrl}/API/secret`, {
      headers: { Accept: 'application/json' },
    });
    assert.equal(upperCaseApi.status, 401);

    const bearer = await fetch(`${baseUrl}/api/secret`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(bearer.status, 200);

    const header = await fetch(`${baseUrl}/api/secret`, {
      headers: { 'X-MirrorGram-Token': TOKEN },
    });
    assert.equal(header.status, 200);

    const shell = await fetch(`${baseUrl}/`, { redirect: 'manual' });
    assert.equal(shell.status, 302);
    assert.equal(shell.headers.get('location'), '/auth/login');

    const shellJson = await fetch(`${baseUrl}/`, {
      headers: { Accept: 'application/json' },
      redirect: 'manual',
    });
    assert.equal(shellJson.status, 302);

    const indexJson = await fetch(`${baseUrl}/index.html`, {
      headers: { Accept: 'application/json' },
      redirect: 'manual',
    });
    assert.equal(indexJson.status, 302);

    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(TOKEN)}`,
      redirect: 'manual',
    });
    assert.equal(login.status, 302);
    const setCookie = login.headers.get('set-cookie') || '';
    assert.match(setCookie, new RegExp(`^${AUTH_COOKIE_NAME}=`));
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);

    const cookie = setCookie.split(';')[0];
    const cookieAuth = await fetch(`${baseUrl}/api/secret`, {
      headers: { Cookie: cookie },
    });
    assert.equal(cookieAuth.status, 200);

    const badLogin = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'token=wrong-token',
      redirect: 'manual',
    });
    assert.equal(badLogin.status, 401);

    // /healthz must return 200 OK without authentication even when MIRRORGRAM_API_TOKEN is required
    const health = await fetch(`${baseUrl}/healthz`, { redirect: 'manual' });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    assert.equal(health.headers.get('cache-control'), 'no-store');

    const healthHead = await fetch(`${baseUrl}/healthz`, { method: 'HEAD', redirect: 'manual' });
    assert.equal(healthHead.status, 200);

    // Reverse proxy: POST mutation succeeds when Origin matches X-Forwarded-Host or APP_URL
    const proxiedOk = await fetch(`${baseUrl}/api/mutate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'X-Forwarded-Host': 'mirrorgram.example.com',
        Origin: 'https://mirrorgram.example.com',
      },
    });
    assert.equal(proxiedOk.status, 200);

    const appUrlOk = await fetch(`${baseUrl}/api/mutate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Origin: 'https://configured-app.example.com',
      },
    });
    assert.equal(appUrlOk.status, 200);

    const crossOriginBlocked = await fetch(`${baseUrl}/api/mutate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'X-Forwarded-Host': 'mirrorgram.example.com',
        Origin: 'https://evil.example',
      },
    });
    assert.equal(crossOriginBlocked.status, 403);
  });
});

test('isSameHostOrigin handles X-Forwarded-Host, APP_URL, default ports, and strict loopback mode', () => {
  // Direct host match
  assert.equal(isSameHostOrigin('http://127.0.0.1:3000', '127.0.0.1:3000'), true);
  assert.equal(isSameHostOrigin('https://evil.example', '127.0.0.1:3000'), false);

  // Behind reverse proxy rewriting Host to internal address
  assert.equal(
    isSameHostOrigin('https://mirror.example.com', '127.0.0.1:8080', {
      forwardedHostHeader: 'mirror.example.com',
      trustProxy: true,
    }),
    true
  );
  // Strips default HTTPS :443 port from X-Forwarded-Host
  assert.equal(
    isSameHostOrigin('https://mirror.example.com', '10.0.0.5:8080', {
      forwardedHostHeader: 'mirror.example.com:443',
      trustProxy: true,
    }),
    true
  );
  // Matches configured APP_URL when X-Forwarded-Host is absent
  assert.equal(
    isSameHostOrigin('https://mirror-cloud.run.app', '127.0.0.1:8080', {
      appUrl: 'https://mirror-cloud.run.app',
      trustProxy: true,
    }),
    true
  );
  // Ignores X-Forwarded-Host when trustProxy is false (loopback-only)
  assert.equal(
    isSameHostOrigin('https://mirror.example.com', '127.0.0.1:3000', {
      forwardedHostHeader: 'mirror.example.com',
      trustProxy: false,
    }),
    false
  );
  // Rejects mismatched origin even with proxy headers
  assert.equal(
    isSameHostOrigin('https://attacker.example', '127.0.0.1:8080', {
      forwardedHostHeader: 'mirror.example.com',
      appUrl: 'https://mirror-cloud.run.app',
      trustProxy: true,
    }),
    false
  );
});