/**
 * Tests for the TradingView widget adapter (`chart-tv.js`) and replay support in the datafeed.
 *
 * The adapter is an IIFE that publishes to `globalThis`, matching how it is loaded in the WebView
 * (a plain <script>, not a module). These tests assert the parts that a broken refactor would
 * silently ruin: indicator coverage, the disabled-feature list, the adapter's method surface, and
 * replay's "no future data" guarantee.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const WWW = path.resolve(__dirname, '../android/app/src/main/assets/www');

// Loading the adapter registers `globalThis.SikhoTvChart` and `globalThis.TradingViewChartAdapter`.
require(path.join(WWW, 'chart-tv.js'));

const SikhoTvChart = globalThis.SikhoTvChart;
const TradingViewChartAdapter = globalThis.TradingViewChartAdapter;

function loadDatafeed() {
  return Promise.resolve(require(path.join(WWW, 'chart-tv-datafeed.js')));
}

// =================================================================================================
// Indicator coverage
// =================================================================================================

test('every indicator in the indicator registry is accounted for by the TradingView engine', () => {
  // Read the registry straight out of chart-adapter.js so definitions cannot drift.
  const fs = require('node:fs');
  const source = fs.readFileSync(path.join(WWW, 'chart-adapter.js'), 'utf8');
  const registryNames = Array.from(source.matchAll(/^    ([A-Z][A-Z0-9_]*): \{/gm)).map((m) => m[1]);

  assert.ok(registryNames.length >= 23, `expected >= 23 registry entries, saw ${registryNames.length}`);

  const unmapped = registryNames.filter((n) => SikhoTvChart.studyForIndicator(n) === undefined);
  assert.deepEqual(
    unmapped,
    [],
    `these indicators have no mapping and no custom study: ${unmapped.join(', ')}`
  );
});

test('indicators with no built-in equivalent are declared as custom studies', () => {
  const missing = Object.entries(SikhoTvChart.STUDY_MAP)
    .filter(([, study]) => study === null)
    .map(([name]) => name)
    .sort();

  const declared = SikhoTvChart.CUSTOM_INDICATORS.slice().sort();
  assert.deepEqual(missing, declared, 'every null mapping must appear in CUSTOM_INDICATORS');
});

test('pane indicators are partitioned correctly', () => {
  // Price overlays must not be pushed into their own pane.
  for (const name of ['MA', 'EMA', 'BOLL', 'SAR', 'VWAP']) {
    assert.equal(SikhoTvChart.isPaneIndicator(name), false, `${name} is a price overlay`);
  }
  for (const name of ['RSI', 'MACD', 'ATR', 'VOL', 'OBV']) {
    assert.equal(SikhoTvChart.isPaneIndicator(name), true, `${name} needs its own pane`);
  }
});

test('custom indicator getter returns nothing when the build exposes no PineJS API', () => {
  // No TradingView global is installed in this test environment.
  const result = SikhoTvChart.buildCustomIndicators();
  assert.deepEqual(result, [], 'must not fabricate studies the runtime cannot register');
});

// =================================================================================================
// Widget options
// =================================================================================================

test('widget options disable broker/trading surfaces that do not exist in a paper app', () => {
  const options = SikhoTvChart.buildWidgetOptions({
    container: 'chart',
    isDark: true,
    datafeed: {},
    customIndicatorsGetter: () => Promise.resolve([]),
  });

  const disabled = new Set(options.disabled_features);
  // These are the ones that would mislead a user into thinking real orders can be placed.
  for (const feature of ['order_panel', 'dom_widget', 'trading_notifications', 'chart_property_page_trading']) {
    assert.ok(disabled.has(feature), `${feature} must be disabled`);
  }
  // Left drawing toolbar stays enabled & visible on mobile; cloud/compare/screenshot/timeframes_toolbar are disabled.
  assert.equal(disabled.has('left_toolbar'), false, 'left_toolbar must remain enabled');
  assert.equal(disabled.has('hide_left_toolbar_by_default'), true, 'hide_left_toolbar_by_default must be disabled');
  for (const feature of ['timeframes_toolbar', 'header_symbol_search', 'header_saveload', 'header_compare', 'header_screenshot']) {
    assert.ok(disabled.has(feature), `${feature} must be disabled`);
  }
});

test('widget options never disable the TradingView attribution logo', () => {
  const options = SikhoTvChart.buildWidgetOptions({
    container: 'chart',
    isDark: true,
    datafeed: {},
    customIndicatorsGetter: () => Promise.resolve([]),
  });

  // Hiding the TradingView logo would breach the Advanced Charts licence. The only logo-related
  // features we touch are the symbol logos inside the legend, never the widget credit itself.
  const disablingLogo = options.disabled_features.filter((f) => /logo/i.test(f));
  assert.deepEqual(disablingLogo, [], `no logo feature may be disabled: ${disablingLogo.join(', ')}`);

  // And the credit is kept visible at the bottom-left of the chart.
  assert.ok(
    options.enabled_features.includes('lower_tv_widget_logo'),
    'the widget logo must be rendered'
  );
});

test('widget options pin locale, timezone, library path and autosize', () => {
  const options = SikhoTvChart.buildWidgetOptions({
    container: 'chart',
    isDark: false,
    datafeed: {},
    customIndicatorsGetter: () => Promise.resolve([]),
  });

  assert.equal(options.locale, 'en');
  assert.equal(options.timezone, 'Asia/Kolkata');
  assert.equal(options.library_path, 'charting_library/');
  assert.equal(options.autosize, true);
  assert.equal(options.theme, 'light');
  assert.deepEqual(options.favorites.intervals, ['1', '3', '5', '15', '30', '60', '1D']);
});

test('dark and light overrides use the app palette', () => {
  const dark = SikhoTvChart.buildOverrides(true);
  const light = SikhoTvChart.buildOverrides(false);

  assert.equal(dark['paneProperties.background'], '#0B1220');
  assert.equal(dark['mainSeriesProperties.candleStyle.upColor'], '#34D399');
  assert.equal(light['paneProperties.background'], '#F6F8FC');
  assert.equal(light['mainSeriesProperties.candleStyle.upColor'], '#047857');
  assert.equal(dark['paneProperties.backgroundType'], 'solid');
});

// =================================================================================================
// Ticker / interval derivation
// =================================================================================================

test('resolveTicker produces Exchange:Symbol and never the numeric token', () => {
  assert.equal(SikhoTvChart.resolveTicker({ globalId: 'NSE:RELIANCE:2885' }), 'NSE:RELIANCE');
  assert.equal(SikhoTvChart.resolveTicker({ ticker: 'NSE:INFY' }), 'NSE:INFY');
  assert.equal(SikhoTvChart.resolveTicker({ globalId: 'MALFORMED' }), '');
  assert.equal(SikhoTvChart.resolveTicker(null), '');
});

test('resolveInterval maps backend timeframes onto TradingView resolutions', () => {
  assert.equal(SikhoTvChart.resolveInterval('5m'), '5');
  assert.equal(SikhoTvChart.resolveInterval('15m'), '15');
  assert.equal(SikhoTvChart.resolveInterval('1h'), '60');
  assert.equal(SikhoTvChart.resolveInterval('60m'), '60');
  assert.equal(SikhoTvChart.resolveInterval('1D'), '1D');
  assert.equal(SikhoTvChart.resolveInterval('1d'), '1D');
  assert.equal(SikhoTvChart.resolveInterval('5'), '5');
  assert.equal(SikhoTvChart.resolveInterval(undefined), '5');
  assert.equal(SikhoTvChart.resolveInterval('garbage'), '5');
});

// =================================================================================================
// Adapter surface compatibility
// =================================================================================================

test('the adapter exposes every method the shared app.js code calls', () => {
  const adapter = new TradingViewChartAdapter();

  // Called directly by app.js after init().
  for (const method of [
    'init', 'setTheme', 'setInstrumentAndPeriod', 'applyNewData', 'appendOlderData', 'updateData',
    'resize', 'scrollToRealTime', 'zoomIn', 'zoomOut', 'destroy',
    'priceToCoordinate', 'coordinateToPrice', 'timeToCoordinate', 'coordinateToTime',
    'createIndicator', 'removeIndicator', 'createOverlay', 'removeOverlay', 'clearAllOverlays',
    'getOverlays', 'undoDrawing', 'redoDrawing', 'bindDataLoader', 'getDataList',
  ]) {
    assert.equal(typeof adapter[method], 'function', `adapter.${method} must exist`);
  }
});

test('the adapter declares that it owns its data, so the caller stops pushing candles', () => {
  const adapter = new TradingViewChartAdapter();
  assert.equal(adapter.ownsData, true);
  assert.equal(adapter.engine, 'chartinglibrary');
});

test('candle-push methods are inert and do not throw without a widget', () => {
  const adapter = new TradingViewChartAdapter();
  // These must be safe to call before init() and must never mutate state.
  assert.doesNotThrow(() => adapter.applyNewData([{ time: 1, open: 1, high: 1, low: 1, close: 1 }]));
  assert.doesNotThrow(() => adapter.appendOlderData([{ time: 1 }]));
  assert.doesNotThrow(() => adapter.updateData({ time: 1 }));
  assert.doesNotThrow(() => adapter.resize());
  assert.deepEqual(adapter.getOverlays(), []);
});

test('coordinate helpers return null instead of throwing when uninitialised', () => {
  const adapter = new TradingViewChartAdapter();
  assert.equal(adapter.priceToCoordinate(100), null);
  assert.equal(adapter.coordinateToPrice(100), null);
  assert.equal(adapter.timeToCoordinate(1700000000), null);
  assert.equal(adapter.coordinateToTime(100), null);
  assert.equal(adapter.createIndicator('RSI'), null);
  assert.equal(adapter.removeIndicator('RSI'), false);
  assert.equal(adapter.createOverlay('horizontal_line', {}), null);
});

test('attribution strings are present for the chart footer and profile', () => {
  assert.equal(SikhoTvChart.ATTRIBUTION.chartFooter, 'Charts powered by TradingView');
  assert.match(SikhoTvChart.ATTRIBUTION.disclaimer, /Orders are virtual/);
  assert.match(SikhoTvChart.ATTRIBUTION.disclaimer, /Not investment advice/);
});

// =================================================================================================
// Replay
// =================================================================================================

function fakeResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test('replay truncates the visible window so the future is unreachable', async () => {
  const { createSikhoDatafeed } = await loadDatafeed();
  const calls = [];
  const feed = createSikhoDatafeed({
    fetchImpl: async (url) => {
      calls.push(new URL(url));
      // The server would happily return bars past the cut-off; the datafeed must not ask for them.
      return fakeResponse({
        candles: [
          { time: 1000, open: 1, high: 1, low: 1, close: 1 },
          { time: 2000, open: 2, high: 2, low: 2, close: 2 },
          { time: 3000, open: 3, high: 3, low: 3, close: 3 },
        ],
      });
    },
    now: () => 10_000_000,
    getContext: () => ({ apiBaseUrl: 'https://api.test', token: 't', dataMode: 'PRACTICE' }),
    wsFactory: () => ({ send() {}, close() {}, onopen: null, onmessage: null, onerror: null, onclose: null }),
  });

  feed.setReplayTime(2000);

  const { bars } = await new Promise((resolve) =>
    feed.getBars({ globalId: 'NSE:X:1' }, '5', { from: 500, to: 9000, countBack: 100 }, (b, m) =>
      resolve({ bars: b, meta: m })
    )
  );

  // The request itself is clamped: the backend is never asked for post-cut-off data.
  assert.equal(calls[0].searchParams.get('to'), '2000');
  // And the returned bars stop at the cut-off.
  assert.deepEqual(bars.map((b) => b.time), [1_000_000, 2_000_000]);
});

test('replay never reveals a bar newer than the cut-off even if the server returns one', async () => {
  const { createSikhoDatafeed } = await loadDatafeed();
  const feed = createSikhoDatafeed({
    fetchImpl: async () =>
      fakeResponse({
        candles: [
          { time: 4000, open: 4, high: 4, low: 4, close: 4 },
          { time: 5000, open: 5, high: 5, low: 5, close: 5 },
        ],
      }),
    now: () => 10_000_000,
    getContext: () => ({ apiBaseUrl: 'https://api.test', token: '', dataMode: 'PRACTICE' }),
  });

  feed.setReplayTime(4000);
  const { bars } = await new Promise((resolve) =>
    feed.getBars({ globalId: 'NSE:X:1' }, '5', { from: 1000, to: 9000, countBack: 100 }, (b, m) =>
      resolve({ bars: b, meta: m })
    )
  );

  assert.equal(bars.length, 1);
  assert.equal(bars[0].time, 4_000_000);
});

test('replay suppresses live socket ticks', async () => {
  const { createSikhoDatafeed } = await loadDatafeed();
  const sent = [];
  const socket = {
    send: (p) => sent.push(JSON.parse(p)),
    close() {},
    emit: (m) => socket.onmessage({ data: JSON.stringify(m) }),
    open: () => socket.onopen(),
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
  };
  const feed = createSikhoDatafeed({
    fetchImpl: async () => fakeResponse({ candles: [] }),
    now: () => 10_000_000,
    getContext: () => ({ apiBaseUrl: 'https://api.test', token: '', dataMode: 'PRACTICE' }),
    wsFactory: () => socket,
  });

  const ticks = [];
  feed.subscribeBars({ name: 'NSE:X', globalId: 'NSE:X:1' }, '5', (b) => ticks.push(b), 'l1');
  socket.open();

  socket.emit({ type: 'QUOTE_TICK', quote: { globalId: 'NSE:X:1', ltp: 100 } });
  assert.equal(ticks.length, 1, 'live tick delivered before replay');

  feed.setReplayTime(5_000_000);
  socket.emit({ type: 'QUOTE_TICK', quote: { globalId: 'NSE:X:1', ltp: 999 } });

  assert.equal(ticks.length, 1, 'tick during replay must be dropped, or the future leaks in');
});

test('stepping replay advances by whole buckets and clearing it returns to live', async () => {
  const { createSikhoDatafeed } = await loadDatafeed();
  const feed = createSikhoDatafeed({
    fetchImpl: async () => fakeResponse({ candles: [] }),
    now: () => 10_000_000,
    getContext: () => ({ apiBaseUrl: 'https://api.test', token: '', dataMode: 'PRACTICE' }),
  });

  feed.setReplayTime(1000);
  assert.equal(feed.getReplayTime(), 1000);

  feed.stepReplay('5', 2); // two 5-minute buckets
  assert.equal(feed.getReplayTime(), 1000 + 600);

  feed.stepReplay('1D', 1);
  assert.equal(feed.getReplayTime(), 1600 + 86400);

  feed.setReplayTime(null);
  assert.equal(feed.getReplayTime(), null);

  // A replay needs a valid start time; garbage must not silently become "now".
  assert.equal(feed.setReplayTime(0), false);
  assert.equal(feed.setReplayTime('nope'), false);
  assert.equal(feed.getReplayTime(), null);
});
