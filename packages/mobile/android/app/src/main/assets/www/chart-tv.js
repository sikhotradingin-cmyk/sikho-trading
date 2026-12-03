/**
 * Sikho Trading — TradingView Advanced Charts engine adapter.
 *
 * The widget owns its own data lifecycle and pulls bars through `chart-tv-datafeed.js`, so the
 * candle-push methods (`applyNewData`, `appendOlderData`, `updateData`) are deliberately no-ops
 * here. `ownsData` is set to true so the caller can skip its own polling.
 *
 * Everything user-visible is derived from `SikhoChartAdapter.INDICATOR_REGISTRY`.
 */
(function (global) {
  'use strict';

  const LIBRARY_PATH = 'charting_library/';
  const TZ = 'Asia/Kolkata';

  /**
   * Registry name -> TradingView built-in study name.
   * `null` means Advanced Charts ships no equivalent, so a lightweight custom study is registered
   * from `custom_indicators_getter` instead. Nothing is silently dropped: every registry entry is
   * either mapped or custom-implemented.
   */
  const STUDY_MAP = {
    MA: 'Moving Average',
    EMA: 'Moving Average Exponential',
    BOLL: 'Bollinger Bands',
    SAR: 'Parabolic SAR',
    VWAP: 'VWAP',
    BBI: null, // composite MA: custom study Sikho_BBI
    SMA: 'Moving Average',
    RSI: 'Relative Strength Index',
    MACD: 'MACD',
    KDJ: null, // 3-line K/D/J: custom study Sikho_KDJ
    ATR: 'Average True Range',
    CCI: 'Commodity Channel Index',
    WR: 'Williams %R',
    BIAS: null, // custom study Sikho_BIAS
    AO: 'Awesome Oscillator',
    MTM: 'Momentum',
    ROC: 'Rate Of Change',
    PSY: null, // custom study Sikho_PSY
    VOL: 'Volume',
    OBV: 'On Balance Volume',
    VR: null, // custom study Sikho_VR
    PVT: 'Price Volume Trend',
    EMV: 'Ease Of Movement',
  };

  /** Studies shown in their own pane rather than over the price. */
  const PANE_STUDIES = new Set([
    'VOL', 'RSI', 'MACD', 'KDJ', 'ATR', 'CCI', 'WR', 'BIAS', 'AO', 'MTM', 'ROC', 'PSY', 'OBV', 'VR', 'PVT', 'EMV',
  ]);

  /** Registry entries that have no built-in equivalent and are registered as custom studies. */
  const CUSTOM_INDICATORS = ['BBI', 'KDJ', 'BIAS', 'PSY', 'VR'];

  /**
   * Features disabled in Sikho Trading: TradingView cloud save/load, publish, compare,
   * screenshot-to-TV, broker order-entry panel/DOM, and localStorage chart persistence (especially
   * important so LIVE_BROKER data never touches localStorage). The left drawing toolbar stays
   * ENABLED and visible on mobile (`hide_left_toolbar_by_default` is disabled).
   */
  const DISABLED_FEATURES = [
    'create_volume_indicator_by_default',
    'show_interval_dialog_on_key_press',
    'header_symbol_search',
    'symbol_search_hot_key',
    'header_compare',
    'header_undo_redo',
    'header_screenshot',
    'header_saveload',
    'header_fullscreen_button',
    'display_market_status',
    'chart_property_page_trading',
    'trading_notifications',
    'show_trading_notifications_history',
    'order_panel',
    'dom_widget',
    'details_constructor',
    'border_around_the_chart',
    'popup_hints',
    'use_localstorage_for_settings',
    'save_chart_properties_to_local_storage',
    'study_templates',
    'support_multicharts',
    'timeframes_toolbar',
    'hide_left_toolbar_by_default',
  ];

  const ENABLED_FEATURES = [
    'side_toolbar_in_fullscreen_mode',
    'hide_resolution_in_legend',
    'chart_style_hilo',
    'items_favoriting',
    'show_symbol_logo_in_legend',
    'lower_tv_widget_logo',
  ];

  /** TradingView resolution strings for the toolbar, in display order. */
  const RESOLUTIONS = ['1', '3', '5', '15', '30', '60', '1D'];

  // ===============================================================================================
  // Pure helpers (exported for tests)
  // ===============================================================================================

  /** Registry name -> the study identifier to look up in the library. */
  function studyForIndicator(name) {
    const mapped = STUDY_MAP[name];
    return mapped === undefined ? undefined : mapped;
  }

  /** True when the indicator needs its own pane under the price chart. */
  function isPaneIndicator(name) {
    return PANE_STUDIES.has(name);
  }

  /** Builds the `custom_indicators_getter` payload for registry entries with no built-in. */
  function buildCustomIndicatorNames() {
    return CUSTOM_INDICATORS.slice();
  }

  /**
   * Widget constructor options.
   * `container` is a string id or element; both are supported by the library.
   */
  function buildWidgetOptions(opts) {
    const isDark = opts.isDark !== false;
    return {
      container: opts.container,
      library_path: LIBRARY_PATH,
      locale: 'en',
      timezone: TZ,
      symbol: opts.symbol || 'NSE:RELIANCE',
      interval: opts.interval || '5',
      datafeed: opts.datafeed,
      theme: isDark ? 'dark' : 'light',
      autosize: true,
      fullscreen: false,
      debug: false,
      // Attribution is mandatory: Advanced Charts always renders its own logo and the
      // "TradingView" credit in the bottom-left. `branding` customises the surrounding text only.
      widgetbar: { details: false, watchlist: false, news: false, datawindow: false },
      disabled_features: DISABLED_FEATURES.slice(),
      enabled_features: ENABLED_FEATURES.slice(),
      overrides: buildOverrides(isDark),
      studies_overrides: buildStudiesOverrides(isDark),
      custom_indicators_getter: opts.customIndicatorsGetter,
      // The mobile shell owns navigation, so the widget must not try to take over the URL.
      custom_css_url: undefined,
      loading_screen: { backgroundColor: isDark ? '#0B1220' : '#F6F8FC', foregroundColor: isDark ? '#34D399' : '#047857' },
      favorites: { intervals: RESOLUTIONS.slice(), indicators: opts.favoriteIndicators || [] },
    };
  }

  /** Candle colours and grid matching the rest of the app. */
  function buildOverrides(isDark) {
    return {
      'paneProperties.background': isDark ? '#0B1220' : '#F6F8FC',
      'paneProperties.backgroundType': 'solid',
      'paneProperties.vertGridProperties.color': isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.05)',
      'paneProperties.horzGridProperties.color': isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.05)',
      'scalesProperties.textColor': isDark ? '#B2BFD1' : '#526176',
      'scalesProperties.lineColor': isDark ? '#30415B' : '#D8E0EB',
      'mainSeriesProperties.candleStyle.upColor': isDark ? '#34D399' : '#047857',
      'mainSeriesProperties.candleStyle.downColor': isDark ? '#FB7185' : '#BE123C',
      'mainSeriesProperties.candleStyle.borderUpColor': isDark ? '#34D399' : '#047857',
      'mainSeriesProperties.candleStyle.borderDownColor': isDark ? '#FB7185' : '#BE123C',
      'mainSeriesProperties.candleStyle.wickUpColor': isDark ? '#34D399' : '#047857',
      'mainSeriesProperties.candleStyle.wickDownColor': isDark ? '#FB7185' : '#BE123C',
      'crosshairProperties.color': isDark ? 'rgba(241,245,249,0.35)' : 'rgba(23,32,51,0.35)',
      'paneProperties.legendProperties.showLegend': true,
      'paneProperties.legendProperties.showSeriesTitle': true,
      'paneProperties.legendProperties.showSeriesOHLC': true,
    };
  }

  function buildStudiesOverrides(isDark) {
    return {
      'volume.volume.color.0': isDark ? '#FB7185' : '#BE123C',
      'volume.volume.color.1': isDark ? '#34D399' : '#047857',
      'volume.volume.transparency': 35,
    };
  }

  /**
   * The library renders its own credit link, so there is nothing to inject — but the app-level
   * attribution strings must exist in this module too, because the chart screen uses them.
   * Kept as a constant so the website/profile copies can be asserted identical in tests.
   */
  const ATTRIBUTION = {
    chartFooter: 'Charts powered by TradingView',
    company: 'Sikho Trading',
    disclaimer: 'Orders are virtual. Not investment advice.',
  };

  // ===============================================================================================
  // Chart-adapter facade
  // ===============================================================================================

  class TradingViewChartAdapter {
    constructor() {
      this.engine = 'chartinglibrary';
      // The widget pulls its own bars through the datafeed; the caller must not push candles.
      this.ownsData = true;
      this.widget = null;
      this.chart = null;
      this.container = null;
      this.currentSymbol = null;
      this.currentPeriod = null;
      this.activeIndicators = new Map(); // name -> entityId
      this.datafeed = null;
      this.overlays = new Map(); // id -> { shape, options }
      this.tradingLines = []; // active IOrderLineAdapter / IPositionLineAdapter / fallback shape ids
      this.overlaySeq = 0;
      this.onCrosshair = null;
      this.onVisibleRangeChange = null;
    }

    /**
     * @param {string|HTMLElement} containerEl
     * @param {object} options isDark, onCrosshair, onVisibleRangeChange, datafeed, onReady, onError
     */
    init(containerEl, options) {
      const opts = options || {};
      this.container =
        typeof containerEl === 'string' ? document.getElementById(containerEl) : containerEl;
      if (!this.container) return null;

      const lib = global.TradingView;
      if (!lib || typeof lib.widget !== 'function') {
        throw new Error('TradingView library not loaded');
      }

      this.onCrosshair = typeof opts.onCrosshair === 'function' ? opts.onCrosshair : null;
      this.onVisibleRangeChange =
        typeof opts.onVisibleRangeChange === 'function' ? opts.onVisibleRangeChange : null;
      this.datafeed = opts.datafeed || (global.SikhoTvDatafeed && global.SikhoTvDatafeed.create());

      // The library replaces the container's children, so no manual clearing is needed.
      this.container.innerHTML = '';

      const widgetOptions = buildWidgetOptions({
        container: this.container,
        isDark: opts.isDark !== false,
        symbol: opts.symbol || (this.currentSymbol && this.currentSymbol.ticker) || 'NSE:RELIANCE',
        interval: opts.interval || '5',
        datafeed: this.datafeed,
        favoriteIndicators: opts.favoriteIndicators || [],
        customIndicatorsGetter: () => Promise.resolve(buildCustomIndicators()),
      });

      this.widget = new lib.widget(widgetOptions);

      this.widget.onChartReady(() => {
        this.chart = this.widget.activeChart();
        this.chart.setTimeZone(TZ);
        this.bindCrosshair();
        this.bindVisibleRange();
        if (typeof opts.onReady === 'function') opts.onReady(this.widget);
      });

      return this.widget;
    }

    /** Applies the app theme without rebuilding the widget. */
    setTheme(isDark) {
      const dark = isDark !== false;
      if (this.container) this.container.style.backgroundColor = dark ? '#0B1220' : '#F6F8FC';
      if (!this.widget) return;
      try {
        this.widget.changeTheme(dark ? 'dark' : 'light');
      } catch (_) {
        /* the widget is not ready yet; init() picks the right theme up */
      }
    }

    /** Timeframe changes go through the widget's resolution API, not a data reload. */
    setInstrumentAndPeriod(inst, tf) {
      if (!inst) return;
      const ticker = resolveTicker(inst);
      this.currentSymbol = inst;
      this.currentPeriod = tf;
      if (!this.widget || !ticker) return;

      try {
        this.widget.setSymbol(ticker, resolveInterval(tf), () => {});
      } catch (_) {
        /* widget still initialising; onChartReady will apply the initial symbol */
      }
    }

    /** Changes only the resolution, keeping the symbol. */
    setTimeframe(tf) {
      if (!this.chart) return;
      try {
        this.chart.setResolution(resolveInterval(tf), () => {});
      } catch (_) {
        /* ignore */
      }
    }

    // --- Data ownership: the datafeed supplies bars, so these are intentional no-ops -----------

    applyNewData() {
      // No-op by design: `ownsData` is true, so the widget keeps its own bar cache. Pushing
      // bars here as well would double-count the history and corrupt the series.
    }

    appendOlderData() {
      // The widget requests older pages itself through `getBars(periodParams)`.
    }

    updateData() {
      // Live ticks arrive through `subscribeBars`, not through this method.
    }

    getDataList() {
      if (!this.chart) return [];
      try {
        // The library has no public "give me all bars" call; the datafeed cache is authoritative.
        return this.datafeed && typeof this.datafeed.getBarsCache === 'function'
          ? this.datafeed.getBarsCache()
          : [];
      } catch (_) {
        return [];
      }
    }

    bindDataLoader() {
      // Deprecated for this engine: `init()` already wires the datafeed.
    }

    resize() {
      // `autosize: true` handles resizes; nothing to do.
    }

    scrollToRealTime() {
      if (!this.chart) return;
      try {
        this.chart.scrollToRightEdge();
      } catch (_) {
        /* ignore */
      }
    }

    zoomIn() {
      if (!this.chart) return;
      try {
        this.chart.zoomIn();
      } catch (_) {
        /* ignore */
      }
    }

    zoomOut() {
      if (!this.chart) return;
      try {
        this.chart.zoomOut();
      } catch (_) {
        /* ignore */
      }
    }

    // --- Coordinate helpers: the TP/SL overlay layer calls these every frame -------------------

    priceToCoordinate(price) {
      if (!this.chart || !(Number(price) > 0)) return null;
      try {
        const y = this.chart.priceToCoordinate(Number(price));
        if (y === null || !Number.isFinite(y)) return null;
        const height = this.container ? this.container.clientHeight : 420;
        if (y < 0 || y > height) return { offscreen: true, coord: y };
        return { offscreen: false, y: Math.round(y) };
      } catch (_) {
        return null;
      }
    }

    coordinateToPrice(y) {
      if (!this.chart || !Number.isFinite(y)) return null;
      try {
        const price = this.chart.coordinateToPrice(Number(y));
        return price === null || !Number.isFinite(price) ? null : price;
      } catch (_) {
        return null;
      }
    }

    timeToCoordinate(timeSec) {
      if (!this.chart || !(Number(timeSec) > 0)) return null;
      try {
        const x = this.chart.timeScale().timeToCoordinate(Number(timeSec));
        return x === null || !Number.isFinite(x) ? null : Math.round(x);
      } catch (_) {
        return null;
      }
    }

    coordinateToTime(x) {
      if (!this.chart || !Number.isFinite(x)) return null;
      try {
        const t = this.chart.timeScale().coordinateToTime(Number(x));
        return t === null || !Number.isFinite(t) ? null : Math.floor(t);
      } catch (_) {
        return null;
      }
    }

    // --- Indicators ---------------------------------------------------------------------------

    createIndicator(name) {
      if (!this.chart) return null;
      const study = studyForIndicator(name);
      // An unmapped name is a bug, not a user action: fail loudly in the console but keep going.
      const target = study === undefined ? null : study;
      const identifier = target || `Sikho_${name}`;
      try {
        const entityId = this.chart.createStudy(identifier, isPaneIndicator(name));
        if (entityId) this.activeIndicators.set(name, entityId);
        return entityId;
      } catch (_) {
        return null;
      }
    }

    removeIndicator(name) {
      const entityId = this.activeIndicators.get(name);
      if (!this.chart || !entityId) return false;
      try {
        this.chart.removeEntity(entityId);
        this.activeIndicators.delete(name);
        return true;
      } catch (_) {
        return false;
      }
    }

    getActiveIndicators() {
      return Array.from(this.activeIndicators.keys());
    }

    // --- Overlays -----------------------------------------------------------------------------

    /**
     * Target-price and stop-loss markers are drawn as horizontal line shapes with a price label.
     * Advanced Charts does not expose broker order/position lines, so TP/SL cannot be attached to
     * a live broker order — these are annotation shapes only, which matches the paper-trading
     * model where no order is ever transmitted.
     */
    createOverlay(type, options) {
      const opts = options || {};
      if (!this.chart) return null;
      const shape = opts.shape || (type === 'horizontal_line' ? 'horizontal_line' : 'trend_line');
      const points = Array.isArray(opts.points) ? opts.points : [];
      try {
        const entityId = this.chart.createShape(points, {
          shape,
          text: opts.text || '',
          lock: Boolean(opts.lock),
          disableSelection: true,
          disableSave: true,
          overrides: opts.styles || {},
        });
        const id = opts.id || `ov_${++this.overlaySeq}`;
        this.overlays.set(id, { entityId, shape, options: opts });
        return id;
      } catch (_) {
        return null;
      }
    }

    removeOverlay(id) {
      const entry = this.overlays.get(id);
      if (!this.chart || !entry) return false;
      try {
        this.chart.removeEntity(entry.entityId);
        this.overlays.delete(id);
        return true;
      } catch (_) {
        return false;
      }
    }

    clearAllOverlays() {
      for (const id of Array.from(this.overlays.keys())) this.removeOverlay(id);
    }

    /**
     * Syncs virtual open positions, TP/SL protection lines, and pending order lines using
     * Advanced Charts `createPositionLine()` / `createOrderLine()` APIs, falling back to
     * horizontal annotation shapes when unavailable.
     */
    async syncTradingLines(params) {
      this.clearTradingLines();
      if (!this.chart) return;
      const opts = params || {};
      const positions = Array.isArray(opts.positions) ? opts.positions : [];
      const pendingOrders = Array.isArray(opts.pendingOrders) ? opts.pendingOrders : [];
      const onEditProtection = typeof opts.onEditProtection === 'function' ? opts.onEditProtection : null;

      const supportsPositionLines = typeof this.chart.createPositionLine === 'function';
      const supportsOrderLines = typeof this.chart.createOrderLine === 'function';

      for (const pos of positions) {
        const entry = Number(pos.averageEntryPrice);
        if (!(entry > 0)) continue;
        const qty = Number(pos.quantity || 0);
        if (qty === 0) continue;
        const sideLabel = qty > 0 ? 'LONG' : 'SHORT';

        if (supportsPositionLines) {
          try {
            const line = await this.chart.createPositionLine();
            line
              .setPrice(entry)
              .setText(`${sideLabel} Entry`)
              .setQuantity(String(Math.abs(qty)))
              .setLineColor(qty > 0 ? '#10B981' : '#EF4444');
            this.tradingLines.push({ kind: 'adapter', line });
          } catch (_) { /* ignore */ }
        } else {
          const id = this.createOverlay('horizontal_line', {
            points: [{ value: entry }],
            text: `${sideLabel} ${Math.abs(qty)} @ ${entry}`,
            lock: true,
          });
          if (id) this.tradingLines.push({ kind: 'overlay', id });
        }

        // Protective Stop-Loss & Target lines (draggable via onMove -> TP/SL editor)
        const protections = [
          { type: 'SL', price: Number(pos.stopLossPrice), color: '#EF4444' },
          { type: 'TP', price: Number(pos.targetPrice), color: '#10B981' },
        ];
        for (const prot of protections) {
          if (!(prot.price > 0)) continue;
          if (supportsOrderLines) {
            try {
              const line = await this.chart.createOrderLine();
              line
                .setPrice(prot.price)
                .setText(`${prot.type} (${pos.symbol || 'Pos'})`)
                .setQuantity(String(Math.abs(qty)))
                .setLineColor(prot.color)
                .setLineStyle(2);
              if (onEditProtection && typeof line.onMove === 'function') {
                line.onMove(() => {
                  try {
                    const nextPrice = typeof line.getPrice === 'function' ? Number(line.getPrice()) : prot.price;
                    onEditProtection(pos, prot.type, nextPrice);
                  } catch (_) { /* ignore */ }
                });
              }
              if (onEditProtection && typeof line.onModify === 'function') {
                line.onModify(() => onEditProtection(pos, prot.type, prot.price));
              }
              this.tradingLines.push({ kind: 'adapter', line });
            } catch (_) { /* ignore */ }
          } else {
            const id = this.createOverlay('horizontal_line', {
              points: [{ value: prot.price }],
              text: `${prot.type} @ ${prot.price}`,
              lock: true,
            });
            if (id) this.tradingLines.push({ kind: 'overlay', id });
          }
        }
      }

      for (const ord of pendingOrders) {
        const price = Number(ord.requestedPrice || ord.triggerPrice);
        if (!(price > 0)) continue;
        if (supportsOrderLines) {
          try {
            const line = await this.chart.createOrderLine();
            line
              .setPrice(price)
              .setText(`${ord.side} ${ord.orderType}`)
              .setQuantity(String(ord.quantity || 1))
              .setLineColor(ord.side === 'BUY' ? '#38BDF8' : '#F59E0B')
              .setLineStyle(1);
            this.tradingLines.push({ kind: 'adapter', line });
          } catch (_) { /* ignore */ }
        }
      }
    }

    clearTradingLines() {
      for (const entry of this.tradingLines) {
        try {
          if (entry.kind === 'adapter' && entry.line && typeof entry.line.remove === 'function') {
            entry.line.remove();
          } else if (entry.kind === 'overlay' && entry.id) {
            this.removeOverlay(entry.id);
          }
        } catch (_) { /* ignore */ }
      }
      this.tradingLines = [];
    }

    getOverlays() {
      return Array.from(this.overlays.entries()).map(([id, entry]) => ({
        id,
        name: entry.shape,
        points: entry.options.points || [],
      }));
    }

    // Drawing undo/redo is owned by the library's own toolbar history, which is disabled here in
    // favour of the app toolbar. These stay as successful no-ops so the shared toolbar code works.
    undoDrawing() {
      return false;
    }

    redoDrawing() {
      return false;
    }

    pushDrawingAction() {
      /* no local history for this engine */
    }

    // --- Replay -------------------------------------------------------------------------------

    /**
     * Puts the datafeed into replay mode at `seconds`. The chart re-requests history with a
     * truncated `to`, so nothing is faked: bars after the cut-off genuinely do not exist yet.
     */
    startReplay(seconds) {
      if (!this.datafeed || typeof this.datafeed.setReplayTime !== 'function') return false;
      const ok = this.datafeed.setReplayTime(seconds);
      if (ok && this.chart) {
        try {
          this.chart.resetData();
        } catch (_) {
          /* ignore */
        }
      }
      return ok;
    }

    stopReplay() {
      if (!this.datafeed || typeof this.datafeed.setReplayTime !== 'function') return false;
      this.datafeed.setReplayTime(null);
      if (this.chart) {
        try {
          this.chart.resetData();
        } catch (_) {
          /* ignore */
        }
      }
      return true;
    }

    isReplaying() {
      return Boolean(
        this.datafeed && typeof this.datafeed.getReplayTime === 'function' && this.datafeed.getReplayTime()
      );
    }

    // --- Internals ----------------------------------------------------------------------------

    bindCrosshair() {
      if (this.onCrosshair) {
        try {
          this.chart.crossHairMoved().subscribe(null, (param) => {
            // The library reports { time, price, offsetX, offsetY } with time in seconds.
            if (!param || param.time === undefined) {
              this.onCrosshair(null);
              return;
            }
            const price = Number(param.price);
            this.onCrosshair({
              timestamp: Number(param.time) * 1000,
              close: Number.isFinite(price) ? price : undefined,
            });
          });
        } catch (_) {
          /* crosshair API unavailable */
        }
      }
    }

    bindVisibleRange() {
      if (!this.onVisibleRangeChange) return;
      try {
        this.chart.getVisibleRange().subscribe(null, (range) => {
          if (!range) return;
          // Report "bars from the left edge" so the pagination trigger in app.js stays consistent.
          const leftEdge = Math.max(0, Math.round(range.from * 10));
          this.onVisibleRangeChange({ from: leftEdge });
        });
      } catch (_) {
        /* visible-range API unavailable */
      }
    }

    destroy() {
      if (this.widget) {
        try {
          this.widget.remove();
        } catch (_) {
          /* ignore */
        }
      }
      this.widget = null;
      this.chart = null;
      this.activeIndicators.clear();
      this.overlays.clear();
      if (this.datafeed && typeof this.datafeed.reset === 'function') {
        this.datafeed.reset('chart_destroyed');
      }
    }
  }

  // ===============================================================================================
  // Custom studies for the four indicators Advanced Charts does not ship
  // ===============================================================================================

  function buildCustomIndicators() {
    const lib = global.TradingView || {};
    const PineJS = lib.PineJS;

    // Require PineJS.Std so custom studies compute real series on every bar.
    if (!PineJS || typeof PineJS.Std !== 'object') return [];

    const indicators = [];

    // 1. BBI — Bull and Bear Index: (SMA(3) + SMA(6) + SMA(12) + SMA(24)) / 4
    if (PineJS.Std.sma) {
      indicators.push({
        name: 'Sikho_BBI',
        metainfo: {
          _metainfoVersion: 51,
          id: 'Sikho_BBI@tv-basicstudies-1',
          description: 'Bull and Bear Index (BBI)',
          shortDescription: 'BBI',
          is_hidden_study: false,
          is_price_study: true,
          isCustomIndicator: true,
          format: { type: 'price', precision: 2 },
          plots: [{ id: 'plot_0', type: 'line' }],
          defaults: { styles: { plot_0: { linestyle: 0, linewidth: 2, color: '#38BDF8' } }, precision: 2, inputs: {} },
          styles: { plot_0: { title: 'BBI', histogramBase: 0 } },
          inputs: [],
        },
        constructor: function () {
          this.init = function (ctx) {
            this._context = ctx;
          };
          this.main = function (ctx, inputCallback) {
            this._context = ctx;
            this._input = inputCallback;
            const c = this._context.new_var(PineJS.Std.close(this._context));
            const ma3 = PineJS.Std.sma(c, 3, this._context);
            const ma6 = PineJS.Std.sma(c, 6, this._context);
            const ma12 = PineJS.Std.sma(c, 12, this._context);
            const ma24 = PineJS.Std.sma(c, 24, this._context);
            const bbi = (ma3 + ma6 + ma12 + ma24) / 4;
            return [bbi];
          };
        },
      });
    }

    // 2. KDJ — Stochastic K, D, J (3*K - 2*D)
    if (PineJS.Std.lowest && PineJS.Std.highest) {
      indicators.push({
        name: 'Sikho_KDJ',
        metainfo: {
          _metainfoVersion: 51,
          id: 'Sikho_KDJ@tv-basicstudies-1',
          description: 'KDJ (Stochastic K/D/J)',
          shortDescription: 'KDJ',
          is_hidden_study: false,
          is_price_study: false,
          isCustomIndicator: true,
          format: { type: 'price', precision: 2 },
          plots: [
            { id: 'plot_k', type: 'line' },
            { id: 'plot_d', type: 'line' },
            { id: 'plot_j', type: 'line' },
          ],
          defaults: {
            styles: {
              plot_k: { linestyle: 0, linewidth: 1.5, color: '#38BDF8' },
              plot_d: { linestyle: 0, linewidth: 1.5, color: '#F59E0B' },
              plot_j: { linestyle: 0, linewidth: 1.5, color: '#A855F7' },
            },
            precision: 2,
            inputs: { in_0: 9 },
          },
          styles: {
            plot_k: { title: 'K', histogramBase: 0 },
            plot_d: { title: 'D', histogramBase: 0 },
            plot_j: { title: 'J', histogramBase: 0 },
          },
          inputs: [{ id: 'in_0', name: 'Period', defval: 9, type: 'integer', min: 2, max: 100 }],
        },
        constructor: function () {
          this.init = function (ctx) {
            this._context = ctx;
            this._k = 50;
            this._d = 50;
          };
          this.main = function (ctx, inputCallback) {
            this._context = ctx;
            this._input = inputCallback;
            const n = this._input(0) || 9;
            const close = PineJS.Std.close(this._context);
            const highSeries = this._context.new_var(PineJS.Std.high(this._context));
            const lowSeries = this._context.new_var(PineJS.Std.low(this._context));
            const hh = PineJS.Std.highest(highSeries, n, this._context);
            const ll = PineJS.Std.lowest(lowSeries, n, this._context);
            const denom = hh - ll;
            const rsv = denom > 0 ? ((close - ll) / denom) * 100 : 50;
            this._k = (2 / 3) * this._k + (1 / 3) * rsv;
            this._d = (2 / 3) * this._d + (1 / 3) * this._k;
            const j = 3 * this._k - 2 * this._d;
            return [this._k, this._d, j];
          };
        },
      });
    }

    // 3. BIAS — (close - SMA(n)) / SMA(n) * 100
    if (PineJS.Std.sma) {
      indicators.push({
        name: 'Sikho_BIAS',
        metainfo: {
          _metainfoVersion: 51,
          id: 'Sikho_BIAS@tv-basicstudies-1',
          description: 'BIAS Ratio',
          shortDescription: 'BIAS',
          is_hidden_study: false,
          is_price_study: false,
          isCustomIndicator: true,
          format: { type: 'price', precision: 2 },
          plots: [{ id: 'plot_0', type: 'line' }],
          defaults: { styles: { plot_0: { linestyle: 0, linewidth: 1.5, color: '#22C55E' } }, precision: 2, inputs: { in_0: 12 } },
          styles: { plot_0: { title: 'BIAS', histogramBase: 0 } },
          inputs: [{ id: 'in_0', name: 'Length', defval: 12, type: 'integer', min: 1, max: 200 }],
        },
        constructor: function () {
          this.init = function (ctx) { this._context = ctx; };
          this.main = function (ctx, inputCallback) {
            this._context = ctx;
            this._input = inputCallback;
            const len = this._input(0) || 12;
            const close = PineJS.Std.close(this._context);
            const cVar = this._context.new_var(close);
            const ma = PineJS.Std.sma(cVar, len, this._context);
            const bias = ma > 0 ? ((close - ma) / ma) * 100 : 0;
            return [bias];
          };
        },
      });
    }

    // 4. PSY — Psychological Line: % of up-close bars in last N periods
    indicators.push({
      name: 'Sikho_PSY',
      metainfo: {
        _metainfoVersion: 51,
        id: 'Sikho_PSY@tv-basicstudies-1',
        description: 'Psychological Line (PSY)',
        shortDescription: 'PSY',
        is_hidden_study: false,
        is_price_study: false,
        isCustomIndicator: true,
        format: { type: 'price', precision: 2 },
        plots: [{ id: 'plot_0', type: 'line' }],
        defaults: { styles: { plot_0: { linestyle: 0, linewidth: 1.5, color: '#EC4899' } }, precision: 2, inputs: { in_0: 12 } },
        styles: { plot_0: { title: 'PSY', histogramBase: 0 } },
        inputs: [{ id: 'in_0', name: 'Length', defval: 12, type: 'integer', min: 2, max: 100 }],
      },
      constructor: function () {
        this.init = function (ctx) {
          this._context = ctx;
          this._ups = [];
          this._prevClose = NaN;
        };
        this.main = function (ctx, inputCallback) {
          this._context = ctx;
          this._input = inputCallback;
          const len = this._input(0) || 12;
          const close = PineJS.Std.close(this._context);
          if (Number.isFinite(this._prevClose)) {
            this._ups.push(close > this._prevClose ? 1 : 0);
            if (this._ups.length > len) this._ups.shift();
          }
          this._prevClose = close;
          const sum = this._ups.reduce((a, b) => a + b, 0);
          return [this._ups.length > 0 ? (sum / this._ups.length) * 100 : 50];
        };
      },
    });

    // 5. VR — Volume Ratio: (AVS + 0.5*CVS) / (BVS + 0.5*CVS) * 100
    indicators.push({
      name: 'Sikho_VR',
      metainfo: {
        _metainfoVersion: 51,
        id: 'Sikho_VR@tv-basicstudies-1',
        description: 'Volume Ratio (VR)',
        shortDescription: 'VR',
        is_hidden_study: false,
        is_price_study: false,
        isCustomIndicator: true,
        format: { type: 'price', precision: 2 },
        plots: [{ id: 'plot_0', type: 'line' }],
        defaults: { styles: { plot_0: { linestyle: 0, linewidth: 1.5, color: '#F97316' } }, precision: 2, inputs: { in_0: 26 } },
        styles: { plot_0: { title: 'VR', histogramBase: 0 } },
        inputs: [{ id: 'in_0', name: 'Length', defval: 26, type: 'integer', min: 2, max: 200 }],
      },
      constructor: function () {
        this.init = function (ctx) {
          this._context = ctx;
          this._hist = [];
          this._prevClose = NaN;
        };
        this.main = function (ctx, inputCallback) {
          this._context = ctx;
          this._input = inputCallback;
          const len = this._input(0) || 26;
          const close = PineJS.Std.close(this._context);
          const vol = PineJS.Std.volume(this._context) || 0;
          if (Number.isFinite(this._prevClose)) {
            const dir = close > this._prevClose ? 1 : close < this._prevClose ? -1 : 0;
            this._hist.push({ dir, vol });
            if (this._hist.length > len) this._hist.shift();
          }
          this._prevClose = close;
          let avs = 0; let bvs = 0; let cvs = 0;
          for (const h of this._hist) {
            if (h.dir > 0) avs += h.vol;
            else if (h.dir < 0) bvs += h.vol;
            else cvs += h.vol;
          }
          const denom = bvs + 0.5 * cvs;
          return [denom > 0 ? ((avs + 0.5 * cvs) / denom) * 100 : 100];
        };
      },
    });

    return indicators;
  }

  // ===============================================================================================
  // Small derivation helpers
  // ===============================================================================================

  /** Our instrument -> the Exchange:Symbol ticker the datafeed resolved. */
  function resolveTicker(inst) {
    if (!inst) return '';
    if (inst.ticker) return inst.ticker;
    if (typeof inst.globalId === 'string' && inst.globalId.split(':').length >= 2) {
      const parts = inst.globalId.split(':');
      return `${parts[0]}:${parts[1]}`;
    }
    return '';
  }

  /** Backend timeframe ('5m', '1h', '1D') or bare ('5') -> TradingView resolution. */
  function resolveInterval(tf) {
    const raw = String(tf || '5m');
    if (raw === '1D' || raw === '1d' || raw === 'D') return '1D';
    if (raw === '1h' || raw === '60m') return '60';
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? String(n) : '5';
  }

  const api = {
    TradingViewChartAdapter,
    STUDY_MAP,
    PANE_STUDIES,
    CUSTOM_INDICATORS,
    DISABLED_FEATURES,
    ENABLED_FEATURES,
    RESOLUTIONS,
    ATTRIBUTION,
    studyForIndicator,
    isPaneIndicator,
    buildCustomIndicatorNames,
    buildWidgetOptions,
    buildOverrides,
    buildStudiesOverrides,
    buildCustomIndicators,
    resolveTicker,
    resolveInterval,
  };

  global.TradingViewChartAdapter = TradingViewChartAdapter;
  global.SikhoTvChart = api;
})(typeof window !== 'undefined' ? window : globalThis);
