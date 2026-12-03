import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';
import { buildServer, DEFAULT_ALLOWED_ORIGINS, isAllowedRequestOrigin } from './server.js';

const APPASSETS_ORIGIN = 'https://appassets.androidplatform.net';
const EVIL_ORIGIN = 'https://evil.example.com';

test('A1: DEFAULT_ALLOWED_ORIGINS explicitly includes https://appassets.androidplatform.net and rejects wildcard', () => {
  assert.ok(DEFAULT_ALLOWED_ORIGINS.includes(APPASSETS_ORIGIN));
  assert.equal(isAllowedRequestOrigin(APPASSETS_ORIGIN, 'production', ''), true);
  assert.equal(isAllowedRequestOrigin('https://sikhotrading.in', 'production', ''), true);
  assert.equal(isAllowedRequestOrigin('https://app.sikhotrading.in', 'production', ''), true);
  assert.equal(isAllowedRequestOrigin(EVIL_ORIGIN, 'production', ''), false);
  assert.equal(isAllowedRequestOrigin('https://appassets.androidplatform.net.evil.tld', 'production', ''), false);
  // Wildcard * must never allow arbitrary origins in production
  assert.equal(isAllowedRequestOrigin(EVIL_ORIGIN, 'production', '*'), false);
});

test('A1: production CORS preflight OPTIONS, POST /api/v1/auth/login, and GET /api/v1/app-config allow appassets and reject disallowed origins', async () => {
  const bundle = await buildServer(undefined, 'DEMO', { corsNodeEnv: 'production' });
  try {
    // 1. Preflight OPTIONS from https://appassets.androidplatform.net
    const preflightOk = await bundle.app.inject({
      method: 'OPTIONS',
      url: '/api/v1/auth/login',
      headers: {
        origin: APPASSETS_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,authorization',
      },
    });
    assert.ok([200, 204].includes(preflightOk.statusCode));
    assert.equal(preflightOk.headers['access-control-allow-origin'], APPASSETS_ORIGIN);

    // 2. Actual GET /api/v1/app-config from https://appassets.androidplatform.net
    const appCfg = await bundle.app.inject({
      method: 'GET',
      url: '/api/v1/app-config',
      headers: { origin: APPASSETS_ORIGIN },
    });
    assert.equal(appCfg.statusCode, 200);
    assert.equal(appCfg.headers['access-control-allow-origin'], APPASSETS_ORIGIN);
    assert.equal(appCfg.json().chartEngine, 'TV');

    // 3. Actual POST /api/v1/auth/login from https://appassets.androidplatform.net
    await bundle.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      headers: { origin: APPASSETS_ORIGIN },
      payload: { email: 'corsuser@example.com', password: 'password123', name: 'CORS User' },
    });
    const loginRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: APPASSETS_ORIGIN },
      payload: { email: 'corsuser@example.com', password: 'password123' },
    });
    assert.equal(loginRes.statusCode, 200);
    assert.equal(loginRes.headers['access-control-allow-origin'], APPASSETS_ORIGIN);

    // 4. Disallowed origin must NOT receive Access-Control-Allow-Origin in production
    const evilPreflight = await bundle.app.inject({
      method: 'OPTIONS',
      url: '/api/v1/auth/login',
      headers: {
        origin: EVIL_ORIGIN,
        'access-control-request-method': 'POST',
      },
    });
    assert.equal(evilPreflight.headers['access-control-allow-origin'], undefined);

    const evilGet = await bundle.app.inject({
      method: 'GET',
      url: '/api/v1/app-config',
      headers: { origin: EVIL_ORIGIN },
    });
    assert.equal(evilGet.headers['access-control-allow-origin'], undefined);
  } finally {
    await bundle.app.close();
  }
});

test('A1: WebSocket /ws upgrade allows https://appassets.androidplatform.net and rejects disallowed origin in production', async () => {
  const bundle = await buildServer(undefined, 'DEMO', { corsNodeEnv: 'production' });
  const address = await bundle.app.listen({ port: 0, host: '127.0.0.1' });
  const wsBase = address.replace(/^http/, 'ws');

  try {
    // Allowed origin connects cleanly
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/ws`, { origin: APPASSETS_ORIGIN });
      ws.once('open', () => {
        ws.close();
        resolve();
      });
      ws.once('error', reject);
    });

    // Disallowed origin is rejected with 403 before upgrade completes
    const rejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${wsBase}/ws`, { origin: EVIL_ORIGIN });
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode === 403);
      });
      ws.once('error', () => resolve(true));
      ws.once('open', () => {
        ws.close();
        resolve(false);
      });
    });
    assert.equal(rejected, true, 'Disallowed WS origin must be rejected in production');
  } finally {
    await bundle.app.close();
  }
});
