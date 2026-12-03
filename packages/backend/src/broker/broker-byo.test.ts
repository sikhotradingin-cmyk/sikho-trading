import assert from 'node:assert/strict';
import test from 'node:test';
import {
  config,
  isPartnerLoginAllowedForUser,
  validateUpstoxEnv,
  type BrokerCredentials,
  type BrokerId,
} from '../config.js';
import { buildServer } from '../server.js';
import { BrokerRepository } from './broker-repository.js';
import type { BrokerRuntime } from './index.js';
import { MockBrokerProvider } from './mock-broker.test-helper.js';
import { createTestDatabase } from './test-db.test-helper.js';
import { BrokerTokenVault } from './token-vault.js';
import { UserFeedManager } from './user-feed-manager.js';

const TEST_VAULT_KEY = Buffer.alloc(32, 0x4b).toString('base64');

class MockByoUpstoxProvider extends MockBrokerProvider {
  public lastAuthCreds?: BrokerCredentials;
  public lastExchangeCreds?: BrokerCredentials;
  public forceExpiredOnValidate = false;

  constructor() {
    super({ broker: 'UPSTOX' });
  }

  override buildAuthUrl(
    _userId: string,
    state: string,
    codeVerifier?: string,
    credentialsOverride?: BrokerCredentials
  ) {
    this.lastAuthCreds = credentialsOverride;
    const clientId = credentialsOverride?.appId || 'partner-client-id';
    const redirectUri = credentialsOverride?.redirectUri || 'https://sikho-trading-api.onrender.com/api/v1/broker/upstox/callback';
    return {
      url: `https://api.upstox.com/v2/login/authorization/dialog?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&state=${encodeURIComponent(state)}`,
      state,
      codeVerifier,
    };
  }

  override async exchangeCode(
    code: string,
    codeVerifier?: string,
    credentialsOverride?: BrokerCredentials
  ) {
    this.lastExchangeCreds = credentialsOverride;
    if (!credentialsOverride?.appId || !credentialsOverride?.secret) {
      throw new Error('Missing BYO credentials');
    }
    return super.exchangeCode(code, codeVerifier);
  }

  override async validateToken(accessToken: string) {
    if (this.forceExpiredOnValidate) {
      return { valid: false, reason: 'EXPIRED' };
    }
    return super.validateToken(accessToken);
  }
}

async function createByoTestApp(options?: { partnerAllowlist?: string[] }) {
  const db = await createTestDatabase();
  const vault = new BrokerTokenVault({ keys: new Map([[1, TEST_VAULT_KEY]]) });
  const repository = new BrokerRepository(db);
  const upstox = new MockByoUpstoxProvider();
  const providers = new Map<BrokerId, any>([['UPSTOX', upstox]]);
  const feedManager = new UserFeedManager({ repository, vault, providers, maxSessions: 10 });
  const runtime: BrokerRuntime = {
    enabled: true,
    repository,
    vault,
    feedManager,
    providers,
    enabledBrokers: ['UPSTOX'],
    byoEnabledBrokers: ['UPSTOX'],
    partnerEnabledBrokers: ['UPSTOX'],
  };

  const prevByo = config.broker.byoKeyEnabled;
  const prevPartner = config.broker.partnerLoginEnabled;
  const prevAllow = [...config.broker.partnerAllowlistEmails];
  config.broker.byoKeyEnabled = true;
  config.broker.partnerLoginEnabled = false;
  config.broker.partnerAllowlistEmails = options?.partnerAllowlist ?? [];

  const built = await buildServer(db, 'DEMO', { brokerRuntime: runtime });
  const restore = async () => {
    config.broker.byoKeyEnabled = prevByo;
    config.broker.partnerLoginEnabled = prevPartner;
    config.broker.partnerAllowlistEmails = prevAllow;
    await built.app.close();
  };

  return { app: built.app, db, repository, vault, feedManager, upstox, restore };
}

test('BYO Broker Connect end-to-end: register -> connect-url -> callback -> LIVE_BROKER -> quote/candles -> expire -> reconnect -> disconnect -> delete', async () => {
  const ctx = await createByoTestApp();
  try {
    // Sign in User A
    const loginA = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/dev-login',
      payload: { userId: 'user-a-byo', name: 'User A' },
    });
    assert.equal(loginA.statusCode, 200);
    const tokenA = loginA.json().token as string;
    const authA = { authorization: `Bearer ${tokenA}` };

    // Sign in User B for isolation checks
    const loginB = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/dev-login',
      payload: { userId: 'user-b-byo', name: 'User B' },
    });
    assert.equal(loginB.statusCode, 200);
    const tokenB = loginB.json().token as string;
    const authB = { authorization: `Bearer ${tokenB}` };

    const secretA = 'super-secret-upstox-key-99999';
    const clientIdA = 'upstox-api-key-userA-1234';

    // 1. Register BYO credentials (secret must NEVER echo in response)
    const regRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/broker/upstox/byo/register',
      headers: authA,
      payload: { clientId: clientIdA, clientSecret: secretA },
    });
    assert.equal(regRes.statusCode, 200);
    const regBody = regRes.json();
    assert.equal(regBody.registered, true);
    assert.equal(regBody.broker, 'UPSTOX');
    assert.ok(!regRes.body.includes(secretA), 'Client secret must never appear in register response');
    assert.ok(!regRes.body.includes(clientIdA), 'Full clientId must be masked in register response');

    // 2. app-config reflects BYO readiness for User A, not User B
    const cfgA = await ctx.app.inject({ method: 'GET', url: '/api/v1/app-config', headers: authA });
    assert.equal(cfgA.statusCode, 200);
    assert.equal(cfgA.json().brokerByoKeyEnabled, true);
    assert.equal(cfgA.json().brokerPartnerLoginEnabled, false);
    const upstoxA = cfgA.json().brokers.find((b: any) => b.id === 'upstox');
    assert.equal(upstoxA.hasByoApp, true);
    assert.equal(upstoxA.byoEnabled, true);
    assert.equal(upstoxA.partnerEnabled, false);

    const cfgB = await ctx.app.inject({ method: 'GET', url: '/api/v1/app-config', headers: authB });
    const upstoxB = cfgB.json().brokers.find((b: any) => b.id === 'upstox');
    assert.equal(upstoxB.hasByoApp, false);

    // 3. Partner connect-url is blocked when BROKER_PARTNER_LOGIN_ENABLED=false
    const partnerRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/broker/upstox/connect-url',
      headers: authA,
    });
    assert.equal(partnerRes.statusCode, 403);
    assert.equal(partnerRes.json().code, 'ERR_PARTNER_LOGIN_DISABLED');

    // 4. BYO connect-url generates auth URL using User A's clientId
    const byoUrlRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/broker/upstox/byo/connect-url',
      headers: authA,
    });
    assert.equal(byoUrlRes.statusCode, 200);
    const { state, authUrl } = byoUrlRes.json();
    assert.ok(authUrl.includes(encodeURIComponent(clientIdA)));
    assert.ok(!byoUrlRes.body.includes(secretA));

    // User B cannot generate BYO connect-url without their own credentials
    const byoUrlB = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/broker/upstox/byo/connect-url',
      headers: authB,
    });
    assert.equal(byoUrlB.statusCode, 404);

    // 5. Callback exchanges code using User A's decrypted BYO clientId + clientSecret
    const cbRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/broker/upstox/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
    });
    assert.equal(cbRes.statusCode, 200);
    assert.equal(ctx.upstox.lastExchangeCreds?.appId, clientIdA);
    assert.equal(ctx.upstox.lastExchangeCreds?.secret, secretA);
    assert.ok(!cbRes.body.includes(secretA));

    // 6. Status & LIVE_BROKER mode switch
    const statusA = await ctx.app.inject({ method: 'GET', url: '/api/v1/broker/status', headers: authA });
    assert.equal(statusA.statusCode, 200);
    assert.equal(statusA.json().connections.length, 1);
    assert.equal(statusA.json().connections[0].status, 'ACTIVE');
    assert.equal(statusA.json().byoApps.length, 1);
    assert.ok(!statusA.body.includes(secretA));

    const modeRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/data-mode',
      headers: authA,
      payload: { mode: 'LIVE_BROKER' },
    });
    assert.equal(modeRes.statusCode, 200);
    assert.equal(modeRes.json().mode, 'LIVE_BROKER');

    // 7. Live ticks & candles isolated to User A (User B gets 404 on User A's quote)
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/broker/subscribe',
      headers: authA,
      payload: { globalIds: ['NSE:RELIANCE:2885'] },
    });
    ctx.upstox.feeds[0].emitTick('NSE:RELIANCE:2885', 2955.5);

    const quoteA = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/broker/quote?globalId=NSE:RELIANCE:2885',
      headers: authA,
    });
    assert.equal(quoteA.statusCode, 200);
    assert.equal(quoteA.json().quote.ltp, 2955.5);

    const quoteB = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/broker/quote?globalId=NSE:RELIANCE:2885',
      headers: authB,
    });
    assert.equal(quoteB.statusCode, 404);

    const candlesA = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/broker/candles?globalId=NSE:RELIANCE:2885&timeframe=5m',
      headers: authA,
    });
    assert.equal(candlesA.statusCode, 200);
    assert.equal(candlesA.json().source, 'USER_BROKER');

    // 8. Expiry -> Reconnect -> Disconnect -> Delete BYO app
    ctx.upstox.feeds[0].expire('TOKEN_EXPIRED_0330_IST');
    const reconnectUrlRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/broker/upstox/byo/connect-url',
      headers: authA,
    });
    assert.equal(reconnectUrlRes.statusCode, 200);
    const reconnectCb = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/broker/upstox/callback?code=auth-code-reconnect&state=${encodeURIComponent(reconnectUrlRes.json().state)}`,
    });
    assert.equal(reconnectCb.statusCode, 200);

    const discRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/broker/disconnect',
      headers: authA,
      payload: { broker: 'UPSTOX' },
    });
    assert.equal(discRes.statusCode, 200);

    const delByoRes = await ctx.app.inject({
      method: 'DELETE',
      url: '/api/v1/broker/upstox/byo',
      headers: authA,
    });
    assert.equal(delByoRes.statusCode, 200);
    assert.equal(delByoRes.json().deleted, true);

    const statusAfterDel = await ctx.app.inject({ method: 'GET', url: '/api/v1/broker/status', headers: authA });
    assert.equal(statusAfterDel.json().byoApps.length, 0);
  } finally {
    await ctx.restore();
  }
});

test('Partner allowlist permits owner email when BROKER_PARTNER_LOGIN_ENABLED=false', async () => {
  const ctx = await createByoTestApp({ partnerAllowlist: ['owner@sikhotrading.in'] });
  try {
    assert.equal(isPartnerLoginAllowedForUser(config.broker, 'owner@sikhotrading.in'), true);
    assert.equal(isPartnerLoginAllowedForUser(config.broker, 'other@example.com'), false);

    const loginOwner = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'owner@sikhotrading.in', password: 'StrongPassword123!', name: 'Owner' },
    });
    assert.equal(loginOwner.statusCode, 200);
    const tokenOwner = loginOwner.json().token as string;
    const cfgOwner = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/app-config',
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    assert.equal(cfgOwner.json().brokerPartnerLoginEnabled, true);

    const partnerRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/broker/upstox/connect-url',
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    assert.equal(partnerRes.statusCode, 200);
    assert.equal(partnerRes.json().authMode, 'PARTNER');
  } finally {
    await ctx.restore();
  }
});

test('AngelOne SmartAPI login + normalized quote/candle schema + no MPIN/TOTP leak', async () => {
  const { AngelOneProvider } = await import('./angelone-provider.js');
  const { MockFeed } = await import('./mock-broker.test-helper.js');
  const db = await createTestDatabase();
  const vault = new BrokerTokenVault({ keys: new Map([[1, TEST_VAULT_KEY]]) });
  const repository = new BrokerRepository(db);

  const feeds: InstanceType<typeof MockFeed>[] = [];
  const capturedPublicIps: string[] = [];
  const capturedPrivateKeys: string[] = [];
  const angel = new AngelOneProvider({
    clientPublicIp: '45.115.52.180',
    fetchImpl: (async (url: any, init?: any) => {
      const hdrs = (init?.headers || {}) as Record<string, string>;
      if (hdrs['X-ClientPublicIP']) capturedPublicIps.push(hdrs['X-ClientPublicIP']);
      if (hdrs['X-PrivateKey']) capturedPrivateKeys.push(hdrs['X-PrivateKey']);
      if (String(url).includes('loginByPassword')) {
        return new Response(
          JSON.stringify({ status: true, data: { jwtToken: 'ao-jwt-token-123456', feedToken: 'ao-feed-123', refreshToken: 'ao-ref-1' } }),
          { status: 200 }
        );
      }
      if (String(url).includes('getCandleData')) {
        return new Response(
          JSON.stringify({ status: true, data: [['2026-12-03T09:15:00+05:30', 2900, 2915, 2895, 2910, 5000]] }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ status: true }), { status: 200 });
    }) as any,
  });
  (angel as any).openFeed = async (_session: any, subs: string[]) => {
    const f = new MockFeed('ANGELONE', subs);
    feeds.push(f);
    return f;
  };

  const providers = new Map<BrokerId, any>([['ANGELONE', angel]]);
  const feedManager = new UserFeedManager({ repository, vault, providers, maxSessions: 10 });
  const runtime: BrokerRuntime = {
    enabled: true,
    repository,
    vault,
    feedManager,
    providers,
    enabledBrokers: ['ANGELONE'],
    byoEnabledBrokers: ['ANGELONE'],
    partnerEnabledBrokers: [],
  };

  const built = await buildServer(db, 'DEMO', { brokerRuntime: runtime });
  try {
    const loginRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/dev-login',
      payload: { userId: 'ao-user-1', name: 'Angel User' },
    });
    const auth = { authorization: `Bearer ${loginRes.json().token}` };

    const aoLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/angelone/smartapi/login',
      headers: auth,
      payload: { apiKey: 'ao-api-key-1', clientCode: 'A12345', mpin: '9876', totp: '123456' },
    });
    assert.equal(aoLogin.statusCode, 200);
    assert.equal(aoLogin.json().broker, 'ANGELONE');
    assert.ok(!aoLogin.body.includes('9876'), 'MPIN must never appear in response');
    assert.ok(!aoLogin.body.includes('123456'), 'TOTP must never appear in response');

    const modeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/data-mode',
      headers: auth,
      payload: { mode: 'LIVE_BROKER', broker: 'ANGELONE' },
    });
    assert.equal(modeRes.statusCode, 200);
    assert.equal(modeRes.json().broker, 'ANGELONE');

    await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/subscribe',
      headers: auth,
      payload: { globalIds: ['NSE:RELIANCE:2885'] },
    });
    feeds[0].emitTick('NSE:RELIANCE:2885', 2925.5);

    const qRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/quote?globalId=NSE:RELIANCE:2885',
      headers: auth,
    });
    assert.equal(qRes.statusCode, 200);
    assert.equal(qRes.json().normalized.symbol, 'RELIANCE');
    assert.equal(qRes.json().normalized.exchange, 'NSE');
    assert.equal(qRes.json().normalized.ltp, 2925.5);

    const cRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/candles?globalId=NSE:RELIANCE:2885&timeframe=5m',
      headers: auth,
    });
    assert.equal(cRes.statusCode, 200);
    assert.equal(cRes.json().normalized[0].source, 'angelone');
    assert.equal(cRes.json().normalized[0].close, 2910);
    assert.ok(capturedPublicIps.every((ip) => ip === '45.115.52.180'), 'X-ClientPublicIP must use configured 45.115.52.180');
    assert.equal(capturedPrivateKeys[0], 'ao-api-key-1');

    // Verify partner default Angel One key fallback + redirectUri when partnerLoginEnabled=true
    const prevPartner = config.broker.partnerLoginEnabled;
    const prevAoAppId = config.broker.angelone.appId;
    const prevAoRedirect = config.broker.angelone.redirectUri;
    config.broker.partnerLoginEnabled = true;
    config.broker.angelone.appId = 'o4csdhXY';
    config.broker.angelone.redirectUri = 'https://sikho-trading-api.onrender.com/api/v1/broker/angelone/callback';
    try {
      const appCfg = await built.app.inject({ method: 'GET', url: '/api/v1/app-config', headers: auth });
      const aoEntry = appCfg.json().brokers.find((b: any) => b.id === 'angelone');
      assert.equal(aoEntry.partnerEnabled, true);
      assert.equal(aoEntry.redirectUri, 'https://sikho-trading-api.onrender.com/api/v1/broker/angelone/callback');

      const login2 = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/dev-login',
        payload: { userId: 'ao-user-2', name: 'Angel User 2' },
      });
      const auth2 = { authorization: `Bearer ${login2.json().token}` };
      const aoDefaultLogin = await built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/angelone/smartapi/login',
        headers: auth2,
        payload: { clientCode: 'B99999', mpin: '4321', totp: '654321' },
      });
      assert.equal(aoDefaultLogin.statusCode, 200);
      assert.equal(capturedPrivateKeys[capturedPrivateKeys.length - 1], 'o4csdhXY');
    } finally {
      config.broker.partnerLoginEnabled = prevPartner;
      config.broker.angelone.appId = prevAoAppId;
      config.broker.angelone.redirectUri = prevAoRedirect;
    }
  } finally {
    await built.app.close();
  }
});

test('validateUpstoxEnv supports UPSTOX_ANALYTICS_TOKEN primary and UPSTOX_ACCESS_TOKEN fallback', () => {
  const both = validateUpstoxEnv({
    analyticsToken: 'eyJhbGciOiJIUzI1NiJ9.real_analytics.sig',
    accessToken: 'eyJhbGciOiJIUzI1NiJ9.real_access.sig',
  });
  assert.equal(both.isFullyValid, true);
  assert.equal(both.tokenSource, 'ANALYTICS_TOKEN');

  const accessFallback = validateUpstoxEnv({
    analyticsToken: 'your_upstox_analytics_token_here',
    accessToken: 'eyJhbGciOiJIUzI1NiJ9.real_access_only.sig',
  });
  assert.equal(accessFallback.isFullyValid, true);
  assert.equal(accessFallback.tokenSource, 'ACCESS_TOKEN');

  const invalidBoth = validateUpstoxEnv({
    analyticsToken: 'your_upstox_analytics_token_here',
    accessToken: 'your_upstox_access_token_here',
  });
  assert.equal(invalidBoth.isFullyValid, false);
  assert.equal(invalidBoth.tokenSource, 'NONE');
  assert.deepEqual(invalidBoth.placeholderVars, ['UPSTOX_ANALYTICS_TOKEN', 'UPSTOX_ACCESS_TOKEN']);
});

test('Multi-user concurrent connections, broker switching, expiry, and token-connect stay strictly userId-isolated', async () => {
  class MultiTokenMockProvider extends MockBrokerProvider {
    private readonly acceptedTokens: Set<string>;
    constructor(broker: BrokerId, issuedToken: string, acceptedTokens: string[]) {
      super({
        broker,
        issuedToken,
        expectedToken: issuedToken,
        historical: [{ time: 1700000000, open: 2950, high: 2965, low: 2948, close: 2960, volume: 1200 }],
      });
      this.acceptedTokens = new Set([issuedToken, ...acceptedTokens]);
    }
    override async validateToken(accessToken: string) {
      if (!this.acceptedTokens.has(accessToken)) return { valid: false, reason: 'UNAUTHORIZED' };
      return { valid: true, brokerUserId: `broker-user-${this.broker}` };
    }
    override async openFeed(session: any, subscriptions: string[]) {
      if (!this.acceptedTokens.has(session.accessToken)) {
        const err: any = new Error('UNAUTHORIZED');
        err.status = 401;
        throw err;
      }
      const { MockFeed } = await import('./mock-broker.test-helper.js');
      const feed = new MockFeed(this.broker, subscriptions);
      (feed as any).ownerUserId = session.userId;
      this.feeds.push(feed);
      return feed;
    }
  }

  const secretTokenB = 'fyers-personal-token-userB-secret-999';
  const secretTokenAFyers = 'fyers-personal-token-userA-secret-888';
  const renewedUpstoxA = 'upstox-personal-token-userA-renewed-777';

  const db = await createTestDatabase();
  const vault = new BrokerTokenVault({ keys: new Map([[1, TEST_VAULT_KEY]]) });
  const repository = new BrokerRepository(db);
  const upstox = new MultiTokenMockProvider('UPSTOX', 'upstox-oauth-token-userA-111', [renewedUpstoxA]);
  const fyers = new MultiTokenMockProvider('FYERS', 'fyers-oauth-token-default-222', [
    secretTokenB,
    secretTokenAFyers,
  ]);
  const providers = new Map<BrokerId, any>([
    ['UPSTOX', upstox],
    ['FYERS', fyers],
  ]);
  const feedManager = new UserFeedManager({ repository, vault, providers, maxSessions: 10 });
  const runtime: BrokerRuntime = {
    enabled: true,
    repository,
    vault,
    feedManager,
    providers,
    enabledBrokers: ['UPSTOX', 'FYERS'],
    byoEnabledBrokers: ['UPSTOX', 'FYERS'],
    partnerEnabledBrokers: ['UPSTOX', 'FYERS'],
  };

  const prevPartner = config.broker.partnerLoginEnabled;
  config.broker.partnerLoginEnabled = true;

  const built = await buildServer(db, 'DEMO', { brokerRuntime: runtime });
  try {
    const loginA = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/dev-login',
      payload: { userId: 'multi-user-a', name: 'Multi User A' },
    });
    const loginB = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/dev-login',
      payload: { userId: 'multi-user-b', name: 'Multi User B' },
    });
    const authA = { authorization: `Bearer ${loginA.json().token}` };
    const authB = { authorization: `Bearer ${loginB.json().token}` };

    // 1. User A connects Upstox via Partner OAuth; User B connects FYERS via personal token-connect
    const urlA = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/upstox/connect-url',
      headers: authA,
    });
    assert.equal(urlA.statusCode, 200);
    const cbA = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/upstox/callback?code=upstox-code-userA&state=${encodeURIComponent(urlA.json().state)}`,
    });
    assert.equal(cbA.statusCode, 200);

    // Invalid personal token is cleanly rejected with 401
    const badTok = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/fyers/token-connect',
      headers: authB,
      payload: { accessToken: 'invalid-personal-token-rejected-000' },
    });
    assert.equal(badTok.statusCode, 401);

    const tokB = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/fyers/token-connect',
      headers: authB,
      payload: { accessToken: secretTokenB },
    });
    assert.equal(tokB.statusCode, 200);
    assert.equal(tokB.json().broker, 'FYERS');
    assert.ok(!tokB.body.includes(secretTokenB), 'Personal access token must never echo in response');

    // 2. Both open LIVE_BROKER sessions and subscribe to NSE:RELIANCE:2885
    assert.equal(
      (await built.app.inject({ method: 'POST', url: '/api/v1/data-mode', headers: authA, payload: { mode: 'LIVE_BROKER', broker: 'UPSTOX' } })).statusCode,
      200
    );
    assert.equal(
      (await built.app.inject({ method: 'POST', url: '/api/v1/data-mode', headers: authB, payload: { mode: 'LIVE_BROKER', broker: 'FYERS' } })).statusCode,
      200
    );
    await built.app.inject({ method: 'POST', url: '/api/v1/broker/subscribe', headers: authA, payload: { globalIds: ['NSE:RELIANCE:2885'] } });
    await built.app.inject({ method: 'POST', url: '/api/v1/broker/subscribe', headers: authB, payload: { globalIds: ['NSE:RELIANCE:2885'] } });

    upstox.feeds[0].emitTick('NSE:RELIANCE:2885', 2960.25);
    fyers.feeds[0].emitTick('NSE:RELIANCE:2885', 2961.75);

    const qA1 = await built.app.inject({ method: 'GET', url: '/api/v1/broker/quote?globalId=NSE:RELIANCE:2885', headers: authA });
    const qB1 = await built.app.inject({ method: 'GET', url: '/api/v1/broker/quote?globalId=NSE:RELIANCE:2885', headers: authB });
    assert.equal(qA1.json().quote.ltp, 2960.25);
    assert.equal(qA1.json().normalized.source, 'upstox');
    assert.equal(qB1.json().quote.ltp, 2961.75);
    assert.equal(qB1.json().normalized.source, 'fyers');

    // 3. User A connects FYERS too: old Upstox feed for User A closes cleanly; User B's FYERS feed stays untouched!
    const tokAFyers = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/fyers/token-connect',
      headers: authA,
      payload: { accessToken: secretTokenAFyers },
    });
    assert.equal(tokAFyers.statusCode, 200);
    assert.equal(upstox.feeds[0].closed, true, 'User A prior Upstox socket must close when connecting new broker');
    assert.equal(fyers.feeds[0].closed, false, 'User B socket must remain open and unaffected');

    // User A switches data-mode to FYERS, then switches BACK to UPSTOX (deterministic preferredBroker selection!)
    const swFyers = await built.app.inject({
      method: 'POST',
      url: '/api/v1/data-mode',
      headers: authA,
      payload: { mode: 'LIVE_BROKER', broker: 'FYERS' },
    });
    assert.equal(swFyers.json().session.broker, 'FYERS');

    const swUpstox = await built.app.inject({
      method: 'POST',
      url: '/api/v1/data-mode',
      headers: authA,
      payload: { mode: 'LIVE_BROKER', broker: 'UPSTOX' },
    });
    assert.equal(swUpstox.json().session.broker, 'UPSTOX');
    assert.equal(fyers.feeds[1].closed, true, 'User A FYERS feed closed cleanly on switch back to UPSTOX');
    assert.equal(fyers.feeds[0].closed, false, 'User B FYERS feed still unaffected');

    // Candles for User A come from UPSTOX (matching active session), not FYERS
    const cA = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/candles?globalId=NSE:RELIANCE:2885&timeframe=5m',
      headers: authA,
    });
    assert.equal(cA.statusCode, 200);
    assert.equal(cA.json().normalized[0].source, 'upstox');

    // 4. Expire User A's Upstox feed -> User A transitions to IDLE/EXPIRED while User B remains LIVE
    upstox.feeds[1].expire('DAILY_0330_EXPIRY');
    await new Promise((r) => setTimeout(r, 20));
    const statusB = await built.app.inject({ method: 'GET', url: '/api/v1/broker/status', headers: authB });
    assert.equal(statusB.json().session.state, 'LIVE');

    // User A reconnects Upstox cleanly via personal token-connect
    const reconA = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/upstox/token-connect',
      headers: authA,
      payload: { accessToken: renewedUpstoxA },
    });
    assert.equal(reconA.statusCode, 200);
    assert.equal(reconA.json().connection.status, 'ACTIVE');
    assert.ok(typeof reconA.json().connection.expiresAt === 'number' && reconA.json().connection.expiresAt > Date.now());
  } finally {
    config.broker.partnerLoginEnabled = prevPartner;
    await built.app.close();
  }
});
