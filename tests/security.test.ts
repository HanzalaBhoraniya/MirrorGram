import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUTH_COOKIE_NAME,
  buildAuthCookie,
  hasValidAuthHeaders,
  isLoopbackBind,
  isLoopbackHostHeader,
  resolveSecurityConfig,
} from '../server/security.ts';

const TOKEN = 'test-token-1234567890';

test('server binds to loopback by default, even when APP_URL is present', () => {
  assert.equal(resolveSecurityConfig({}).host, '127.0.0.1');
  assert.equal(resolveSecurityConfig({ APP_URL: 'https://example.com' }).host, '127.0.0.1');
  assert.equal(resolveSecurityConfig({}).loopbackOnly, true);
});

test('remote exposure requires explicit opt-in and a strong token', () => {
  assert.throws(
    () => resolveSecurityConfig({ HOST: '0.0.0.0' }),
    /explicit remote-access opt-in/i
  );
  assert.throws(
    () => resolveSecurityConfig({ MIRRORGRAM_ALLOW_REMOTE: '1' }),
    /without authentication/i
  );
  assert.throws(
    () => resolveSecurityConfig({ HOST: '0.0.0.0', MIRRORGRAM_API_TOKEN: TOKEN }),
    /explicit remote-access opt-in/i
  );
  assert.throws(
    () =>
      resolveSecurityConfig({
        HOST: '0.0.0.0',
        MIRRORGRAM_ALLOW_REMOTE: '1',
        MIRRORGRAM_API_TOKEN: 'short',
      }),
    /at least 16 characters/i
  );

  const config = resolveSecurityConfig({
    MIRRORGRAM_ALLOW_REMOTE: '1',
    MIRRORGRAM_API_TOKEN: TOKEN,
  });
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.loopbackOnly, false);
  assert.equal(config.authRequired, true);
});

test('loopback bind and Host-header checks reject DNS-rebinding hosts', () => {
  assert.equal(isLoopbackBind('127.0.0.1'), true);
  assert.equal(isLoopbackBind('::1'), true);
  assert.equal(isLoopbackBind('127.0.0.2'), true);
  assert.equal(isLoopbackBind('localhost'), true);
  assert.equal(isLoopbackBind('0.0.0.0'), false);
  assert.equal(isLoopbackHostHeader('localhost:3000'), true);
  assert.equal(isLoopbackHostHeader('127.0.0.1:3000'), true);
  assert.equal(isLoopbackHostHeader('[::1]:3000'), true);
  assert.equal(isLoopbackHostHeader('127.0.0.2:3000'), true);
  assert.equal(isLoopbackHostHeader('attacker.example'), false);
  assert.equal(isLoopbackHostHeader('192.168.1.5:3000'), false);
});

test('API authentication accepts bearer, header, and cookie tokens only when exact', () => {
  assert.equal(hasValidAuthHeaders({ authorization: `Bearer ${TOKEN}` }, TOKEN), true);
  assert.equal(hasValidAuthHeaders({ 'X-MirrorGram-Token': TOKEN }, TOKEN), true);
  assert.equal(
    hasValidAuthHeaders({ cookie: `theme=dark; ${AUTH_COOKIE_NAME}=${encodeURIComponent(TOKEN)}` }, TOKEN),
    true
  );
  assert.equal(hasValidAuthHeaders({ authorization: 'Bearer wrong-token-12345' }, TOKEN), false);
  assert.equal(hasValidAuthHeaders({}, TOKEN), false);
  assert.equal(hasValidAuthHeaders({}, ''), true);
});

test('auth cookies are HttpOnly and SameSite=Strict', () => {
  const cookie = buildAuthCookie(TOKEN, true);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, new RegExp(encodeURIComponent(TOKEN)));
});
