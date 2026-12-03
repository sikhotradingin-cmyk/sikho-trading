import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAllowSharedLiveFeed, resolveMarketDataProviderMode } from './config.js';

/**
 * Data-provider policy regression tests.
 *
 * Production must never serve a shared broker token without an explicit opt-in, and a typo in
 * MARKET_DATA_PROVIDER must not silently move a deployment onto a live feed.
 *
 * These assert the pure parsers rather than the module-level `config` object: `config` is
 * evaluated once at import time, so mutating `process.env` afterwards would prove nothing.
 */

test('MARKET_DATA_PROVIDER parsing defaults to DEMO for empty, unknown and malformed values', () => {
  assert.equal(resolveMarketDataProviderMode(undefined), 'DEMO');
  assert.equal(resolveMarketDataProviderMode(''), 'DEMO');
  assert.equal(resolveMarketDataProviderMode('   '), 'DEMO');

  assert.equal(resolveMarketDataProviderMode('DEMO'), 'DEMO');

  // Typos and legacy names must fall back, never upgrade to a live adapter.
  assert.equal(resolveMarketDataProviderMode('UPSTX'), 'DEMO');
  assert.equal(resolveMarketDataProviderMode('LIVE'), 'DEMO');
  assert.equal(resolveMarketDataProviderMode('smart'), 'DEMO');

  assert.equal(resolveMarketDataProviderMode('upstox'), 'UPSTOX');
  assert.equal(resolveMarketDataProviderMode('  SmartAPI '), 'SMARTAPI');
});

test('ALLOW_SHARED_LIVE_FEED only accepts an explicit "true"', () => {
  // Default-off: absence and every ambiguous value keep the live feed disabled.
  assert.equal(parseAllowSharedLiveFeed(undefined), false);
  assert.equal(parseAllowSharedLiveFeed(''), false);
  assert.equal(parseAllowSharedLiveFeed('false'), false);
  assert.equal(parseAllowSharedLiveFeed('0'), false);
  assert.equal(parseAllowSharedLiveFeed('yes'), false);
  assert.equal(parseAllowSharedLiveFeed('1'), false);
  assert.equal(parseAllowSharedLiveFeed('enabled'), false);

  assert.equal(parseAllowSharedLiveFeed('TRUE'), true);
  assert.equal(parseAllowSharedLiveFeed(' true '), true);
  assert.equal(parseAllowSharedLiveFeed('True'), true);
});
