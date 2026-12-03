import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReferralLinksJson, type BrokerId } from '../config.js';
import { UpstoxAdapter } from '../providers/upstox-adapter.js';
import { buildServer } from '../server.js';
import { BrokerRepository } from './broker-repository.js';
import { MockBrokerProvider, MockFeed } from './mock-broker.test-helper.js';
import { BrokerTokenVault } from './token-vault.js';
import { computeNextUpstoxExpiryMs, UpstoxProvider } from './upstox-provider.js';
import { SessionCapExceededError, UserFeedManager } from './user-feed-manager.js';
import { createTestDatabase } from './test-db.test-helper.js';
import type { BrokerRuntime } from './index.js';

const TEST_VAULT_KEY = Buffer.alloc(32, 0x3c).toString('base64');

// =================================================================================================
// A1: Upstox instrument key mapping (Equities ISIN, Spot Indices, F&O, MCX)
// =================================================================================================

test('UpstoxProvider maps equities to ISIN keys, plus indices, F&O, and MCX via BOD master', async () => {
  const master = new UpstoxAdapter({});
  await master.initMasterOnly();

  const provider = new UpstoxProvider({
    credentials: { appId: 'client', secret: 'secret', redirectUri: 'https://app/cb' },
    instrumentMaster: master,
  });

  // 1. Equities MUST resolve to ISIN-based NSE_EQ|INE... keys (never NSE|<numericToken>)
  const relKey = provider.toBrokerSymbol('NSE:RELIANCE:2885');
  assert.ok(relKey, 'RELIANCE must resolve');
  assert.match(relKey!, /^NSE_EQ\|INE[A-Z0-9]+$/);
  assert.equal(relKey, 'NSE_EQ|INE002A01018');

  const tcsKey = provider.toBrokerSymbol('NSE:TCS:11536');
  assert.ok(tcsKey, 'TCS must resolve');
  assert.match(tcsKey!, /^NSE_EQ\|INE[A-Z0-9]+$/);

  // Unknown equity must return null rather than guessing an invalid NSE|<token> key
  assert.equal(provider.toBrokerSymbol('NSE:NONEXISTENT_EQUITY_XYZ:9999999'), null);

  // 2. Spot Indices
  assert.equal(provider.toBrokerSymbol('NSE:NIFTY 50:99926000'), 'NSE_INDEX|Nifty 50');
  assert.equal(provider.toBrokerSymbol('BSE:SENSEX:99919000'), 'BSE_INDEX|SENSEX');

  // 3. F&O & MCX (via master or exchange_token fallback)
  const instruments = await master.getInstruments();
  const sampleNfo = instruments.find((i) => i.exchange === 'NFO' && i.upstoxInstrumentKey);
  if (sampleNfo) {
    assert.equal(provider.toBrokerSymbol(sampleNfo.globalId), sampleNfo.upstoxInstrumentKey);
    assert.equal(provider.fromBrokerSymbol(sampleNfo.upstoxInstrumentKey!), sampleNfo.globalId);
  }
  assert.equal(provider.toBrokerSymbol('NFO:NIFTY25JANFUT:54321'), 'NSE_FO|54321');

  const sampleMcx = instruments.find((i) => i.exchange === 'MCX' && i.upstoxInstrumentKey);
  if (sampleMcx) {
    assert.equal(provider.toBrokerSymbol(sampleMcx.globalId), sampleMcx.upstoxInstrumentKey);
  }
  assert.equal(provider.toBrokerSymbol('MCX:CRUDEOIL25JANFUT:43210'), 'MCX_FO|43210');

  // Reverse mapping back to canonical globalId
  const revRel = provider.fromBrokerSymbol('NSE_EQ|INE002A01018');
  assert.ok(revRel.includes('RELIANCE'), `expected RELIANCE globalId, got ${revRel}`);
});

// =================================================================================================
// A2: Upstox expires_at (next 03:30 IST fallback + 401 detection)
// =================================================================================================

test('computeNextUpstoxExpiryMs computes next 03:30 IST accurately before and after cutoff', () => {
  // 2026-06-15 02:00:00 IST == 2026-06-14T20:30:00Z -> same day 03:30 IST == 2026-06-14T22:00:00Z
  const beforeCutoff = Date.parse('2026-06-14T20:30:00.000Z');
  const exp1 = computeNextUpstoxExpiryMs(beforeCutoff);
  assert.equal(new Date(exp1).toISOString(), '2026-06-14T22:00:00.000Z');

  // 2026-06-15 10:00:00 IST == 2026-06-15T04:30:00Z -> next day 03:30 IST == 2026-06-15T22:00:00Z
  const afterCutoff = Date.parse('2026-06-15T04:30:00.000Z');
  const exp2 = computeNextUpstoxExpiryMs(afterCutoff);
  assert.equal(new Date(exp2).toISOString(), '2026-06-15T22:00:00.000Z');
});

test('UpstoxProvider.exchangeCode and validateToken fall back to next 03:30 IST and detect 401', async () => {
  const fixedNow = Date.parse('2026-06-15T04:30:00.000Z'); // 10:00 IST
  const expectedExpiry = Date.parse('2026-06-15T22:00:00.000Z'); // next 03:30 IST

  let nextStatus = 200;
  const provider = new UpstoxProvider({
    credentials: { appId: 'cid', secret: 'csec', redirectUri: 'https://sikhotrading.in/cb' },
    now: () => fixedNow,
    fetchImpl: (async (url: any) => {
      if (nextStatus === 401) {
        return new Response(JSON.stringify({ status: 'error' }), { status: 401 });
      }
      if (String(url).includes('/token')) {
        return new Response(JSON.stringify({ access_token: 'upstox-tok-12345678', user_id: 'U1' }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: 'success', data: { user_id: 'U1' } }), { status: 200 });
    }) as any,
  });

  const exchanged = await provider.exchangeCode('code-abc');
  assert.equal(exchanged.expiresAt, expectedExpiry);

  const valid = await provider.validateToken('upstox-tok-12345678');
  assert.equal(valid.valid, true);
  assert.equal(valid.expiresAt, expectedExpiry);

  nextStatus = 401;
  const expired = await provider.validateToken('upstox-tok-12345678');
  assert.equal(expired.valid, false);
  assert.equal(expired.reason, 'UNAUTHORIZED');
});

// =================================================================================================
// A3 & A4: GET /api/v1/app-config & POST /api/v1/referral/click
// =================================================================================================

test('parseReferralLinksJson filters invalid JSON, non-HTTPS, and unapproved hosts', () => {
  assert.deepEqual(parseReferralLinksJson(''), []);
  assert.deepEqual(parseReferralLinksJson('not-json'), []);

  const parsed = parseReferralLinksJson(
    JSON.stringify([
      { broker: 'upstox', label: 'Open Upstox', url: 'https://link.upstox.com/abc' },
      { broker: 'fyers', label: 'Insecure HTTP', url: 'http://fyers.in/ref' },
      { broker: 'angelone', label: 'Phishing host', url: 'https://evil.example.com/ref' },
      { broker: 'unknown', label: 'Unknown broker', url: 'https://upstox.com/' },
    ])
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].broker, 'UPSTOX');
  assert.equal(parsed[0].url, 'https://link.upstox.com/abc');
});

test('GET /api/v1/app-config returns safe defaults when flags are OFF', async () => {
  const bundle = await buildServer();
  try {
    const res = await bundle.app.inject({ method: 'GET', url: '/api/v1/app-config' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.brokerConnectEnabled, false);
    assert.deepEqual(body.brokers, []);
    assert.deepEqual(body.referral, []);
    assert.equal(body.rewardedAdsEnabled, false);
    assert.equal(body.dataMode, 'PRACTICE');
  } finally {
    await bundle.app.close();
  }
});

test('GET /api/v1/app-config reflects enabled broker, referral links, rewardedAdsEnabled, and LIVE_BROKER mode', async () => {
  const db = await createTestDatabase();
  const repo = new BrokerRepository(db);
  const vault = new BrokerTokenVault({ keys: new Map([[1, TEST_VAULT_KEY]]) });
  const mockUpstox = new MockBrokerProvider({ broker: 'UPSTOX', expectedToken: 'tok-u', issuedToken: 'tok-u' });
  const feedManager = new UserFeedManager({
    repository: repo,
    vault,
    providers: new Map<BrokerId, any>([['UPSTOX', mockUpstox]]),
    maxSessions: 100,
    sessionLogger: () => {},
  });
  const runtime: BrokerRuntime = {
    enabled: true,
    repository: repo,
    vault,
    feedManager,
    providers: new Map<BrokerId, any>([['UPSTOX', mockUpstox]]),
    enabledBrokers: ['UPSTOX'],
  };

  const bundle = await buildServer(db, 'DEMO', {
    brokerRuntime: runtime,
    rewardedAdsEnabled: true,
    referralLinks: [{ broker: 'UPSTOX', label: 'Open Free Upstox Account', url: 'https://link.upstox.com/test' }],
  });

  try {
    const login = await bundle.app.inject({
      method: 'POST',
      url: '/api/v1/auth/dev-login',
      payload: { userId: 'appcfg-user-1' },
    });
    const { token, user } = login.json();

    const sealed = vault.encrypt('tok-u');
    await repo.upsertActiveConnection({
      userId: user.userId,
      broker: 'UPSTOX',
      encryptedAccessToken: sealed.ciphertextB64,
      iv: sealed.ivB64,
      authTag: sealed.authTagB64,
      keyVersion: sealed.keyVersion,
      expiresAt: Date.now() + 3600_000,
    });
    await feedManager.ensureSession(user.userId, ['NSE:NIFTY 50:99926000']);

    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/v1/app-config',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.brokerConnectEnabled, true);
    assert.equal(body.rewardedAdsEnabled, true);
    assert.equal(body.dataMode, 'LIVE_BROKER');
    assert.equal(body.connectedBroker, 'upstox');
    assert.equal(body.referral.length, 1);
    assert.equal(body.referral[0].broker, 'upstox');

    const upstoxEntry = body.brokers.find((b: any) => b.id === 'upstox');
    const fyersEntry = body.brokers.find((b: any) => b.id === 'fyers');
    const angelEntry = body.brokers.find((b: any) => b.id === 'angelone');
    assert.equal(upstoxEntry.enabled, true);
    assert.equal(upstoxEntry.status, 'CONNECTED');
    assert.equal(fyersEntry.enabled, false);
    assert.equal(angelEntry.status, 'COMING_SOON');
  } finally {
    await bundle.app.close();
  }
});

test('POST /api/v1/referral/click records clicks, validates broker, enforces rate limit, and cleans up on account delete', async () => {
  const bundle = await buildServer();
  try {
    const reg = await bundle.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'refuser@example.com', password: 'password123', name: 'Ref User' },
    });
    assert.equal(reg.statusCode, 200);
    const { token, user } = reg.json();

    // Reject unknown broker
    const bad = await bundle.app.inject({
      method: 'POST',
      url: '/api/v1/referral/click',
      headers: { authorization: `Bearer ${token}` },
      payload: { broker: 'unknown_broker' },
    });
    assert.equal(bad.statusCode, 400);

    // Record valid click
    const ok = await bundle.app.inject({
      method: 'POST',
      url: '/api/v1/referral/click',
      headers: { authorization: `Bearer ${token}` },
      payload: { broker: 'upstox' },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().recorded, true);

    const rows = await bundle.db.query('SELECT user_id, broker FROM referral_clicks WHERE user_id = $1', [user.userId]);
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].broker, 'upstox');

    // Rate limit kicks in after 20 requests
    let got429 = false;
    for (let i = 0; i < 22; i++) {
      const r = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/referral/click',
        headers: { authorization: `Bearer ${token}` },
        payload: { broker: 'angelone' },
      });
      if (r.statusCode === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, 'referral click endpoint must be rate limited');

    // Account deletion cleans up referral_clicks for that user
    const del = await bundle.app.inject({
      method: 'POST',
      url: '/api/v1/account/delete',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        email: 'refuser@example.com',
        confirmEmail: 'refuser@example.com',
        password: 'password123',
        confirmPhrase: 'DELETE',
      },
    });
    assert.equal(del.statusCode, 200);

    const afterDel = await bundle.db.query('SELECT COUNT(*) AS c FROM referral_clicks WHERE user_id = $1', [user.userId]);
    assert.equal(Number(afterDel.rows[0].c), 0, 'referral_clicks must be deleted on account deletion');
  } finally {
    await bundle.app.close();
  }
});

// =================================================================================================
// A5: Session metrics & cap logging
// =================================================================================================

test('UserFeedManager tracks session metrics and logs against MAX_BROKER_SESSIONS', async () => {
  const db = await createTestDatabase();
  const repo = new BrokerRepository(db);
  const vault = new BrokerTokenVault({ keys: new Map([[1, TEST_VAULT_KEY]]) });
  const provider = new MockBrokerProvider({ broker: 'UPSTOX', expectedToken: 'tok', issuedToken: 'tok' });
  const logs: string[] = [];
  const manager = new UserFeedManager({
    repository: repo,
    vault,
    providers: new Map<BrokerId, any>([['UPSTOX', provider]]),
    maxSessions: 1,
    sessionLogger: (line) => logs.push(line),
  });

  try {
    for (const uid of ['u-m1', 'u-m2']) {
      const sealed = vault.encrypt('tok');
      await repo.upsertActiveConnection({
        userId: uid,
        broker: 'UPSTOX',
        encryptedAccessToken: sealed.ciphertextB64,
        iv: sealed.ivB64,
        authTag: sealed.authTagB64,
        keyVersion: sealed.keyVersion,
        expiresAt: null,
      });
    }

    await manager.ensureSession('u-m1', ['NSE:RELIANCE:2885']);
    assert.equal(manager.getMetrics().activeSessions, 1);
    assert.equal(manager.getMetrics().peakSessions, 1);
    assert.equal(manager.getMetrics().utilizationPct, 100);

    await assert.rejects(() => manager.ensureSession('u-m2', ['NSE:TCS:11536']), SessionCapExceededError);
    assert.equal(manager.getMetrics().capRejections, 1);

    const expiredNotifications: Array<{ uid: string; broker: string; reason: string }> = [];
    manager.setManagerListeners({
      onSessionExpired: (uid, broker, reason) => expiredNotifications.push({ uid, broker, reason }),
    });
    (provider.feeds[0] as MockFeed).expire('WS_CLOSED_UNAUTHORIZED');
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(expiredNotifications.length, 1);
    assert.equal(expiredNotifications[0].uid, 'u-m1');
    assert.equal(manager.getMetrics().totalExpired, 1);
    assert.equal(manager.getMetrics().activeSessions, 0);
    assert.ok(logs.some((l) => l.includes('[broker-sessions]') && l.includes('active=1/1')));
    assert.ok(logs.some((l) => l.includes('cap_rejected')));
  } finally {
    await manager.closeAll();
    await db.close();
  }
});
