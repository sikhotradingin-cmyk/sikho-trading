/**
 * Sikho Trading — TradingView Charting Library Registry & Adapter Manager
 *
 * Uses TradingView Advanced Charts (`charting_library` / `chart-tv.js`) exclusively.
 */
(function (global) {
  'use strict';

  const ENGINE_TV = 'chartinglibrary';
  const STORAGE_KEY_INDICATORS = 'tz_tv_indicators_v3';
  const STORAGE_KEY_FAVORITES = 'tz_tv_favorites_v3';

  // Indicator Registry with detailed category, param schemas and descriptions
  const INDICATOR_REGISTRY = {
    // --- Main Chart Overlays ---
    MA: {
      name: 'MA',
      label: 'Moving Average (MA)',
      category: 'main',
      series: 'price',
      isStack: true,
      description: 'Arithmetic mean of closing prices across multiple lookback periods.',
      requiresVolume: false,
      defaultParams: [5, 10, 20, 50],
      paramDefs: [
        { name: 'MA 1', min: 1, max: 500, step: 1 },
        { name: 'MA 2', min: 1, max: 500, step: 1 },
        { name: 'MA 3', min: 1, max: 500, step: 1 },
        { name: 'MA 4', min: 1, max: 500, step: 1 },
      ],
    },
    EMA: {
      name: 'EMA',
      label: 'Exponential Moving Average (EMA)',
      category: 'main',
      series: 'price',
      isStack: true,
      description: 'Weighted moving average giving higher priority to recent price action.',
      requiresVolume: false,
      defaultParams: [9, 21, 55],
      paramDefs: [
        { name: 'Short EMA', min: 1, max: 500, step: 1 },
        { name: 'Medium EMA', min: 1, max: 500, step: 1 },
        { name: 'Long EMA', min: 1, max: 500, step: 1 },
      ],
    },
    BOLL: {
      name: 'BOLL',
      label: 'Bollinger Bands (BOLL)',
      category: 'main',
      series: 'price',
      isStack: true,
      description: 'Volatility bands placed above and below a moving average (Mid, Upper, Lower).',
      requiresVolume: false,
      defaultParams: [20, 2],
      paramDefs: [
        { name: 'Period', min: 2, max: 200, step: 1 },
        { name: 'StdDev Multiplier', min: 0.5, max: 10, step: 0.1 },
      ],
    },
    SAR: {
      name: 'SAR',
      label: 'Parabolic SAR',
      category: 'main',
      series: 'price',
      isStack: true,
      description: 'Stop and Reverse dots identifying trailing trend direction and exits.',
      requiresVolume: false,
      defaultParams: [2, 2, 20],
      paramDefs: [
        { name: 'Start Factor (%)', min: 1, max: 20, step: 1 },
        { name: 'Step Factor (%)', min: 1, max: 20, step: 1 },
        { name: 'Max Factor (%)', min: 10, max: 100, step: 1 },
      ],
    },
    VWAP: {
      name: 'VWAP',
      label: 'Session VWAP',
      category: 'main',
      series: 'price',
      isStack: true,
      description: 'Intraday Volume-Weighted Average Price anchored to the Indian market session open (09:15 IST).',
      requiresVolume: true,
      defaultParams: [],
      paramDefs: [],
    },
    BBI: {
      name: 'BBI',
      label: 'Bull and Bear Index',
      category: 'main',
      series: 'price',
      isStack: true,
      description: 'Multi-period composite moving average tracking broader market bias.',
      requiresVolume: false,
      defaultParams: [3, 6, 12, 24],
      paramDefs: [
        { name: 'P1', min: 1, max: 100, step: 1 },
        { name: 'P2', min: 1, max: 100, step: 1 },
        { name: 'P3', min: 1, max: 100, step: 1 },
        { name: 'P4', min: 1, max: 100, step: 1 },
      ],
    },
    SMA: {
      name: 'SMA',
      label: 'Smoothed Moving Average (SMA)',
      category: 'main',
      series: 'price',
      isStack: true,
      description: 'Smoothed simple moving average with weight factor.',
      requiresVolume: false,
      defaultParams: [12, 2],
      paramDefs: [
        { name: 'Period', min: 2, max: 200, step: 1 },
        { name: 'Weight', min: 1, max: 10, step: 1 },
      ],
    },

    // --- Oscillators (Lower Sub-Panes) ---
    RSI: {
      name: 'RSI',
      label: 'Relative Strength Index (RSI)',
      category: 'oscillator',
      series: 'normal',
      isStack: false,
      description: 'Momentum oscillator measuring the speed and change of price moves (0-100).',
      requiresVolume: false,
      defaultParams: [14],
      paramDefs: [{ name: 'Period', min: 2, max: 100, step: 1 }],
    },
    MACD: {
      name: 'MACD',
      label: 'MACD (Trend & Momentum)',
      category: 'oscillator',
      series: 'normal',
      isStack: false,
      description: 'Moving Average Convergence Divergence with Signal Line and Histogram.',
      requiresVolume: false,
      defaultParams: [12, 26, 9],
      paramDefs: [
        { name: 'Fast Period', min: 2, max: 100, step: 1 },
        { name: 'Slow Period', min: 5, max: 200, step: 1 },
        { name: 'Signal Period', min: 2, max: 100, step: 1 },
      ],
    },
    KDJ: {
      name: 'KDJ',
      label: 'KDJ (Stochastic Oscillator)',
      category: 'oscillator',
      series: 'normal',
      isStack: false,
      description: 'Fast momentum oscillator identifying short-term overbought/oversold turns.',
      requiresVolume: false,
      defaultParams: [9, 3, 3],
      paramDefs: [
        { name: 'Period', min: 2, max: 100, step: 1 },
        { name: 'M1', min: 1, max: 50, step: 1 },
        { name: 'M2', min: 1, max: 50, step: 1 },
      ],
    },
    ATR: {
      name: 'ATR',
      label: 'Average True Range (ATR)',
      category: 'oscillator',
      series: 'normal',
      isStack: false,
      description: 'Wilder volatility gauge measuring absolute candle range in INR.',
      requiresVolume: false,
      defaultParams: [14],
      paramDefs: [{ name: 'Period', min: 2, max: 100, step: 1 }],
    },
    CCI: {
      name: 'CCI',
      label: 'Commodity Channel Index',
      category: 'oscillator',
      series: 'normal',
      isStack: false,
      description: 'Identifies cyclical price trends and deviations from statistical means.',
      requiresVolume: false,
      defaultParams: [20],
      paramDefs: [{ name: 'Period', min: 2, max: 200, step: 1 }],
    },
    WR: {
      name: 'WR',
      label: 'Williams %R',
      category: 'oscillator',
      series: 'normal',
      isStack: false,
      description: 'Momentum indicator reflecting the market close relative to the high-low range.',
      requiresVolume: false,
      defaultParams: [14],
      paramDefs: [{ name: 'Period', min: 2, max: 100, step: 1 }],
    },
    BIAS: {
      name: 'BIAS',
      label: 'BIAS Ratio',
      category: 'oscillator',
      series: 'normal',
      isStack: false,
      description: 'Percentage deviation of current price from moving averages.',
      requiresVolume: false,
      defaultParams: [6, 12, 24],
      paramDefs: [
        { name: 'Period 1', min: 1, max: 100, step: 1 },
        { name: 'Period 2', min: 1, max: 100, step: 1 },
        { name: 'Period 3', min: 1, max: 100, step: 1 },
      ],
    },
    AO: {
      name: 'AO',
      label: 'Awesome Oscillator (Bill Williams)',
      category: 'oscillator',
      series: 'normal',
      isStack: false,
      description: 'Market momentum calculated from the difference of 5 and 34 period midpoints.',
      requiresVolume: false,
      defaultParams: [],
      paramDefs: [],
    },
    MTM: {
      name: 'MTM',
      label: 'Momentum (MTM)',
      category: 'oscillator',
      series: 'normal',
      isStack: false,
      description: 'Measures rate of price change by comparing current close to N bars back.',
      requiresVolume: false,
      defaultParams: [12, 6],
      paramDefs: [
        { name: 'Momentum Period', min: 1, max: 100, step: 1 },
        { name: 'Signal Period', min: 1, max: 50, step: 1 },
      ],
    },
    ROC: {
      name: 'ROC',
      label: 'Price Rate of Change',
      category: 'oscillator',
      series: 'normal',
      isStack: false,
      description: 'Percentage difference between current price and price N bars ago.',
      requiresVolume: false,
      defaultParams: [12, 6],
      paramDefs: [
        { name: 'ROC Period', min: 1, max: 100, step: 1 },
        { name: 'Signal Period', min: 1, max: 50, step: 1 },
      ],
    },
    PSY: {
      name: 'PSY',
      label: 'Psychological Line',
      category: 'oscillator',
      series: 'normal',
      isStack: false,
      description: 'Ratio of advancing bars to total bars over the chosen window.',
      requiresVolume: false,
      defaultParams: [12, 6],
      paramDefs: [
        { name: 'PSY Period', min: 2, max: 100, step: 1 },
        { name: 'Signal Period', min: 1, max: 50, step: 1 },
      ],
    },

    // --- Volume Indicators ---
    VOL: {
      name: 'VOL',
      label: 'Trading Volume & MAs',
      category: 'volume',
      series: 'normal',
      isStack: false,
      description: 'Traded volume bars with short and medium moving average overlays.',
      requiresVolume: true,
      defaultParams: [5, 10],
      paramDefs: [
        { name: 'MA 1', min: 1, max: 100, step: 1 },
        { name: 'MA 2', min: 1, max: 100, step: 1 },
      ],
    },
    OBV: {
      name: 'OBV',
      label: 'On-Balance Volume (OBV)',
      category: 'volume',
      series: 'normal',
      isStack: false,
      description: 'Cumulative volume indicator relating volume flow to price changes.',
      requiresVolume: true,
      defaultParams: [30],
      paramDefs: [{ name: 'MA Period', min: 2, max: 100, step: 1 }],
    },
    VR: {
      name: 'VR',
      label: 'Volume Ratio',
      category: 'volume',
      series: 'normal',
      isStack: false,
      description: 'Measures ratio of upward volume to downward volume.',
      requiresVolume: true,
      defaultParams: [26, 6],
      paramDefs: [
        { name: 'VR Period', min: 2, max: 100, step: 1 },
        { name: 'Signal Period', min: 1, max: 50, step: 1 },
      ],
    },
    PVT: {
      name: 'PVT',
      label: 'Price and Volume Trend',
      category: 'volume',
      series: 'normal',
      isStack: false,
      description: 'Cumulative volume line scaled by fractional price changes.',
      requiresVolume: true,
      defaultParams: [],
      paramDefs: [],
    },
    EMV: {
      name: 'EMV',
      label: 'Ease of Movement (EMV)',
      category: 'volume',
      series: 'normal',
      isStack: false,
      description: 'Quantifies price movement relative to volume required.',
      requiresVolume: true,
      defaultParams: [14, 9],
      paramDefs: [
        { name: 'EMV Period', min: 2, max: 100, step: 1 },
        { name: 'Signal Period', min: 1, max: 50, step: 1 },
      ],
    },
  };

  // Drawing Tools Categorized Palette
  const DRAWING_TOOL_CATEGORIES = [
    {
      id: 'lines',
      title: 'Lines & Rays',
      tools: [
        { id: 'horizontalStraightLine', name: 'Horizontal Line', icon: '—', desc: 'Infinite horizontal support/resistance' },
        { id: 'horizontalRayLine', name: 'Horizontal Ray', icon: '→', desc: 'Single-direction horizontal ray' },
        { id: 'horizontalSegment', name: 'Horizontal Segment', icon: '–', desc: 'Bounded horizontal price segment' },
        { id: 'straightLine', name: 'Trend Line', icon: '╱', desc: 'Two-point infinite trend line' },
        { id: 'rayLine', name: 'Trend Ray', icon: '↗', desc: 'Two-point trend ray from origin' },
        { id: 'segment', name: 'Trend Segment', icon: '•—•', desc: 'Bounded segment between two points' },
        { id: 'verticalStraightLine', name: 'Vertical Line', icon: '│', desc: 'Time axis separator' },
      ],
    },
    {
      id: 'channels',
      title: 'Channels & Fibonacci',
      tools: [
        { id: 'parallelStraightLine', name: 'Parallel Channel', icon: '∥', desc: 'Three-point parallel trend channel' },
        { id: 'priceChannelLine', name: 'Price Channel', icon: '▰', desc: 'Bounded price channel' },
        { id: 'fibonacciLine', name: 'Fibonacci Retracement', icon: '≡', desc: 'Standard Fib levels (0.236, 0.382, 0.5, 0.618)' },
      ],
    },
    {
      id: 'zones',
      title: 'Zones & Shapes',
      tools: [
        { id: 'rectZone', name: 'Rectangle Zone', icon: '▭', desc: 'Supply / demand consolidation box' },
        { id: 'circleZone', name: 'Circle Zone', icon: '○', desc: 'Circular pivot target zone' },
      ],
    },
    {
      id: 'measurement',
      title: 'Measurement & Risk/Reward',
      tools: [
        { id: 'priceMeasurement', name: 'Measure Price & Bars', icon: '📐', desc: 'Measures points, %, bars, and duration' },
        { id: 'riskRewardLong', name: 'Long Risk/Reward', icon: '📈', desc: 'Visual long planning: Entry, TP, SL, R:R ratio' },
        { id: 'riskRewardShort', name: 'Short Risk/Reward', icon: '📉', desc: 'Visual short planning: Entry, TP, SL, R:R ratio' },
      ],
    },
    {
      id: 'annotations',
      title: 'Annotations & Tags',
      tools: [
        { id: 'brush', name: 'Freehand Brush', icon: '✏', desc: 'Freeform path sketching on chart' },
        { id: 'simpleAnnotation', name: 'Text Note', icon: '📝', desc: 'Text label anchored to price & candle' },
        { id: 'simpleTag', name: 'Price Tag', icon: '🏷', desc: 'Compact callout tag with price level' },
      ],
    },
  ];

  const SikhoChartAdapter = {
    INDICATOR_REGISTRY,
    DRAWING_TOOL_CATEGORIES,

    isTradingViewAvailable() {
      return Boolean(global.TradingView && typeof global.TradingView.widget === 'function');
    },

    getEngine() {
      return ENGINE_TV;
    },

    setEngine(_engine) {
      // TradingView Advanced Charts is the sole chart engine.
    },

    getDefaultEngine() {
      return ENGINE_TV;
    },

    getThemeColors(isDark) {
      return {
        background: isDark ? '#0B1220' : '#F6F8FC',
      };
    },

    setTheme(isDark) {
      const adp = global.activeChartAdapter;
      if (adp && typeof adp.setTheme === 'function') {
        adp.setTheme(isDark);
      }
    },

    createAdapter() {
      if (typeof global.TradingViewChartAdapter === 'function') {
        return new global.TradingViewChartAdapter();
      }
      return null;
    },

    getUserIndicatorSettings(userId) {
      const key = `${STORAGE_KEY_INDICATORS}_${userId || 'anon'}`;
      try {
        const raw = localStorage.getItem(key);
        if (raw) return JSON.parse(raw);
      } catch {}
      return {
        active: ['BOLL', 'RSI'],
        params: {
          BOLL: [20, 2],
          RSI: [14],
        },
      };
    },

    saveUserIndicatorSettings(userId, settings) {
      const key = `${STORAGE_KEY_INDICATORS}_${userId || 'anon'}`;
      try {
        localStorage.setItem(key, JSON.stringify(settings));
      } catch {}
    },

    getUserFavorites(userId) {
      const key = `${STORAGE_KEY_FAVORITES}_${userId || 'anon'}`;
      try {
        const raw = localStorage.getItem(key);
        if (raw) return JSON.parse(raw);
      } catch {}
      return ['MA', 'EMA', 'BOLL', 'RSI', 'MACD', 'VWAP', 'ATR', 'VOL'];
    },

    saveUserFavorites(userId, favs) {
      const key = `${STORAGE_KEY_FAVORITES}_${userId || 'anon'}`;
      try {
        localStorage.setItem(key, JSON.stringify(favs));
      } catch {}
    },

    toggleUserFavorite(userId, name) {
      const cur = this.getUserFavorites(userId);
      const next = cur.includes(name) ? cur.filter((x) => x !== name) : [...cur, name];
      this.saveUserFavorites(userId, next);
      return next;
    },
  };

  global.SikhoChartAdapter = SikhoChartAdapter;
})(typeof window !== 'undefined' ? window : globalThis);
