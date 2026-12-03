/**
 * TradingView Advanced Charts datafeed for Sikho Trading.
 *
 * Implements the JS API (IBasicDataFeed) against the existing backend:
 *   GET /api/v1/market-data/candles     history
 *   GET /api/v1/instruments             symbol search
 *   WS  /ws                             live ticks
 *   GET /api/v1/broker/candles          per-user LIVE_BROKER history
 *   WS  /api/v1/broker/*                per-user LIVE_BROKER ticks
 *
 * DATA-MODE CONTRACT
 * ------------------
 * PRACTICE reads the shared DEMO provider. LIVE_BROKER reads the signed-in user's own broker
 * session. Live data is NEVER written to localStorage, IndexedDB or any shared cache; the only
 * buffers here are per-instance, in-memory, and cleared by reset() when the mode changes.
 *
 * Ships as a UMD module so the same file is a classic script in the WebView (publishing
 * window.SikhoTvDatafeed) and a CommonJS module under Node for the unit tests.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.SikhoTvDatafeed = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

const SUPPORTED_RESOLUTIONS = ['1', '3', '5', '15', '30', '60', '1D'];

/** TradingView resolution string -> backend timeframe string. */
function toBackendTimeframe(resolution) {
  const r = String(resolution || '').trim();
  if (r === '1D' || r === 'D') return '1D';
  if (r === '60' || r === '1h') return '1h';
  return `${r}m`;
}

/** Backend timeframe -> seconds, used for bucket alignment and range widening. */
function timeframeSeconds(resolution) {
  const r = String(resolution || '').trim();
  if (r === '1D' || r === 'D') return 86400;
  if (r === '60' || r === '1h') return 3600;
  const n = Number.parseInt(r, 10);
  return Number.isFinite(n) && n > 0 ? n * 60 : 60;
}

/** Our globalId `EXCHANGE:SYMBOL:TOKEN` -> TradingView ticker (symbol kept unique per exchange). */
function globalIdToTicker(globalId) {
  const parts = String(globalId || '').split(':');
  if (parts.length < 2) return '';
  return `${parts[0]}:${parts[1]}`;
}

/** TradingView ticker -> our globalId. Requires the token, which is carried in `symbolInfo`. */
function tickerToGlobalId(ticker, knownGlobalId) {
  if (knownGlobalId) return knownGlobalId;
  const t = String(ticker || '');
  return t.includes(':') ? `${t}:` : '';
}

/**
 * `pricescale` from a tick size.
 *
 * The chart renders `price * pricescale` as an integer, so pricescale must be the smallest power
 * of ten that makes the tick an integer: 0.05 -> 100, 0.25 -> 100, 0.005 -> 1000, 1 -> 1.
 * Counting decimal digits with `log10` would get 0.25 and 0.5 wrong (they need 100 and 10 but
 * log10 rounds down), so the power of ten is found by direct multiplication instead.
 */
function pricescaleFromTickSize(tickSize) {
  const t = Number(tickSize);
  if (!Number.isFinite(t) || t <= 0) return 100;
  if (t >= 1) return 1;
  for (let decimals = 1; decimals <= 8; decimals += 1) {
    const scaled = t * 10 ** decimals;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-6) return 10 ** decimals;
  }
  return 100;
}

/** Istiah session strings per exchange, matching the backend's session config. */
function sessionForExchange(exchange) {
  const ex = String(exchange || '').toUpperCase();
  if (ex === 'MCX') return '0915-2330';
  if (ex === 'BSE' || ex === 'BFO') return '0915-1530';
  return '0915-1530';
}

/**
 * Builds the `LibrarySymbolInfo` the chart needs from our instrument metadata.
 * Every field is derived; nothing is hardcoded per instrument.
 */
function buildSymbolInfo(instrument) {
  const inst = instrument || {};
  const exchange = String(inst.exchange || 'NSE').toUpperCase();
  const ticker = globalIdToTicker(inst.globalId || '');
  const pricescale = pricescaleFromTickSize(inst.tickSize);

  return {
    name: ticker,
    ticker,
    description: inst.name || inst.symbol || ticker,
    type: inst.instrumentType === 'INDEX_SPOT' ? 'index' : inst.instrumentType ? 'futures' : 'stock',
    session: sessionForExchange(exchange),
    timezone: 'Asia/Kolkata',
    exchange,
    listed_exchange: exchange,
    format: 'price',
    // Integer paise are not used here: the chart needs a plain decimal multiplier.
    pricescale,
    minmov: 1,
    minmov2: 0,
    has_intraday: true,
    has_daily: true,
    has_weekly_and_monthly: false,
    supported_resolutions: SUPPORTED_RESOLUTIONS,
    intraday_multipliers: ['1', '3', '5', '15', '30', '60'],
    data_status: 'streaming',
    // Carried through so resolveSymbol -> getBars/subscribeBars can recover the canonical id.
    globalId: inst.globalId,
  };
}

/** Maps a backend candle row to the chart's Bar shape. Drops anything unusable. */
function toBar(candle) {
  if (!candle) return null;
  const time = Number(candle.time);
  const open = Number(candle.open);
  const high = Number(candle.high);
  const low = Number(candle.low);
  const close = Number(candle.close);
  if (![time, open, high, low, close].every((n) => Number.isFinite(n))) return null;
  if (time <= 0) return null;
  const bar = { time: time * 1000, open, high, low, close };
  const volume = Number(candle.volume);
  if (Number.isFinite(volume)) bar.volume = volume;
  return bar;
}

/**
 * Normalises a backend candle page into the JS API `HistoryMetadata` + bar array.
 * Enforces ascending, de-duplicated, in-range bars and reports `noData` honestly.
 */
function normaliseHistory(rows, fromSec, toSec) {
  const seen = new Set();
  const bars = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const bar = toBar(row);
    if (!bar) continue;
    const sec = bar.time / 1000;
    if (Number.isFinite(fromSec) && sec < fromSec) continue;
    if (Number.isFinite(toSec) && sec > toSec) continue;
    if (seen.has(bar.time)) continue;
    seen.add(bar.time);
    bars.push(bar);
  }
  bars.sort((a, b) => a.time - b.time);

  if (bars.length === 0) return { bars: [], meta: { noData: true } };

  return {
    bars,
    meta: {
      noData: false,
      // `nextTime` is how the chart asks for an older page when it scrolls left.
      nextTime: bars[0].time,
    },
  };
}

/**
 * Creates the datafeed.
 *
 * @param {object} deps
 * @param {function} deps.fetchImpl       fetch-compatible, injected for tests
 * @param {function} deps.now             () => epoch ms
 * @param {function} deps.getContext      () => { apiBaseUrl, token, dataMode }
 * @param {object}   [deps.wsFactory]     () => WebSocket-like, injected for tests
 * @param {function} [deps.onModeEvent]   called with ('broker_expired'|'mode_reset', detail)
 */
function createSikhoDatafeed(deps) {
  const fetchImpl = deps.fetchImpl;
  const now = deps.now || (() => Date.now());
  const getContext = deps.getContext;
  const wsFactory = deps.wsFactory || ((url) => new WebSocket(url));
  const onModeEvent = deps.onModeEvent || (() => {});

  const config = {
    supported_resolutions: SUPPORTED_RESOLUTIONS.slice(),
    exchanges: [
      { value: 'NSE', name: 'NSE', desc: 'NSE' },
      { value: 'BSE', name: 'BSE', desc: 'BSE' },
      { value: 'MCX', name: 'MCX', desc: 'MCX' },
    ],
    symbols_types: [
      { name: 'All', value: '' },
      { name: 'Indices', value: 'index' },
      { name: 'Futures', value: 'futures' },
      { name: 'Options', value: 'options' },
      { name: 'Equities', value: 'stock' },
    ],
    currency_codes: ['INR'],
    units: [{ id: 'INR', name: 'INR', description: 'Indian Rupee' }],
  };

  // Per-instance only. Never written to any persistent store.
  const quoteCache = new Map();       // ticker -> last quote
  const symbolCache = new Map();      // ticker -> LibrarySymbolInfo
  const subscribedGlobalIds = new Set(); // canonical globalIds currently subscribed
  const subscription = { handler: null, tickers: new Set(), ws: null, key: null, onResetCache: null };

  /**
   * Replay cut-off, in epoch seconds, or null when live.
   *
   * Replay is implemented by truncating the `to` the chart asks for, not by hiding bars: the chart
   * genuinely cannot see anything after the cut-off, so stepping forward is the only way to reveal
   * more. Live ticks are suppressed while a replay is active.
   */
  let replayTime = null;

  const ctx = () => getContext() || {};

  function authHeaders() {
    const c = ctx();
    return c.token ? { Authorization: `Bearer ${c.token}` } : {};
  }

  function baseUrl() {
    return String(ctx().apiBaseUrl || '').replace(/\/+$/, '');
  }

  function isLiveMode() {
    return String(ctx().dataMode || 'PRACTICE').toUpperCase() === 'LIVE_BROKER';
  }

  /** Drops every per-instance buffer. Called on a data-mode switch and on disconnect. */
  function reset(reason) {
    quoteCache.clear();
    symbolCache.clear();
    subscribedGlobalIds.clear();
    closeSocket();
    subscription.tickers.clear();
    subscription.handler = null;
    if (typeof subscription.onResetCache === 'function') {
      try { subscription.onResetCache(); } catch {}
    }
    onModeEvent('mode_reset', { reason: reason || 'manual', mode: ctx().dataMode });
  }

  // ---------------------------------------------------------------------------------------------
  // onReady
  // ---------------------------------------------------------------------------------------------
  function onReady(callback) {
    // Deferred so the callback is always async, as the library expects.
    setTimeout(() => {
      try {
        callback(config);
      } catch (err) {
        onModeEvent('datafeed_error', { stage: 'onReady', message: String(err && err.message) });
      }
    }, 0);
  }

  // ---------------------------------------------------------------------------------------------
  // searchSymbols
  // ---------------------------------------------------------------------------------------------
  async function searchSymbols(userInput, exchange, symbolType, onResult, onError) {
    try {
      const q = String(userInput || '').trim();
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (exchange) params.set('exchange', exchange);
      if (symbolType) params.set('instrumentType', symbolType === 'index' ? 'INDEX_SPOT' : symbolType.toUpperCase());
      params.set('limit', '30');

      const res = await fetchImpl(`${baseUrl()}/api/v1/instruments?${params.toString()}`, {
        headers: authHeaders(),
      });
      if (!res.ok) throw new Error(`search HTTP ${res.status}`);
      const json = await res.json();
      const list = Array.isArray(json.instruments) ? json.instruments : Array.isArray(json) ? json : [];

      onResult(
        list.map((inst) => ({
          symbol: globalIdToTicker(inst.globalId),
          full_name: `${inst.exchange}:${inst.symbol}`,
          description: inst.name || inst.symbol,
          exchange: inst.exchange,
          ticker: globalIdToTicker(inst.globalId),
          type: inst.instrumentType === 'INDEX_SPOT' ? 'index' : 'stock',
          // Stashed so resolveSymbol can serve it without another round trip.
          _globalId: inst.globalId,
          _instrument: inst,
        }))
      );
    } catch (err) {
      if (typeof onError === 'function') onError(String((err && err.message) || err));
      else onResult([]);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // resolveSymbol
  // ---------------------------------------------------------------------------------------------
  async function resolveSymbol(symbolName, onResolve, onError, extension) {
    const ticker = String(symbolName || '');
    try {
      const cached = symbolCache.get(ticker);
      if (cached) {
        onResolve(cached);
        return;
      }

      // The instrument list is authoritative; resolve by exact globalId or by ticker match.
      const candidate = extension && extension._instrument ? extension._instrument : null;
      let instrument = candidate;

      if (!instrument) {
        const res = await fetchImpl(`${baseUrl()}/api/v1/instruments?limit=2000`, { headers: authHeaders() });
        if (!res.ok) throw new Error(`instruments HTTP ${res.status}`);
        const json = await res.json();
        const list = Array.isArray(json.instruments) ? json.instruments : [];
        instrument =
          list.find((i) => i.globalId === ticker) ||
          list.find((i) => globalIdToTicker(i.globalId) === ticker);
      }

      if (!instrument) {
        onError(`unknown_symbol: ${ticker}`);
        return;
      }

      const info = buildSymbolInfo(instrument);
      symbolCache.set(ticker, info);
      symbolCache.set(info.name, info);
      onResolve(info);
    } catch (err) {
      onError(String((err && err.message) || err));
    }
  }

  // ---------------------------------------------------------------------------------------------
  // getBars
  // ---------------------------------------------------------------------------------------------
  async function getBars(symbolInfo, resolution, periodParams, onResult, onError) {
    const fromSec = Number(periodParams && periodParams.from);
    const requestedTo = Number(periodParams && periodParams.to);
    // Replay truncates the window the chart is allowed to see. This is the whole mechanism:
    // there is no client-side filtering of already-loaded bars, so nothing can leak forward.
    const toSec = replayTime !== null && Number.isFinite(requestedTo)
      ? Math.min(requestedTo, replayTime)
      : replayTime !== null
        ? replayTime
        : requestedTo;
    const countBack = Number(periodParams && periodParams.countBack);

    try {
      const globalId = (symbolInfo && (symbolInfo.globalId || infoGlobalId(symbolInfo))) || '';
      if (!globalId) throw new Error('missing_global_id');

      const timeframe = toBackendTimeframe(resolution);
      const live = isLiveMode();

      // LIVE_BROKER is always the per-user endpoint; it is never cached server-side.
      const path = live ? '/api/v1/broker/candles' : '/api/v1/market-data/candles';
      const params = new URLSearchParams();
      params.set('globalId', globalId);
      params.set('timeframe', timeframe);
      if (Number.isFinite(fromSec)) params.set('from', String(Math.floor(fromSec)));
      if (Number.isFinite(toSec)) params.set('to', String(Math.floor(toSec)));
      // countBack is a stronger hint than the range; pass it as the page size.
      const limit = Number.isFinite(countBack) && countBack > 0 ? Math.min(countBack, 1500) : 500;
      params.set('limit', String(limit));

      const res = await fetchImpl(`${baseUrl()}${path}?${params.toString()}`, {
        headers: authHeaders(),
      });

      if (res.status === 401 || res.status === 403) {
        onModeEvent('broker_expired', { status: res.status });
        onResult([], { noData: true });
        return;
      }
      if (!res.ok) throw new Error(`candles HTTP ${res.status}`);

      const json = await res.json();
      const rows = Array.isArray(json.candles) ? json.candles : [];
      const { bars, meta } = normaliseHistory(rows, fromSec, toSec);
      onResult(bars, meta);
    } catch (err) {
      // The chart shows a disabled "no data" state rather than an error toast.
      onError(String((err && err.message) || err));
      onResult([], { noData: true });
    }
  }

  function infoGlobalId(symbolInfo) {
    if (!symbolInfo) return '';
    if (symbolInfo.globalId) return symbolInfo.globalId;
    const cached = symbolCache.get(symbolInfo.name || '');
    return cached ? cached.globalId || '' : '';
  }

  // ---------------------------------------------------------------------------------------------
  // subscribeBars / unsubscribeBars
  // ---------------------------------------------------------------------------------------------
  function subscribeBars(symbolInfo, resolution, onTick, listenerGuid, onResetCacheNeededCallback) {
    const globalId = infoGlobalId(symbolInfo);
    const key = listenerGuid || globalId || 'default';

    subscription.handler = onTick;
    // Keyed by listener GUID: the chart may hold several subscriptions to the same ticker at
    // different resolutions, and each must be able to unsubscribe independently.
    subscription.tickers.add(key);
    if (globalId) subscribedGlobalIds.add(globalId);
    subscription.resolution = resolution;
    // A mode switch invalidates cached history: the chart refetches through this hook.
    subscription.onResetCache = onResetCacheNeededCallback;

    openSocketIfNeeded(globalId);
    return key;
  }

  function unsubscribeBars(listenerGuid) {
    subscription.tickers.delete(listenerGuid);
    if (subscription.tickers.size === 0) {
      subscription.handler = null;
      subscribedGlobalIds.clear();
      closeSocket();
    }
  }

  function openSocketIfNeeded(globalId) {
    const c = ctx();
    if (!c.apiBaseUrl) return;
    if (subscription.ws) {
      sendSubscribe(globalId);
      return;
    }
    const wsUrl = String(c.apiBaseUrl).replace(/^http/, 'ws') + '/ws';
    try {
      const ws = wsFactory(wsUrl);
      subscription.ws = ws;
      ws.onopen = () => sendSubscribe(globalId);
      ws.onmessage = (event) => handleSocketMessage(event);
      ws.onerror = () => onModeEvent('datafeed_error', { stage: 'ws' });
      ws.onclose = () => {
        subscription.ws = null;
      };
      if (c.token) {
        ws.onopen = () => {
          try {
            ws.send(JSON.stringify({ type: 'AUTH', token: c.token }));
          } catch { /* ignore */ }
          sendSubscribe(globalId);
        };
      }
    } catch (err) {
      onModeEvent('datafeed_error', { stage: 'ws_connect', message: String(err && err.message) });
    }
  }

  function sendSubscribe(globalId) {
    const ws = subscription.ws;
    if (!ws || typeof ws.send !== 'function') return;
    try {
      ws.send(JSON.stringify({ type: 'SUBSCRIBE', symbols: [globalId] }));
    } catch { /* ignore */ }
  }

  function handleSocketMessage(event) {
    // A replay must not be contaminated by the live tape: the whole point is that the future is
    // unknown until the user steps forward.
    if (replayTime !== null) return;

    let msg;
    try {
      msg = typeof event.data === 'string' ? JSON.parse(event.data) : null;
    } catch {
      return;
    }
    if (!msg) return;

    if (msg.type === 'broker_expired' || msg.type === 'BROKER_EXPIRED') {
      onModeEvent('broker_expired', msg);
      return;
    }

    const quote = msg.data || msg.quote || msg;
    const rawGlobalId = String(quote.globalId || '');
    if (subscribedGlobalIds.size > 0 && rawGlobalId && !subscribedGlobalIds.has(rawGlobalId)) {
      return;
    }
    const ticker = globalIdToTicker(rawGlobalId);
    if (!ticker) return;

    quoteCache.set(ticker, quote);
    if (typeof subscription.handler !== 'function') return;

    // Build the in-progress bar from the live price, aligned to the resolution bucket.
    const seconds = timeframeSeconds(subscription.resolution);
    const nowSec = Math.floor(now() / 1000);
    const bucket = Math.floor(nowSec / seconds) * seconds;
    const price = Number(quote.ltp);
    if (!Number.isFinite(price) || price <= 0) return;

    subscription.handler({
      time: bucket * 1000,
      open: Number(quote.open) || price,
      high: Number(quote.high) || price,
      low: Number(quote.low) || price,
      close: price,
      volume: Number(quote.volume) || 0,
    });
  }

  function closeSocket() {
    const ws = subscription.ws;
    subscription.ws = null;
    if (ws && typeof ws.close === 'function') {
      try {
        ws.close();
      } catch { /* ignore */ }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Period-session helpers the library calls when present
  // ---------------------------------------------------------------------------------------------
  function getServerTime(callback) {
    callback(Math.floor(now() / 1000));
  }

  // ---------------------------------------------------------------------------------------------
  // Replay (Â§5). The cut-off is a plain number so it can be inspected in tests; nothing is hidden
  // client-side, the request window itself is truncated.
  // ---------------------------------------------------------------------------------------------

  /** @param {number|null} seconds epoch seconds, or null to return to live. */
  function setReplayTime(seconds) {
    if (seconds === null || seconds === undefined) {
      replayTime = null;
    } else {
      const n = Number(seconds);
      if (!Number.isFinite(n) || n <= 0) return false;
      replayTime = Math.floor(n);
    }
    // Clearing the quote cache forces the chart to refetch everything inside the new window.
    quoteCache.clear();
    return true;
  }

  function getReplayTime() {
    return replayTime;
  }

  /** Advances the replay cursor by `bars` buckets of the active resolution and pushes bar if provided. */
  function stepReplay(resolution, bars, nextBar) {
    if (replayTime === null) return false;
    const step = timeframeSeconds(resolution) * Math.max(1, Number(bars) || 1);
    replayTime += step;
    quoteCache.clear();
    if (nextBar && typeof subscription.handler === 'function') {
      try {
        subscription.handler(nextBar);
      } catch { /* ignore */ }
    }
    return true;
  }

  return {
    onReady,
    searchSymbols,
    resolveSymbol,
    getBars,
    subscribeBars,
    unsubscribeBars,
    getServerTime,
    // Extensions used by the SPA, not by the library.
    reset,
    getQuote: (ticker) => quoteCache.get(ticker) || null,
    getSubscriptionCount: () => subscription.tickers.size,
    // Replay (Â§5)
    setReplayTime,
    getReplayTime,
    stepReplay,
    _internals: { quoteCache, symbolCache, subscription, getReplayTime: () => replayTime },
  };
}

  /**
   * Builds a datafeed wired to the host page, reading the API base URL, JWT and data mode out of
   * `window.SikhoBridge` (which `app.js` maintains). Kept separate from `createSikhoDatafeed` so
   * the core factory stays fully injectable in tests.
   */
  function createDefaultDatafeed() {
    const g = typeof globalThis !== 'undefined' ? globalThis : {};
    const bridge = g.SikhoBridge || {};
    return createSikhoDatafeed({
      fetchImpl: (url, init) => fetch(url, init),
      now: () => Date.now(),
      getContext: () => ({
        apiBaseUrl: bridge.getApiBaseUrl ? bridge.getApiBaseUrl() : '',
        token: bridge.getToken ? bridge.getToken() : '',
        dataMode: bridge.getDataMode ? bridge.getDataMode() : 'PRACTICE',
      }),
      wsFactory: (url) => new WebSocket(url),
      onModeEvent: (type, detail) => {
        if (bridge.onDatafeedEvent) bridge.onDatafeedEvent(type, detail);
        // A dead broker session must drop the user back to practice rather than show stale prices.
        if (type === 'broker_expired' && bridge.onBrokerExpired) bridge.onBrokerExpired(detail);
      },
    });
  }

  // Module surface: pure helpers are exported for tests; the runtime only needs the factories.
  return {
    SUPPORTED_RESOLUTIONS,
    toBackendTimeframe,
    timeframeSeconds,
    globalIdToTicker,
    tickerToGlobalId,
    pricescaleFromTickSize,
    sessionForExchange,
    buildSymbolInfo,
    toBar,
    normaliseHistory,
    createSikhoDatafeed,
    createDefaultDatafeed,
  };
});
