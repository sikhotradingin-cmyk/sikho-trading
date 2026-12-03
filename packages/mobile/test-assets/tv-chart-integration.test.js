'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WWW_DIR = path.resolve(__dirname, '../android/app/src/main/assets/www');
const ROOT_DIR = path.resolve(__dirname, '../../..');

const df = require(path.join(WWW_DIR, 'chart-tv-datafeed.js'));

function loadTvChartInVm(extra = {}) {
  const src = fs.readFileSync(path.join(WWW_DIR, 'chart-tv.js'), 'utf8');
  const ctx = vm.createContext({
    window: {},
    document: { getElementById: () => null },
    TradingView: {},
    Promise,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    Math,
    ...extra,
  });
  ctx.window = ctx;
  vm.runInContext(src, ctx);
  return ctx.SikhoTvChart;
}

// =================================================================================================
// 1. DATAFEED UNIT TESTS: onReady, resolveSymbol, getBars, mode switch reset, subscribe/unsubscribe
// =================================================================================================

test('Datafeed onReady exposes NSE/BSE/MCX exchanges and supported resolutions', (_, done) => {
  const feed = df.createSikhoDatafeed({
    fetchImpl: async () => new Response('{}'),
    getContext: () => ({ apiBaseUrl: 'https://api.test', token: 'jwt', dataMode: 'PRACTICE' }),
  });
  feed.onReady((cfg) => {
    assert.deepEqual(cfg.supported_resolutions, ['1', '3', '5', '15', '30', '60', '1D']);
    assert.deepEqual(cfg.exchanges.map((e) => e.value), ['NSE', 'BSE', 'MCX']);
    assert.deepEqual(cfg.currency_codes, ['INR']);
    done();
  });
});

test('Datafeed resolveSymbol derives Asia/Kolkata timezone, sessions, and exact pricescale from tickSize', async () => {
  const instruments = [
    { globalId: 'NSE:RELIANCE:2885', exchange: 'NSE', symbol: 'RELIANCE', name: 'Reliance', tickSize: 0.05, instrumentType: 'EQUITY_STOCK' },
    { globalId: 'BSE:SENSEX:99919000', exchange: 'BSE', symbol: 'SENSEX', name: 'SENSEX', tickSize: 0.01, instrumentType: 'INDEX_SPOT' },
    { globalId: 'MCX:GOLD25FEBFUT:43001', exchange: 'MCX', symbol: 'GOLD25FEBFUT', name: 'GOLD FUT', tickSize: 1, instrumentType: 'FUTCOM' },
  ];
  const feed = df.createSikhoDatafeed({
    fetchImpl: async () => new Response(JSON.stringify({ instruments }), { status: 200 }),
    getContext: () => ({ apiBaseUrl: 'https://api.test', token: 'jwt', dataMode: 'PRACTICE' }),
  });

  const nse = await new Promise((res, rej) => feed.resolveSymbol('NSE:RELIANCE', res, rej));
  assert.equal(nse.timezone, 'Asia/Kolkata');
  assert.equal(nse.session, '0915-1530');
  assert.equal(nse.pricescale, 100);
  assert.equal(nse.has_intraday, true);
  assert.equal(nse.globalId, 'NSE:RELIANCE:2885');
  assert.deepEqual(nse.supported_resolutions, ['1', '3', '5', '15', '30', '60', '1D']);

  const mcx = await new Promise((res, rej) => feed.resolveSymbol('MCX:GOLD25FEBFUT', res, rej));
  assert.equal(mcx.session, '0915-2330');
  assert.equal(mcx.pricescale, 1);
  assert.equal(df.pricescaleFromTickSize(0.005), 1000);
  assert.equal(df.pricescaleFromTickSize(0.25), 100);
});

test('Datafeed getBars switches endpoint by dataMode, passes from/to/countBack, and handles noData & 401', async () => {
  let mode = 'PRACTICE';
  const calls = [];
  let force401 = false;
  const expiredEvents = [];

  const feed = df.createSikhoDatafeed({
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (force401) return new Response('{}', { status: 401 });
      if (String(url).includes('from=999999')) {
        return new Response(JSON.stringify({ candles: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          candles: [
            { time: 1700000300, open: 100, high: 105, low: 99, close: 104, volume: 1000 },
            { time: 1700000000, open: 98, high: 101, low: 97, close: 100, volume: 800 },
          ],
        }),
        { status: 200 }
      );
    },
    getContext: () => ({ apiBaseUrl: 'https://api.test', token: 'jwt', dataMode: mode }),
    onModeEvent: (type, detail) => {
      if (type === 'broker_expired') expiredEvents.push(detail);
    },
  });

  const symbolInfo = { name: 'NSE:RELIANCE', globalId: 'NSE:RELIANCE:2885' };

  // PRACTICE -> /api/v1/market-data/candles, sorted ascending, ms timestamps
  const p1 = await new Promise((resolve) =>
    feed.getBars(symbolInfo, '5', { from: 1699999000, to: 1700001000, countBack: 50 }, (bars, meta) => resolve({ bars, meta }), () => {})
  );
  assert.ok(calls[0].includes('/api/v1/market-data/candles?'));
  assert.ok(calls[0].includes('limit=50'));
  assert.equal(p1.meta.noData, false);
  assert.equal(p1.bars.length, 2);
  assert.equal(p1.bars[0].time, 1700000000000);
  assert.equal(p1.bars[1].time, 1700000300000);

  // Empty page -> noData: true
  const empty = await new Promise((resolve) =>
    feed.getBars(symbolInfo, '5', { from: 999999, to: 1000000, countBack: 10 }, (bars, meta) => resolve({ bars, meta }), () => {})
  );
  assert.equal(empty.meta.noData, true);
  assert.equal(empty.bars.length, 0);

  // LIVE_BROKER -> /api/v1/broker/candles
  mode = 'LIVE_BROKER';
  await new Promise((resolve) =>
    feed.getBars(symbolInfo, '1D', { from: 1699999000, to: 1700001000, countBack: 20 }, (bars, meta) => resolve({ bars, meta }), () => {})
  );
  assert.ok(calls[2].includes('/api/v1/broker/candles?'));
  assert.ok(calls[2].includes('timeframe=1D'));

  // 401 -> triggers broker_expired event and returns noData: true
  force401 = true;
  const expiredRes = await new Promise((resolve) =>
    feed.getBars(symbolInfo, '5', { from: 1699999000, to: 1700001000, countBack: 20 }, (bars, meta) => resolve({ bars, meta }), () => {})
  );
  assert.equal(expiredEvents.length, 1);
  assert.equal(expiredRes.meta.noData, true);
});

test('Datafeed subscribeBars handles WS QUOTE_TICK msg.data, filters other symbols, and resets cleanly on mode switch', () => {
  const sockets = [];
  const modeEvents = [];
  const fakeWsFactory = (url) => {
    const ws = {
      url,
      sent: [],
      closed: false,
      send(msg) { this.sent.push(JSON.parse(msg)); },
      close() { this.closed = true; },
    };
    sockets.push(ws);
    return ws;
  };

  const feed = df.createSikhoDatafeed({
    fetchImpl: async () => new Response('{}'),
    now: () => 1700000120000,
    getContext: () => ({ apiBaseUrl: 'https://api.test', token: 'jwt-123', dataMode: 'PRACTICE' }),
    wsFactory: fakeWsFactory,
    onModeEvent: (t, d) => modeEvents.push({ t, d }),
  });

  const ticks = [];
  let resetCalled = 0;
  const guid = feed.subscribeBars(
    { name: 'NSE:RELIANCE', globalId: 'NSE:RELIANCE:2885' },
    '5',
    (bar) => ticks.push(bar),
    'guid-1',
    () => { resetCalled++; }
  );

  assert.equal(sockets.length, 1);
  sockets[0].onopen();
  assert.equal(sockets[0].sent[0].type, 'AUTH');
  assert.equal(sockets[0].sent[1].type, 'SUBSCRIBE');

  // Matching symbol tick (msg.data shape from server.ts)
  sockets[0].onmessage({ data: JSON.stringify({ type: 'QUOTE_TICK', data: { globalId: 'NSE:RELIANCE:2885', ltp: 2950.5, volume: 1200 } }) });
  // Unrelated symbol tick must be ignored
  sockets[0].onmessage({ data: JSON.stringify({ type: 'QUOTE_TICK', data: { globalId: 'NSE:TCS:11536', ltp: 4100 } }) });
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].close, 2950.5);

  // Mode switch reset clears caches, closes socket, and invokes onResetCache
  feed.reset('mode_switch');
  assert.equal(sockets[0].closed, true);
  assert.equal(resetCalled, 1);
  assert.equal(feed.getSubscriptionCount(), 0);
  assert.ok(modeEvents.some((e) => e.t === 'mode_reset'));

  // Re-subscribe then unsubscribe closes socket
  feed.subscribeBars({ name: 'NSE:RELIANCE', globalId: 'NSE:RELIANCE:2885' }, '5', () => {}, guid);
  feed.unsubscribeBars(guid);
  assert.equal(sockets[1].closed, true);
});

test('Datafeed replay mode truncates getBars to replayTime and steps forward', async () => {
  const seenUrls = [];
  const feed = df.createSikhoDatafeed({
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      return new Response(JSON.stringify({ candles: [{ time: 1700000000, open: 100, high: 102, low: 99, close: 101 }] }), { status: 200 });
    },
    getContext: () => ({ apiBaseUrl: 'https://api.test', token: 'jwt', dataMode: 'PRACTICE' }),
  });

  feed.setReplayTime(1700000000);
  await new Promise((resolve) =>
    feed.getBars({ name: 'NSE:RELIANCE', globalId: 'NSE:RELIANCE:2885' }, '5', { from: 1699990000, to: 1700099999 }, resolve, () => {})
  );
  assert.ok(seenUrls[0].includes('to=1700000000'), 'getBars must clamp `to` to replayTime');

  const pushed = [];
  feed.subscribeBars({ name: 'NSE:RELIANCE', globalId: 'NSE:RELIANCE:2885' }, '5', (b) => pushed.push(b), 'r-guid');
  feed.stepReplay('5', 1, { time: 1700000300000, open: 101, high: 103, low: 100, close: 102 });
  assert.equal(feed.getReplayTime(), 1700000300);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].close, 102);
});

// =================================================================================================
// 2. CHART ADAPTER, INDICATORS, LEFT TOOLBAR, OVERLAYS & ATTRIBUTION
// =================================================================================================

test('TradingViewChartAdapter maps all 23 indicators, enables left_toolbar, and supports order/position lines', async () => {
  const tvApi = loadTvChartInVm();
  const expected23 = [
    'MA', 'EMA', 'BOLL', 'SAR', 'VWAP', 'BBI', 'SMA',
    'RSI', 'MACD', 'KDJ', 'ATR', 'CCI', 'WR', 'BIAS', 'AO', 'MTM', 'ROC', 'PSY',
    'VOL', 'OBV', 'VR', 'PVT', 'EMV',
  ];
  for (const key of expected23) {
    assert.notEqual(tvApi.studyForIndicator(key), undefined, `Missing STUDY_MAP entry for ${key}`);
  }
  assert.deepEqual(Array.from(tvApi.CUSTOM_INDICATORS), ['BBI', 'KDJ', 'BIAS', 'PSY', 'VR']);

  // Left drawing toolbar must NOT be disabled; hide_left_toolbar_by_default MUST be disabled
  assert.equal(tvApi.DISABLED_FEATURES.includes('left_toolbar'), false);
  assert.equal(tvApi.DISABLED_FEATURES.includes('hide_left_toolbar_by_default'), true);
  assert.equal(tvApi.DISABLED_FEATURES.includes('header_saveload'), true);
  assert.equal(tvApi.DISABLED_FEATURES.includes('header_compare'), true);
  assert.equal(tvApi.DISABLED_FEATURES.includes('header_screenshot'), true);
  assert.equal(tvApi.DISABLED_FEATURES.includes('order_panel'), true);

  // Order & Position line API check
  const createdLines = [];
  const makeLineAdapter = (kind) => ({
    setPrice() { return this; },
    setText(t) { createdLines.push({ kind, text: t }); return this; },
    setQuantity() { return this; },
    setLineColor() { return this; },
    setLineStyle() { return this; },
    onMove() { return this; },
    onModify() { return this; },
    remove() {},
  });
  const adapter = new tvApi.TradingViewChartAdapter();
  adapter.chart = {
    createPositionLine: async () => makeLineAdapter('position'),
    createOrderLine: async () => makeLineAdapter('order'),
  };
  await adapter.syncTradingLines({
    positions: [{ id: 'p1', symbol: 'RELIANCE', quantity: 10, averageEntryPrice: 2800, stopLossPrice: 2750, targetPrice: 2900 }],
    pendingOrders: [{ side: 'BUY', orderType: 'LIMIT', quantity: 5, requestedPrice: 2780 }],
  });
  assert.equal(createdLines.length, 4); // Entry + SL + TP + Pending Order
});

test('TradingView Advanced Charts is the exclusive chart engine (KLineChart completely removed) with attribution', () => {
  const indexHtml = fs.readFileSync(path.join(WWW_DIR, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(WWW_DIR, 'app.js'), 'utf8');
  const chartAdapterJs = fs.readFileSync(path.join(WWW_DIR, 'chart-adapter.js'), 'utf8');
  const webDistHtml = fs.readFileSync(path.join(ROOT_DIR, 'website/dist/index.html'), 'utf8');

  assert.equal(fs.existsSync(path.join(WWW_DIR, 'klinecharts.min.js')), false, 'klinecharts.min.js must be deleted');
  assert.equal(/kline/i.test(indexHtml), false, 'index.html must contain zero KLineChart references');
  assert.equal(/kline/i.test(appJs), false, 'app.js must contain zero KLineChart references');
  assert.equal(/kline/i.test(chartAdapterJs), false, 'chart-adapter.js must contain zero KLineChart references');
  assert.ok(chartAdapterJs.includes('return ENGINE_TV;'), 'chart-adapter must return ENGINE_TV exclusively');
  assert.ok(indexHtml.includes('id="chart-data-mode-chip"'), 'Chart screen must show Historical/Live chip');
  assert.ok(indexHtml.includes('id="chart-tv-attribution"'), 'Chart screen must have TradingView attribution link');
  assert.ok(indexHtml.includes('Charts powered by TradingView'), 'App must display Charts powered by TradingView');
  assert.ok(webDistHtml.includes('Charts powered by TradingView'), 'Website dist footer must display Charts powered by TradingView');
});
