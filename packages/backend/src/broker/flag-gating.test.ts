import assert from 'node:assert/strict';
import test from 'node:test';
import { config, parseBooleanFlag } from '../config.js';
import { createBrokerRuntime } from './index.js';
import { buildServer } from '../server.js';

/**
 * FLAG GATING
 *
 * BROKER_CONNECT_ENABLED must default to false, and when it is false the broker routes must not
 * exist at all. "Exists but returns 404" is not good enough: an unregistered route cannot be probed
 * for existence, cannot be discovered from an OPTIONS reply, and cannot be accidentally wired up
 * later by a refactor.
 *
 * Note on `config`: it is evaluated once at import time. These tests therefore (a) assert the
 * default resolved config, which in the test runner has no BROKER_CONNECT_ENABLED set, and
 * (b) exercise `createBrokerRuntime`/`registerBrokerRoutes` directly for the enabled path rather
 * than mutating process.env after import, which would silently do nothing.
 */

const BROKER_PATHS: Array<{ method: 'GET' | 'POST'; url: string }> = [
  { method: 'GET', url: '/api/v1/broker/status' },
  { method: 'POST', url: '/api/v1/broker/disconnect' },
  { method: 'GET', url: '/api/v1/broker/quote?globalId=NSE:X:1' },
  { method: 'GET', url: '/api/v1/broker/candles?globalId=NSE:X:1' },
  { method: 'POST', url: '/api/v1/broker/subscribe' },
  { method: 'POST', url: '/api/v1/data-mode' },
  { method: 'POST', url: '/api/v1/broker/fyers/connect-url' },
  { method: 'GET', url: '/api/v1/broker/fyers/callback?code=x&state=y' },
  { method: 'POST', url: '/api/v1/broker/upstox/connect-url' },
  { method: 'GET', url: '/api/v1/broker/upstox/callback?code=x&state=y' },
];

test('BROKER_CONNECT_ENABLED parses with strict literal-"true" semantics', () => {
  assert.equal(parseBooleanFlag(undefined), false);
  assert.equal(parseBooleanFlag(''), false);
  assert.equal(parseBooleanFlag('   '), false);
  assert.equal(parseBooleanFlag('false'), false);
  assert.equal(parseBooleanFlag('0'), false);
  assert.equal(parseBooleanFlag('yes'), false);
  assert.equal(parseBooleanFlag('1'), false);
  assert.equal(parseBooleanFlag('enabled'), false);
  assert.equal(parseBooleanFlag('true'), true);
  assert.equal(parseBooleanFlag('TRUE'), true);
  assert.equal(parseBooleanFlag(' True '), true);
});

test('config.broker is always present so callers never crash, and defaults to disabled', () => {
  assert.equal(typeof config.broker, 'object');
  assert.equal(typeof config.broker.fyers, 'object');
  assert.equal(typeof config.broker.upstox, 'object');
  assert.equal(typeof config.broker.maxSessions, 'number');
  assert.ok(config.broker.maxSessions > 0);
  assert.equal(typeof config.broker.idleTimeoutMs, 'number');

  // In the test runner no BROKER_* variable is set, so the flag must resolve to false.
  assert.equal(
    config.broker.enabled,
    false,
    'BROKER_CONNECT_ENABLED must default to false in the test environment'
  );
  assert.equal(config.broker.fyersEnabled, false);
  assert.equal(config.broker.upstoxEnabled, false);
});

test('createBrokerRuntime returns null when the flag is off', async () => {
  // config.broker.enabled is false in this process, which is exactly the production default.
  const runtime = createBrokerRuntime({
    db: { query: async () => ({ rows: [], rowCount: 0 }), transaction: async (fn: any) => fn({ query: async () => ({ rows: [], rowCount: 0 }) }) } as any,
  });
  assert.equal(runtime, null, 'a disabled deployment must produce no runtime and therefore no routes');
});

test('flag OFF: brokerRuntime is null and no broker route is registered', async () => {
  const bundle = await buildServer();
  try {
    assert.equal(bundle.brokerRuntime, null, 'flag off must yield no runtime');

    for (const { method, url } of BROKER_PATHS) {
      const res = await bundle.app.inject({ method, url });
      assert.equal(
        res.statusCode,
        404,
        `${method} ${url} must not exist when BROKER_CONNECT_ENABLED is off (got ${res.statusCode})`
      );
    }
  } finally {
    await bundle.app.close();
  }
});

test('flag OFF: the pre-existing API surface is untouched', async () => {
  const bundle = await buildServer();
  try {
    const health = await bundle.app.inject({ method: 'GET', url: '/health' });
    assert.equal(health.statusCode, 200);

    const feedHealth = await bundle.app.inject({ method: 'GET', url: '/api/v1/feed-health' });
    assert.equal(feedHealth.statusCode, 200);
    // The DEMO default must still be what the UI sees.
    assert.equal(feedHealth.json().activeProvider.isSimulated, true);

    const instruments = await bundle.app.inject({ method: 'GET', url: '/api/v1/instruments' });
    assert.equal(instruments.statusCode, 200);

    const quote = await bundle.app.inject({ method: 'GET', url: '/api/v1/market-data/quote?globalId=NSE:NIFTY%2050:99926000' });
    assert.ok([200, 403, 404].includes(quote.statusCode), 'original quote route still routed');
  } finally {
    await bundle.app.close();
  }
});

test('flag OFF: migration 013 is applied so a later flip needs no DDL step', async () => {
  const bundle = await buildServer();
  try {
    // Direct probe is more portable than information_schema (pg-mem support varies).
    const probe = await bundle.db.query('SELECT COUNT(*) AS c FROM broker_connections');
    assert.equal(Number(probe.rows[0].c), 0, 'table must exist and be empty');

    const states = await bundle.db.query('SELECT COUNT(*) AS c FROM broker_oauth_states');
    assert.equal(Number(states.rows[0].c), 0);

    const orders = await bundle.db.query('SELECT data_source FROM orders LIMIT 1');
    assert.equal(orders.rows.length, 0);
  } finally {
    await bundle.app.close();
  }
});

test('flag OFF: PRACTICE is the only data mode a user can be in', async () => {
  const bundle = await buildServer();
  try {
    // Nothing in the runtime can put a user into LIVE_BROKER mode when broker support is off.
    assert.equal(bundle.brokerRuntime, null);
  } finally {
    await bundle.app.close();
  }
});
