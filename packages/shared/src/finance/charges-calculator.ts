/**
 * Accurate Statutory Indian Brokerage and Tax Calculation Engine
 * 
 * Supports all 6 trading segments across NSE, BSE, and MCX:
 * 1. Equity Delivery
 * 2. Equity Intraday
 * 3. Equity / Index Futures
 * 4. Equity / Index Options
 * 5. Commodities / MCX Futures
 * 6. Commodities / MCX Options
 * 
 * Statutory Formulas & Rates:
 * 1. Brokerage:
 *    - Equity Delivery: ₹0 (Zero brokerage).
 *    - Equity Intraday: 0.03% of turnover or ₹20 per executed order, whichever is lower.
 *    - Futures (Equity/Index & Commodities/MCX): 0.03% of turnover or ₹20 per executed order, whichever is lower.
 *    - Options (Equity/Index & Commodities/MCX): Flat ₹20 per executed order leg.
 * 2. STT / CTT (Securities / Commodities Transaction Tax):
 *    - Equity Delivery: 0.1% on both Buy & Sell turnover (rounded to nearest integer).
 *    - Equity Intraday: 0.025% on Sell side only (rounded to nearest integer).
 *    - Equity/Index Futures: 0.02% on Sell side only (rounded to nearest integer).
 *    - Equity/Index Options: 0.1% on Sell side on premium (rounded to nearest integer).
 *    - Commodities Futures (Non-Agri MCX): 0.01% on Sell side only (rounded to nearest integer).
 *    - Commodities Options (MCX): 0.05% on Sell side on premium (rounded to nearest integer).
 * 3. Exchange Transaction Charges:
 *    - NSE Equity: 0.00297%
 *    - BSE Equity: 0.00375%
 *    - NSE Futures: 0.00173%
 *    - BSE Futures: 0.0015%
 *    - NSE Options: 0.03503% (on premium turnover)
 *    - BSE Options: 0.0325% (on premium turnover)
 *    - MCX Futures: 0.0021%
 *    - MCX Options: 0.0418% (on premium turnover)
 * 4. SEBI Turnover Charges:
 *    - ₹10 per crore (0.0001% = 0.000001) on total turnover across all segments.
 * 5. Stamp Duty (Buy side only):
 *    - Equity Delivery: 0.015% (₹1500/crore) on Buy side (rounded to nearest integer).
 *    - Equity Intraday: 0.003% (₹300/crore) on Buy side (rounded to nearest integer).
 *    - Futures (Equity & Commodities): 0.002% (₹200/crore) on Buy side (rounded to nearest integer).
 *    - Options (Equity & Commodities): 0.003% (₹300/crore) on Buy side (rounded to nearest integer).
 *    - Sell side: ₹0.
 * 6. GST:
 *    - 18% on (Brokerage + Exchange Transaction Charges + SEBI Charges).
 * 7. P&L & Breakeven:
 *    - grossPnL = sellValue - buyValue
 *    - totalCharges = brokerage + stt + exchangeCharges + sebiCharges + stampDuty + gst
 *    - netPnL = grossPnL - totalCharges
 *    - breakevenPoints = quantity > 0 ? (totalCharges / quantity) : 0
 */

export type TradingSegment =
  | 'EQUITY_DELIVERY'
  | 'EQUITY_INTRADAY'
  | 'FUTURES_EQUITY'
  | 'OPTIONS_EQUITY'
  | 'FUTURES_COMMODITY'
  | 'OPTIONS_COMMODITY'
  // Legacy aliases for backward compatibility
  | 'OPTIONS'
  | 'INTRADAY';

export type MarketSegment = TradingSegment;

export type ExchangeCode = 'NSE' | 'BSE' | 'MCX' | string;

export function normalizeSegment(segment: TradingSegment): 'EQUITY_DELIVERY' | 'EQUITY_INTRADAY' | 'FUTURES_EQUITY' | 'OPTIONS_EQUITY' | 'FUTURES_COMMODITY' | 'OPTIONS_COMMODITY' {
  if (segment === 'OPTIONS') return 'OPTIONS_EQUITY';
  if (segment === 'INTRADAY') return 'EQUITY_INTRADAY';
  return segment;
}

export const STATUTORY_EXCHANGE_RATES: Record<string, Record<string, number>> = {
  EQUITY_DELIVERY: {
    NSE: 0.0000297, // 0.00297%
    BSE: 0.0000375, // 0.00375%
  },
  EQUITY_INTRADAY: {
    NSE: 0.0000297, // 0.00297%
    BSE: 0.0000375, // 0.00375%
  },
  FUTURES_EQUITY: {
    NSE: 0.0000173, // 0.00173%
    BSE: 0.000015,  // 0.0015%
  },
  OPTIONS_EQUITY: {
    NSE: 0.0003503, // 0.03503%
    BSE: 0.000325,  // 0.0325%
  },
  FUTURES_COMMODITY: {
    MCX: 0.000021,  // 0.0021%
  },
  OPTIONS_COMMODITY: {
    MCX: 0.000418,  // 0.0418%
  },
};

export const SEBI_TURNOVER_RATE = 0.000001; // 0.0001% = ₹10 / crore
export const GST_RATE = 0.18;               // 18% on (Brokerage + Exchange + SEBI)

export function roundPaise(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

export interface DetectSegmentParams {
  symbol?: string;
  globalInstrumentId?: string;
  instrumentType?: string;
  exchange?: string;
  productType?: string;
}

/**
 * Resolves trading segment and exchange from instrument metadata and product type.
 */
export function detectSegmentAndExchange(
  symbolOrParams: string | DetectSegmentParams,
  instrumentType?: string,
  exchange?: string,
  productType?: string
): { segment: TradingSegment; exchange: ExchangeCode } {
  let sym = '';
  let instType = '';
  let exch = '';
  let prodType = '';

  if (typeof symbolOrParams === 'object' && symbolOrParams !== null) {
    sym = symbolOrParams.symbol || symbolOrParams.globalInstrumentId || '';
    instType = symbolOrParams.instrumentType || '';
    exch = symbolOrParams.exchange || (sym.includes(':') ? sym.split(':')[0] : '');
    prodType = symbolOrParams.productType || '';
  } else {
    sym = symbolOrParams || '';
    instType = instrumentType || '';
    exch = exchange || (sym.includes(':') ? sym.split(':')[0] : '');
    prodType = productType || '';
  }

  exch = exch.toUpperCase();
  const normalizedExch: ExchangeCode = exch.includes('MCX')
    ? 'MCX'
    : exch.includes('BSE') || sym.toUpperCase().includes('SENSEX') || sym.toUpperCase().includes('BANKEX')
    ? 'BSE'
    : 'NSE';

  const cleanSym = sym.toUpperCase();
  const cleanType = instType.toUpperCase();
  const cleanProd = prodType.toUpperCase();

  if (normalizedExch === 'MCX') {
    const isOpt =
      cleanType === 'OPTCOM' ||
      cleanType === 'OPTFUT' ||
      /(CE|PE)$/.test(cleanSym) ||
      /\d+(CE|PE)$/.test(cleanSym);
    return {
      segment: isOpt ? 'OPTIONS_COMMODITY' : 'FUTURES_COMMODITY',
      exchange: 'MCX',
    };
  }

  // NSE / BSE
  const isOption =
    cleanType.startsWith('OPT') ||
    cleanType === 'CE' ||
    cleanType === 'PE' ||
    /\d+(CE|PE)$/.test(cleanSym) ||
    /[-_\s](CE|PE)$/.test(cleanSym);

  if (isOption) {
    return { segment: 'OPTIONS_EQUITY', exchange: normalizedExch };
  }

  const isFuture =
    cleanType.startsWith('FUT') ||
    /FUT$/.test(cleanSym) ||
    /[-_\s]FUT$/.test(cleanSym);

  if (isFuture) {
    return { segment: 'FUTURES_EQUITY', exchange: normalizedExch };
  }

  // Equity Cash / Stock
  if (cleanProd === 'DELIVERY' || cleanProd === 'CNC') {
    return { segment: 'EQUITY_DELIVERY', exchange: normalizedExch };
  }

  return { segment: 'EQUITY_INTRADAY', exchange: normalizedExch };
}

export interface LegChargesParams {
  segment: TradingSegment;
  exchange?: ExchangeCode;
  side: 'BUY' | 'SELL';
  price: number;
  quantity: number;
  quoteRatio?: number; // Multiplier from quote price to turnover (e.g. MCX Gold = 10, default 1.0)
}

export interface LegChargesBreakdown {
  segment: TradingSegment;
  exchange: ExchangeCode;
  side: 'BUY' | 'SELL';
  price: number;
  quantity: number;
  legValue: number;

  brokerage: number;
  stt: number;
  exchangeCharges: number;
  sebiCharges: number;
  stampDuty: number;
  gst: number;
  totalCharges: number;
}

/**
 * Calculates accurate statutory charges for a single executed order leg (BUY or SELL).
 */
export function calculateLegCharges(params: LegChargesParams): LegChargesBreakdown {
  const normSeg = normalizeSegment(params.segment);
  const exchange = (params.exchange || (normSeg.includes('COMMODITY') ? 'MCX' : 'NSE')).toUpperCase();
  const normalizedExch = exchange.includes('MCX') ? 'MCX' : exchange.includes('BSE') ? 'BSE' : 'NSE';

  const quoteRatio = params.quoteRatio !== undefined && params.quoteRatio > 0 ? params.quoteRatio : 1.0;
  const legValue = Math.max(0, params.price * params.quantity * quoteRatio);
  const isBuy = params.side === 'BUY';
  const isSell = params.side === 'SELL';

  // 1. Brokerage
  let brokerage = 0;
  if (normSeg === 'EQUITY_DELIVERY') {
    brokerage = 0.0; // ₹0 brokerage on Equity Delivery
  } else if (normSeg === 'OPTIONS_EQUITY' || normSeg === 'OPTIONS_COMMODITY') {
    brokerage = 20.0; // Flat ₹20 per executed leg
  } else {
    // Equity Intraday, Futures Equity, Futures Commodity: 0.03% or ₹20, whichever is lower
    brokerage = Math.min(20.0, legValue * 0.0003);
  }

  // 2. STT / CTT
  let stt = 0;
  if (normSeg === 'EQUITY_DELIVERY') {
    // 0.1% on both Buy and Sell turnover
    stt = Math.round(legValue * 0.001);
  } else if (isSell) {
    if (normSeg === 'EQUITY_INTRADAY') {
      stt = Math.round(legValue * 0.00025); // 0.025% on sell
    } else if (normSeg === 'FUTURES_EQUITY') {
      stt = Math.round(legValue * 0.0002); // 0.02% on sell
    } else if (normSeg === 'OPTIONS_EQUITY') {
      stt = Math.round(legValue * 0.001); // 0.1% on sell (premium)
    } else if (normSeg === 'FUTURES_COMMODITY') {
      stt = Math.round(legValue * 0.0001); // 0.01% on sell (CTT)
    } else if (normSeg === 'OPTIONS_COMMODITY') {
      stt = Math.round(legValue * 0.0005); // 0.05% on sell (CTT)
    }
  }

  // 3. Exchange Transaction Charges
  const exchMap = STATUTORY_EXCHANGE_RATES[normSeg] || STATUTORY_EXCHANGE_RATES.EQUITY_INTRADAY;
  const exchRate = exchMap[normalizedExch] || exchMap.NSE || exchMap.MCX || 0.0000297;
  const exchangeCharges = roundPaise(legValue * exchRate);

  // 4. SEBI Turnover Charges: ₹10 per crore (0.0001%) across all segments
  const sebiCharges = roundPaise(legValue * SEBI_TURNOVER_RATE);

  // 5. Stamp Duty (Buy side only)
  let stampDuty = 0;
  if (isBuy) {
    if (normSeg === 'EQUITY_DELIVERY') {
      stampDuty = Math.round(legValue * 0.00015); // 0.015% = ₹1500/crore
    } else if (normSeg === 'EQUITY_INTRADAY') {
      stampDuty = Math.round(legValue * 0.00003); // 0.003% = ₹300/crore
    } else if (normSeg === 'FUTURES_EQUITY' || normSeg === 'FUTURES_COMMODITY') {
      stampDuty = Math.round(legValue * 0.00002); // 0.002% = ₹200/crore
    } else if (normSeg === 'OPTIONS_EQUITY' || normSeg === 'OPTIONS_COMMODITY') {
      stampDuty = Math.round(legValue * 0.00003); // 0.003% = ₹300/crore
    }
  }

  // 6. GST: 18% on (Brokerage + Exchange Charges + SEBI Charges)
  const gstBase = brokerage + exchangeCharges + sebiCharges;
  const gst = roundPaise(gstBase * GST_RATE);

  const totalCharges = roundPaise(brokerage + stt + exchangeCharges + sebiCharges + stampDuty + gst);

  return {
    segment: normSeg,
    exchange: normalizedExch,
    side: params.side,
    price: params.price,
    quantity: params.quantity,
    legValue: roundPaise(legValue),
    brokerage: roundPaise(brokerage),
    stt,
    exchangeCharges,
    sebiCharges,
    stampDuty,
    gst,
    totalCharges,
  };
}

export interface TradeChargesParams {
  segment: TradingSegment;
  exchange?: ExchangeCode;
  buyPrice: number;
  sellPrice?: number | null;
  quantity: number;
  quoteRatio?: number;
  isClosed?: boolean;
}

export interface TradeChargesBreakdown {
  segment: TradingSegment;
  exchange: ExchangeCode;
  quantity: number;
  buyPrice: number;
  sellPrice: number | null;
  buyValue: number;
  sellValue: number;
  turnover: number;
  isClosed: boolean;

  brokerage: number;
  stt: number;
  exchangeCharges: number;
  sebiCharges: number;
  stampDuty: number;
  gst: number;
  totalCharges: number;

  grossPnL: number;
  netPnL: number;
  breakevenPoints: number;
}

/**
 * Calculates complete statutory charges, P&L, and breakeven for a trade (or round-trip).
 */
export function calculateTradeCharges(params: TradeChargesParams): TradeChargesBreakdown {
  const normSeg = normalizeSegment(params.segment);
  const exchange = (params.exchange || (normSeg.includes('COMMODITY') ? 'MCX' : 'NSE')).toUpperCase();
  const normalizedExch = exchange.includes('MCX') ? 'MCX' : exchange.includes('BSE') ? 'BSE' : 'NSE';

  const isClosed =
    params.isClosed !== undefined
      ? params.isClosed
      : params.sellPrice !== undefined && params.sellPrice !== null;
  const sellPrice = isClosed && params.sellPrice !== undefined && params.sellPrice !== null
    ? params.sellPrice
    : null;

  const quoteRatio = params.quoteRatio !== undefined && params.quoteRatio > 0 ? params.quoteRatio : 1.0;
  const buyValue = Math.max(0, params.buyPrice * params.quantity * quoteRatio);
  const sellValue = sellPrice !== null ? Math.max(0, sellPrice * params.quantity * quoteRatio) : 0;
  const turnover = buyValue + sellValue;

  // Buy leg breakdown
  const buyLeg = calculateLegCharges({
    segment: normSeg,
    exchange: normalizedExch,
    side: 'BUY',
    price: params.buyPrice,
    quantity: params.quantity,
    quoteRatio,
  });

  // Sell leg breakdown (if closed)
  const sellLeg = isClosed && sellPrice !== null
    ? calculateLegCharges({
        segment: normSeg,
        exchange: normalizedExch,
        side: 'SELL',
        price: sellPrice,
        quantity: params.quantity,
        quoteRatio,
      })
    : null;

  const brokerage = roundPaise(buyLeg.brokerage + (sellLeg ? sellLeg.brokerage : 0));
  const stt = buyLeg.stt + (sellLeg ? sellLeg.stt : 0);

  // Exchange and SEBI charges on total turnover
  const exchMap = STATUTORY_EXCHANGE_RATES[normSeg] || STATUTORY_EXCHANGE_RATES.EQUITY_INTRADAY;
  const exchRate = exchMap[normalizedExch] || exchMap.NSE || exchMap.MCX || 0.0000297;
  const rawExchange = turnover * exchRate;
  const exchangeCharges = roundPaise(rawExchange);

  const rawSebi = turnover * SEBI_TURNOVER_RATE;
  const sebiCharges = roundPaise(rawSebi);

  const stampDuty = buyLeg.stampDuty; // Buy side only

  // GST 18% on (Brokerage + Exchange + SEBI)
  const gstBase = brokerage + rawExchange + rawSebi;
  const gst = roundPaise(gstBase * GST_RATE);

  const totalCharges = roundPaise(brokerage + stt + exchangeCharges + sebiCharges + stampDuty + gst);

  const grossPnL = isClosed ? roundPaise(sellValue - buyValue) : 0;
  const netPnL = roundPaise(grossPnL - totalCharges);
  const breakevenPoints = params.quantity > 0 ? roundPaise(totalCharges / (params.quantity * quoteRatio)) : 0;

  return {
    segment: normSeg,
    exchange: normalizedExch,
    quantity: params.quantity,
    buyPrice: params.buyPrice,
    sellPrice,
    buyValue: roundPaise(buyValue),
    sellValue: roundPaise(sellValue),
    turnover: roundPaise(turnover),
    isClosed,

    brokerage,
    stt,
    exchangeCharges,
    sebiCharges,
    stampDuty,
    gst,
    totalCharges,

    grossPnL,
    netPnL,
    breakevenPoints,
  };
}

export interface RoundTripPreviewParams {
  segment: TradingSegment;
  exchange?: ExchangeCode;
  side: 'BUY' | 'SELL';
  price: number;
  quantity: number;
  quoteRatio?: number;
}

export interface RoundTripPreviewBreakdown {
  thisLeg: LegChargesBreakdown;
  roundTrip: {
    brokerage: number;
    stt: number;
    exchangeCharges: number;
    sebiCharges: number;
    stampDuty: number;
    gst: number;
    totalCharges: number;
    breakevenPoints: number;
  };
}

/**
 * Pre-trade helper: returns itemized breakdown for current order leg
 * PLUS estimated round-trip charges and points needed to breakeven.
 */
export function calculateRoundTripPreview(params: RoundTripPreviewParams): RoundTripPreviewBreakdown {
  const normSeg = normalizeSegment(params.segment);
  const quoteRatio = params.quoteRatio !== undefined && params.quoteRatio > 0 ? params.quoteRatio : 1.0;

  const thisLeg = calculateLegCharges({
    segment: normSeg,
    exchange: params.exchange,
    side: params.side,
    price: params.price,
    quantity: params.quantity,
    quoteRatio,
  });

  const oppositeSide = params.side === 'BUY' ? 'SELL' : 'BUY';
  const otherLeg = calculateLegCharges({
    segment: normSeg,
    exchange: params.exchange,
    side: oppositeSide,
    price: params.price,
    quantity: params.quantity,
    quoteRatio,
  });

  const rtBrokerage = roundPaise(thisLeg.brokerage + otherLeg.brokerage);
  const rtStt = thisLeg.stt + otherLeg.stt;
  const rtExchange = roundPaise(thisLeg.exchangeCharges + otherLeg.exchangeCharges);
  const rtSebi = roundPaise(thisLeg.sebiCharges + otherLeg.sebiCharges);
  const rtStamp = roundPaise(thisLeg.stampDuty + otherLeg.stampDuty);
  const rtGst = roundPaise(thisLeg.gst + otherLeg.gst);
  const rtTotal = roundPaise(rtBrokerage + rtStt + rtExchange + rtSebi + rtStamp + rtGst);
  const breakevenPoints = params.quantity > 0 ? roundPaise(rtTotal / (params.quantity * quoteRatio)) : 0;

  return {
    thisLeg,
    roundTrip: {
      brokerage: rtBrokerage,
      stt: rtStt,
      exchangeCharges: rtExchange,
      sebiCharges: rtSebi,
      stampDuty: rtStamp,
      gst: rtGst,
      totalCharges: rtTotal,
      breakevenPoints,
    },
  };
}
