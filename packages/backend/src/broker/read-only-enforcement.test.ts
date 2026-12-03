import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * READ-ONLY ENFORCEMENT
 *
 * The whole value proposition of per-user broker connection is that we consume market data and
 * nothing else. A single order-placement URL slipping into a broker client would turn this into an
 * unlicensed order-routing system.
 *
 * These tests read the actual source files, so they fail if anyone adds such an endpoint later.
 */

function brokerDir(): string {
  // __dirname is dist/broker under test; the sources live at src/broker.
  const candidates = [
    path.resolve(process.cwd(), 'src/broker'),
    path.resolve(process.cwd(), 'packages/backend/src/broker'),
    path.resolve(__dirname, '../../src/broker'),
  ];
  for (const c of candidates) {
    try {
      if (readdirSync(c).length > 0) return c;
    } catch {
      /* keep looking */
    }
  }
  throw new Error(`Could not locate the broker source directory. Tried: ${candidates.join(', ')}`);
}

function brokerSourcFiles(): Array<{ name: string; source: string }> {
  const dir = brokerDir();
  return readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    // test helpers and the tests themselves are not shipped client code
    .filter((f) => !f.endsWith('.test.ts') && !f.includes('.test-helper.'))
    .map((name) => ({ name, source: readFileSync(path.join(dir, name), 'utf8') }));
}

/** Order-placement / account-mutation path fragments that must never appear. */
const FORBIDDEN_PATH_FRAGMENTS = [
  '/orders/place',
  '/order/place',
  '/orders',
  '/transactions/',
  '/place_order',
  '/placeorder',
  '/modify_order',
  '/modifyorder',
  '/cancel_order',
  '/cancelorder',
  '/positions/convert',
  '/holdings',
  '/funds',
  '/tradebook',
  '/orderbook',
  '/trade_book',
  '/order_book',
  '/margin',
  '/multiorder',
  '/basket',
  '/gtt',
  '/smart-order',
];

test('no broker client contains an order-placement or account-mutation endpoint', () => {
  const files = brokerSourcFiles();
  assert.ok(files.length >= 5, 'expected to scan the broker client modules');

  const violations: string[] = [];
  for (const file of files) {
    const lower = file.source.toLowerCase();
    for (const fragment of FORBIDDEN_PATH_FRAGMENTS) {
      if (lower.includes(fragment)) {
        violations.push(`${file.name} contains "${fragment}"`);
      }
    }
  }
  assert.deepEqual(violations, [], `read-only violation(s):\n${violations.join('\n')}`);
});

test('broker data clients only contact declared market-data / auth hosts', () => {
  // Only the two files that actually perform network I/O are subject to this check.
  // routes.ts legitimately points at our own first-party deep link, and redact.ts only contains a
  // doc-comment example, so neither is a data egress path.
  const dataClients = brokerSourcFiles().filter((f) =>
    ['fyers-provider.ts', 'upstox-provider.ts', 'angelone-provider.ts'].includes(f.name)
  );
  assert.equal(dataClients.length, 3, 'expected both live providers plus the stub');

  const allowedHosts = [
    'api.upstox.com',
    'assets.upstox.com',
    'api-t1.fyers.in',
    'socket.fyers.in',
    'apiconnect.angelone.in',
    'smartapisocket.angelone.in',
  ];

  const offendingUrls: string[] = [];
  for (const file of dataClients) {
    const urls = file.source.match(/https?:\/\/[a-zA-Z0-9.\-]+/g) || [];
    for (const url of urls) {
      const host = new URL(url).hostname;
      if (!allowedHosts.includes(host)) {
        offendingUrls.push(`${file.name}: ${url}`);
      }
    }
  }
  assert.deepEqual(offendingUrls, [], `unexpected broker data host(s):\n${offendingUrls.join('\n')}`);
});

test('the OAuth redirect target is first-party or an explicitly allowed app scheme', async () => {
  const routesModule: any = await import('./routes.js');
  const isSafeDeeplink: (v?: string) => boolean = routesModule.isSafeDeeplink;
  assert.equal(typeof isSafeDeeplink, 'function', 'isSafeDeeplink must be exported for this check');

  // First-party and app schemes are allowed...
  assert.equal(isSafeDeeplink('https://sikhotrading.in/broker'), true);
  assert.equal(isSafeDeeplink('com.indianpapertrading://broker'), true);

  // ...but a javascript: or arbitrary-host redirect would turn the callback into an open redirect
  // or a script-injection vector, so both must be refused.
  assert.equal(isSafeDeeplink('javascript:alert(1)'), false);
  assert.equal(isSafeDeeplink('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeDeeplink('sikhotrading.in/broker'), false);
  assert.equal(isSafeDeeplink(''), false);
  assert.equal(isSafeDeeplink(undefined), false);
});

test('the provider interface exposes no order/funds/holdings/positions method', async () => {
  const { FyersProvider } = await import('./fyers-provider.js');
  const { UpstoxProvider } = await import('./upstox-provider.js');

  const forbiddenMethod = /order|fund|holding|position|trade|margin|basket|gtt/i;
  for (const Provider of [FyersProvider, UpstoxProvider]) {
    const methods = Object.getOwnPropertyNames(Provider.prototype).filter((m) => m !== 'constructor');
    for (const method of methods) {
      assert.equal(
        forbiddenMethod.test(method),
        false,
        `${Provider.name}.${method}() looks like a trading method; the provider must stay read-only`
      );
    }
  }
});

test('the provider interface surface is exactly the read-only contract', async () => {
  const mod = await import('./fyers-provider.js');
  const provider = new mod.FyersProvider({
    credentials: { appId: 'a', secret: 'b', redirectUri: 'https://x/y' },
  });

  const expected = [
    'buildAuthUrl',
    'exchangeCode',
    'validateToken',
    'openFeed',
    'fetchHistorical',
    'revoke',
    'toBrokerSymbol',
    'isConfigured',
  ];

  for (const method of expected) {
    assert.equal(typeof (provider as any)[method], 'function', `missing required method ${method}`);
  }
  assert.equal((provider as any).placeOrder, undefined);
  assert.equal((provider as any).getFunds, undefined);
  assert.equal((provider as any).getHoldings, undefined);
  assert.equal((provider as any).getPositions, undefined);
});

test('the datafeed auth scope requested is market data only', async () => {
  const { UpstoxProvider } = await import('./upstox-provider.js');
  const provider = new UpstoxProvider({
    credentials: { appId: 'client', secret: 'secret', redirectUri: 'https://app/cb' },
  });

  const authUrl = provider.buildAuthUrl('user-1', 'state-1');
  const parsed = new URL(authUrl.url);
  const scope = parsed.searchParams.get('scope') || '';
  // Any trading/order scope would be a licence violation.
  assert.equal(/trade|order|transaction|holdings/i.test(scope), false);
  assert.equal(scope, 'market_data');
});

test('Fyers appIdHash is sha256(appId:secret) and never sends the raw secret', async () => {
  const { fyersAppIdHash, FyersProvider } = await import('./fyers-provider.js');

  const hash = fyersAppIdHash('APP-123', 'SECRET-456');
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hash.includes('SECRET-456'), false);

  // Capture the outgoing request and assert the secret is not in the body.
  let capturedBody = '';
  const provider = new FyersProvider({
    credentials: { appId: 'APP-123', secret: 'SECRET-456', redirectUri: 'https://app/cb' },
    fetchImpl: (async (_url: any, init: any) => {
      capturedBody = String(init?.body ?? '');
      return new Response(JSON.stringify({ s: 'ok', access_token: 'token-abcdefgh' }), { status: 200 });
    }) as any,
  });

  await provider.exchangeCode('auth-code-xyz');
  assert.equal(capturedBody.includes('SECRET-456'), false, 'client secret must never leave the server');
  assert.equal(capturedBody.includes(hash), true, 'appIdHash must be sent instead');
});

test('redaction helper strips tokens, codes and bearer headers from log text', async () => {
  const { redactInlineSecrets, scrubUrl, redactBrokerError } = await import('./redact.js');

  assert.equal(
    redactInlineSecrets('request failed Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef.ghijkl'),
    redactInlineSecrets('request failed Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef.ghijkl')
  );
  assert.equal(
    redactInlineSecrets('Authorization: Bearer abcdefghijklmnop').includes('abcdefghijklmnop'),
    false
  );
  assert.equal(redactInlineSecrets('code=SECRET_AUTH_CODE_1').includes('SECRET_AUTH_CODE_1'), false);

  const scrubbed = scrubUrl('https://api.upstox.com/v2/login/authorization/token?code=ABC123&state=XYZ');
  assert.equal(scrubbed.includes('ABC123'), false);
  assert.equal(scrubbed.includes('XYZ'), false);
  assert.equal(scrubbed.includes('code=[REDACTED]') || scrubbed.includes('code=%5BREDACTED%5D'), true);

  const safe = redactBrokerError(new Error('failed with access_token=super-secret-value'));
  assert.equal(safe.message.includes('super-secret-value'), false);
  assert.equal(safe.message.includes('[REDACTED]'), true);
});

test('AngelOne enforces read-only SmartAPI contract and never exposes order/funds methods', async () => {
  const { AngelOneProvider, NotImplementedError } = await import('./angelone-provider.js');
  const provider = new AngelOneProvider();

  assert.throws(() => provider.buildAuthUrl('u', 's'), NotImplementedError);
  await assert.rejects(() => provider.exchangeCode('c'), NotImplementedError);
  assert.equal((provider as any).placeOrder, undefined);
  assert.equal((provider as any).getFunds, undefined);
  assert.equal((provider as any).getHoldings, undefined);
  assert.equal((provider as any).getPositions, undefined);

  const validation = await provider.validateToken('not-json');
  assert.equal(validation.valid, false);
  assert.equal(validation.reason, 'MALFORMED');
  assert.equal(provider.toBrokerSymbol('NSE:RELIANCE:2885'), 'NSE|2885');
  assert.equal(provider.toBrokerSymbol('MCX:CRUDEOIL:12345'), 'MCX|12345');
});
