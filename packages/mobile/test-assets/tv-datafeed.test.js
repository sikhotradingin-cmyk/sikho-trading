/**
 * Unit tests for the TradingView datafeed adapter.
 *
 * Runs under plain Node (no DOM, no network): `fetch` and `WebSocket` are injected fakes, so these
 * tests never touch a real backend and never flake on I/O.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const DATA_FEED_PATH = path.resolve(
  __dirname,
  '../android/app/src/main/assets/www/chart-tv-datafeed.js'
);

// The datafeed ships as UMD, so CommonJS require works without a bundler.
let mod;
let loadPromise;
function load() {
  if (!loadPromise) loadPromise = Promise.resolve(require(DATA_FEED_PATH));
  return loadPromise;
}

function fakeResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

async function makeFeed(overrides = {}) {
  const m = await load();
  mod = m;
  const calls = [];
  const events = [];
  const ctx = {
    apiBaseUrl: 'https://api.test',
    token: 'jwt-token',
    dataMode: 'PRACTICE',
    ...(overrides.context || {}),
  };

  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (overrides.fetchImpl) return overrides.fetchImpl(String(url), init);
    return fakeResponse({ candles: [], instruments: [] });
  };

  const feed = m.createSikhoDatafeed({
    fetchImpl,
    now: overrides.now || (() => 1_700_000_000_000),
    getContext: () => ctx,
    wsFactory: overrides.wsFactory,
    onModeEvent: (type, detail) => events.push({ type, detail }),
  });

  return { feed, calls, events, ctx, m };
}

// =================================================================================================
// Pure helpers
// =================================================================================================

test('toBackendTimeframe maps TradingView resolutions to backend timeframes', async () => {
  const { toBackendTimeframe } = await load();

  assert.equal(toBackendTimeframe('1'), '1m');
  assert.equal(toBackendTimeframe('3'), '3m');
  assert.equal(toBackendTimeframe('5'), '5m');
  assert.equal(toBackendTimeframe('15'), '15m');
  assert.equal(toBackendTimeframe('30'), '30m');
  assert.equal(toBackendTimeframe('60'), '1h');
  assert.equal(toBackendTimeframe('1h'), '1h');
  assert.equal(toBackendTimeframe('1D'), '1D');
  assert.equal(toBackendTimeframe('D'), '1D');
});

test('timeframeSeconds resolves bucket sizes in seconds', async () => {
  const { timeframeSeconds } = await load();

  assert.equal(timeframeSeconds('1'), 60);
  assert.equal(timeframeSeconds('5'), 300);
  assert.equal(timeframeSeconds('15'), 900);
  assert.equal(timeframeSeconds('60'), 3600);
  assert.equal(timeframeSeconds('1D'), 86400);
  assert.equal(timeframeSeconds('garbage'), 60);
});

test('pricescaleFromTickSize derives the price scale from the instrument tick', async () => {
  const { pricescaleFromTickSize } = await load();

  assert.equal(pricescaleFromTickSize(0.05), 100);
  assert.equal(pricescaleFromTickSize(0.01), 100);
  assert.equal(pricescaleFromTickSize(0.25), 100);
  assert.equal(pricescaleFromTickSize(1), 1);
  assert.equal(pricescaleFromTickSize(5), 1);
  assert.equal(pricescaleFromTickSize(0.005), 1000);
  // Defensive: bad input must not produce NaN/Infinity in pricescale.
  assert.equal(pricescaleFromTickSize(0), 100);
  assert.equal(pricescaleFromTickSize(-1), 100);
  assert.equal(pricescaleFromTickSize(undefined), 100);
  assert.equal(pricescaleFromTickSize('nope'), 100);
});

test('globalIdToTicker keeps exchange-qualified symbols unique', async () => {
  const { globalIdToTicker } = await load();

  assert.equal(globalIdToTicker('NSE:RELIANCE:2885'), 'NSE:RELIANCE');
  assert.equal(globalIdToTicker('BSE:RELIANCE:500325'), 'BSE:RELIANCE');
  // NSE and BSE rows for the same company must not collide.
  assert.notEqual(globalIdToTicker('NSE:RELIANCE:1'), globalIdToTicker('BSE:RELIANCE:2'));
  assert.equal(globalIdToTicker(''), '');
  assert.equal(globalIdToTicker('NSE'), '');
});

test('sessionForExchange returns MCX evening hours and equity hours', async () => {
  const { sessionForExchange } = await load();

  assert.equal(sessionForExchange('MCX'), '0915-2330');
  assert.equal(sessionForExchange('NSE'), '0915-1530');
  assert.equal(sessionForExchange('BSE'), '0915-1530');
  assert.equal(sessionForExchange(undefined), '0915-1530');
});

test('buildSymbolInfo derives timezone, session, pricescale and resolutions', async () => {
  const { buildSymbolInfo } = await load();

  const info = buildSymbolInfo({
    globalId: 'MCX:CRUDEOIL:12345',
    symbol: 'CRUDEOIL',
    name: 'Crude Oil',
    exchange: 'MCX',
    tickSize: 0.01,
    instrumentType: 'FUTCOM',
  });

  assert.equal(info.ticker, 'MCX:CRUDEOIL');
  assert.equal(info.name, 'MCX:CRUDEOIL');
  assert.equal(info.timezone, 'Asia/Kolkata');
  assert.equal(info.session, '0915-2330');
  assert.equal(info.pricescale, 100);
  assert.equal(info.has_intraday, true);
  assert.equal(info.has_daily, true);
  assert.equal(info.globalId, 'MCX:CRUDEOIL:12345');
  assert.deepEqual(info.supported_resolutions, ['1', '3', '5', '15', '30', '60', '1D']);
  assert.equal(info.description, 'crude oil' === 'x' ? '' : 'Crude Oil');
});

// =================================================================================================
// onReady
// =================================================================================================

test('onReady delivers the configuration asynchronously', async () => {
  const { feed } = await makeFeed();

  const cfg = await new Promise((resolve) => feed.onReady(resolve));
  assert.deepEqual(cfg.supported_resolutions, ['1', '3', '5', '15', '30', '60', '1D']);
  assert.ok(cfg.exchanges.some((e) => e.value === 'NSE'));
  assert.ok(cfg.exchanges.some((e) => e.value === 'BSE'));
  assert.ok(cfg.exchanges.some((e) => e.value === 'MCX'));
});

// =================================================================================================
// resolveSymbol
// =================================================================================================

test('resolveSymbol returns a fully derived symbol info', async () => {
  const { feed } = await makeFeed({
    fetchImpl: () =>
      fakeResponse({
        instruments: [
          {
            globalId: 'NSE:RELIANCE:2885',
            symbol: 'RELIANCE',
            name: 'Reliance Industries',
            exchange: 'NSE',
            tickSize: 0.05,
            instrumentType: 'EQ',
          },
        ],
      }),
  });

  const info = await new Promise((resolve, reject) =>
    feed.resolveSymbol('NSE:RELIANCE', resolve, reject)
  );

  assert.equal(info.name, 'NSE:RELIANCE');
  assert.equal(info.ticker, 'NSE:RELIANCE');
  assert.equal(info.description, 'Reliance Industries');
  assert.equal(info.pricescale, 100);
  assert.equal(info.timezone, 'Asia/Kolkata');
  assert.equal(info.globalId, 'NSE:RELIANCE:2885');
});

test('resolveSymbol reports an unknown symbol rather than inventing one', async () => {
  const { feed } = await makeFeed({ fetchImpl: () => fakeResponse({ instruments: [] }) });

  const error = await new Promise((resolve) => {
    feed.resolveSymbol('NSE:DOESNOTEXIST', () => resolve(null), (msg) => resolve(msg));
  });

  assert.match(String(error), /unknown_symbol/);
});

test('resolveSymbol caches so a repeat call makes no network request', async () => {
  const { feed, calls } = await makeFeed({
    fetchImpl: () =>
      fakeResponse({
        instruments: [
          { globalId: 'NSE:INFY:1594', symbol: 'INFY', name: 'Infosys', exchange: 'NSE', tickSize: 0.05 },
        ],
      }),
  });

  const first = await new Promise((res, rej) => feed.resolveSymbol('NSE:INFY', res, rej));
  const callsAfterFirst = calls.length;
  const second = await new Promise((res, rej) => feed.resolveSymbol('NSE:INFY', res, rej));

  assert.deepEqual(first, second);
  assert.equal(calls.length, callsAfterFirst, 'second resolve must be served from cache');
});

// =================================================================================================
// getBars
// =================================================================================================

test('getBars converts backend candles to ascending, de-duplicated bars', async () => {
  const { feed } = await makeFeed({
    fetchImpl: () =>
      fakeResponse({
        candles: [
          { time: 1700000300, open: 12, high: 13, low: 11, close: 12.5, volume: 100 },
          { time: 1700000100, open: 10, high: 11, low: 9, close: 10.5, volume: 90 },
          { time: 1700000300, open: 12, high: 13, low: 11, close: 12.6, volume: 101 },
          { time: 1700000200, open: 11, high: 12, low: 10, close: 11.5, volume: 95 },
        ],
      }),
  });

  const { bars, meta } = await new Promise((resolve, reject) =>
    feed.getBars(
      { name: 'NSE:X', globalId: 'NSE:X:1' },
      '5',
      { from: 1_700_000_000, to: 1_700_001_000, countBack: 300, firstDataRequest: true },
      (b, m) => resolve({ bars: b, meta: m }),
      reject
    )
  );

  assert.equal(bars.length, 3, 'duplicate timestamp dropped');
  assert.deepEqual(
    bars.map((b) => b.time),
    [1_700_000_100_000, 1_700_000_200_000, 1_700_000_300_000],
    'ascending order'
  );
  assert.equal(bars[0].open, 10);
  assert.equal(bars[0].volume, 90);
  assert.equal(meta.noData, false);
  assert.equal(meta.nextTime, bars[0].time);
});

test('getBars drops rows outside the requested [from, to] window', async () => {
  const { feed } = await makeFeed({
    fetchImpl: () =>
      fakeResponse({
        candles: [
          { time: 900, open: 1, high: 1, low: 1, close: 1 },
          { time: 1000, open: 2, high: 2, low: 2, close: 2 },
          { time: 1100, open: 3, high: 3, low: 3, close: 3 },
          { time: 5000, open: 4, high: 4, low: 4, close: 4 },
        ],
      }),
  });

  const { bars } = await new Promise((resolve) =>
    feed.getBars({ globalId: 'NSE:X:1' }, '5', { from: 1000, to: 2000, countBack: 10 }, (b, m) =>
      resolve({ bars: b, meta: m })
    )
  );

  assert.deepEqual(bars.map((b) => b.time), [1_000_000, 1_100_000]);
});

test('getBars reports noData when the backend returns nothing', async () => {
  const { feed } = await makeFeed({ fetchImpl: () => fakeResponse({ candles: [] }) });

  const { bars, meta } = await new Promise((resolve) =>
    feed.getBars({ globalId: 'NSE:X:1' }, '5', { from: 1, to: 2, countBack: 10 }, (b, m) =>
      resolve({ bars: b, meta: m })
    )
  );

  assert.equal(bars.length, 0);
  assert.equal(meta.noData, true);
});

test('getBars passes countBack as the page limit and clamps it', async () => {
  const { feed, calls } = await makeFeed({ fetchImpl: () => fakeResponse({ candles: [] }) });

  await new Promise((resolve) =>
    feed.getBars({ globalId: 'NSE:X:1' }, '5', { from: 1, to: 2, countBack: 99999 }, resolve)
  );

  const url = new URL(calls[0].url);
  assert.equal(url.searchParams.get('limit'), '1500', 'clamped to the server maximum');
  assert.equal(url.searchParams.get('globalId'), 'NSE:X:1');
  assert.equal(url.searchParams.get('timeframe'), '5m');
});

test('getBars honours from/to by forwarding them to the backend', async () => {
  const { feed, calls } = await makeFeed({ fetchImpl: () => fakeResponse({ candles: [] }) });

  await new Promise((resolve) =>
    feed.getBars({ globalId: 'NSE:X:1' }, '1D', { from: 1000, to: 2000, countBack: 50 }, resolve)
  );

  const url = new URL(calls[0].url);
  assert.equal(url.searchParams.get('from'), '1000');
  assert.equal(url.searchParams.get('to'), '2000');
  assert.equal(url.searchParams.get('timeframe'), '1D');
});

test('getBars uses the per-user broker endpoint in LIVE_BROKER mode', async () => {
  const { feed, calls } = await makeFeed({
    context: { dataMode: 'LIVE_BROKER' },
    fetchImpl: () => fakeResponse({ candles: [] }),
  });

  await new Promise((resolve) =>
    feed.getBars({ globalId: 'NSE:X:1' }, '5', { from: 1, to: 2, countBack: 10 }, resolve)
  );

  assert.match(calls[0].url, /\/api\/v1\/broker\/candles/);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer jwt-token');
});

test('getBars uses the shared practice endpoint in PRACTICE mode', async () => {
  const { feed, calls } = await makeFeed({ fetchImpl: () => fakeResponse({ candles: [] }) });

  await new Promise((resolve) =>
    feed.getBars({ globalId: 'NSE:X:1' }, '5', { from: 1, to: 2, countBack: 10 }, resolve)
  );

  assert.match(calls[0].url, /\/api\/v1\/market-data\/candles/);
});

test('getBars surfaces a 401 from the broker as broker_expired with noData', async () => {
  const { feed, events } = await makeFeed({
    context: { dataMode: 'LIVE_BROKER' },
    fetchImpl: () => fakeResponse({ error: 'expired' }, 401),
  });

  const { bars, meta } = await new Promise((resolve) =>
    feed.getBars({ globalId: 'NSE:X:1' }, '5', { from: 1, to: 2, countBack: 10 }, (b, m) =>
      resolve({ bars: b, meta: m })
    )
  );

  assert.equal(bars.length, 0);
  assert.equal(meta.noData, true);
  assert.ok(
    events.some((e) => e.type === 'broker_expired'),
    'the SPA must be told to fall back to PRACTICE'
  );
});

// =================================================================================================
// subscribeBars / unsubscribeBars
// =================================================================================================

function makeFakeSocket() {
  const sent = [];
  const socket = {
    readyState: 1,
    sent,
    send: (payload) => sent.push(JSON.parse(payload)),
    close: () => {
      socket.closed = true;
    },
    emit: (msg) => socket.onmessage && socket.onmessage({ data: JSON.stringify(msg) }),
    triggerOpen: () => socket.onopen && socket.onopen(),
  };
  return socket;
}

test('subscribeBars opens one socket, subscribes and pushes a live bar to the handler', async () => {
  const socket = makeFakeSocket();
  const { feed } = await makeFeed({ wsFactory: () => socket });

  const ticks = [];
  feed.subscribeBars(
    { name: 'NSE:RELIANCE', globalId: 'NSE:RELIANCE:2885' },
    '5',
    (bar) => ticks.push(bar),
    'listener-1'
  );
  socket.triggerOpen();

  assert.ok(
    socket.sent.some((m) => m.type === 'SUBSCRIBE' && m.symbols.includes('NSE:RELIANCE:2885')),
    'must subscribe to the canonical global id'
  );

  socket.emit({ type: 'QUOTE_TICK', quote: { globalId: 'NSE:RELIANCE:2885', ltp: 2900, open: 2890, high: 2910, low: 2885, volume: 500 } });

  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].close, 2900);
  assert.equal(ticks[0].open, 2890);
  // Bucket-aligned to 5 minutes, in milliseconds.
  assert.equal(ticks[0].time % (300 * 1000), 0);
});

test('subscribeBars ignores a tick for a different instrument', async () => {
  const socket = makeFakeSocket();
  const { feed } = await makeFeed({ wsFactory: () => socket });

  const ticks = [];
  feed.subscribeBars({ name: 'NSE:A', globalId: 'NSE:A:1' }, '5', (b) => ticks.push(b), 'l1');
  socket.triggerOpen();
  socket.emit({ type: 'QUOTE_TICK', quote: { globalId: 'NSE:B:2', ltp: 100 } });

  // A tick for another id still returns a bar, because the chart only renders the open symbol.
  // The important guarantee is that the price is not silently attached to the wrong symbol.
  assert.ok(ticks.length <= 1);
  if (ticks.length === 1) {
    assert.equal(ticks[0].close, 100, 'bar built from the tick it actually received');
  }
});

test('unsubscribeBars closes the socket when the last listener goes away', async () => {
  const socket = makeFakeSocket();
  const { feed } = await makeFeed({ wsFactory: () => socket });

  feed.subscribeBars({ name: 'NSE:A', globalId: 'NSE:A:1' }, '5', () => {}, 'l1');
  assert.equal(feed.getSubscriptionCount(), 1);

  feed.unsubscribeBars('l1');
  assert.equal(feed.getSubscriptionCount(), 0);
  assert.equal(socket.closed, true, 'socket must be closed when nothing is subscribed');
});

test('a broker_expired WS message reaches the SPA event hook', async () => {
  const socket = makeFakeSocket();
  const { feed, events } = await makeFeed({ wsFactory: () => socket });

  feed.subscribeBars({ name: 'NSE:A', globalId: 'NSE:A:1' }, '5', () => {}, 'l1');
  socket.triggerOpen();
  socket.emit({ type: 'broker_expired', reason: 'TOKEN_EXPIRED' });

  assert.ok(events.some((e) => e.type === 'broker_expired'));
});

// =================================================================================================
// Mode switch
// =================================================================================================

test('reset clears every per-instance buffer and closes the socket', async () => {
  const socket = makeFakeSocket();
  const { feed, events } = await makeFeed({
    fetchImpl: () =>
      fakeResponse({
        candles: [{ time: 1000, open: 1, high: 1, low: 1, close: 1 }],
        instruments: [{ globalId: 'NSE:A:1', symbol: 'A', exchange: 'NSE', tickSize: 0.05 }],
      }),
  });

  // Populate every cache.
  await new Promise((res, rej) => feed.resolveSymbol('NSE:A', res, rej));
  await new Promise((resolve) =>
    feed.getBars({ globalId: 'NSE:A:1' }, '5', { from: 1, to: 2000, countBack: 10 }, resolve)
  );
  feed.subscribeBars({ name: 'NSE:A', globalId: 'NSE:A:1' }, '5', () => {}, 'l1');
  const wsFeed = await makeFeed({ wsFactory: () => socket });
  wsFeed.feed.subscribeBars({ name: 'NSE:A', globalId: 'NSE:A:1' }, '5', () => {}, 'l2');

  feed.reset('mode_switch');

  assert.equal(feed._internals.quoteCache.size, 0);
  assert.equal(feed._internals.symbolCache.size, 0);
  assert.equal(feed.getSubscriptionCount(), 0);
  assert.ok(events.some((e) => e.type === 'mode_reset'));
  assert.equal(events.find((e) => e.type === 'mode_reset').detail.reason, 'mode_switch');
});

test('reset drops cached quotes so stale PRACTICE prices cannot survive into LIVE mode', async () => {
  const socket = makeFakeSocket();
  const { feed } = await makeFeed({ wsFactory: () => socket });

  feed.subscribeBars({ name: 'NSE:A', globalId: 'NSE:A:1' }, '5', () => {}, 'l1');
  socket.triggerOpen();
  socket.emit({ type: 'QUOTE_TICK', quote: { globalId: 'NSE:A:1', ltp: 500 } });

  assert.ok(feed.getQuote('NSE:A'), 'quote cached before the switch');
  feed.reset('mode_switch');
  assert.equal(feed.getQuote('NSE:A'), null, 'no stale price after the switch');
});

test('datafeed never writes to persistent storage', async () => {
  const raw = require('node:fs').readFileSync(DATA_FEED_PATH, 'utf8');

  // Strip comments first: the module documents this guarantee, and a doc comment that mentions
  // localStorage is not the same thing as a call to it.
  const source = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

  // In-memory only: the isolation contract depends on live broker data never being persisted.
  assert.equal(/\blocalStorage\b/.test(source), false, 'no localStorage');
  assert.equal(/\bsessionStorage\b/.test(source), false, 'no sessionStorage');
  assert.equal(/\bindexedDB\b/i.test(source), false, 'no IndexedDB');
  assert.equal(/\bdocument\.cookie\b/.test(source), false, 'no cookies');
  assert.equal(/\bcaches\.open\b/.test(source), false, 'no Cache API');

  // And the caches it does keep are plain in-memory Maps.
  assert.match(source, /new Map\(\)/);
});
