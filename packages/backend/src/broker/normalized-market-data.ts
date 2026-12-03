import type { Candle, InstrumentMetadata, QuoteSnapshot } from '@trading/shared';
import type { BrokerId } from '../config.js';

export type NormalizedDataSource = 'fyers' | 'upstox' | 'angelone' | 'historical';

/**
 * Standard internal market-data schema across FYERS, Upstox, Angel One SmartAPI, and Historical cache.
 */
export interface NormalizedMarketRecord {
  symbol: string;
  exchange: string;
  segment: string;
  interval: string;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  ltp: number;
  source: NormalizedDataSource;
}

export function brokerIdToSource(broker?: BrokerId | string | null): NormalizedDataSource {
  const b = String(broker || '').trim().toUpperCase();
  if (b === 'FYERS') return 'fyers';
  if (b === 'UPSTOX') return 'upstox';
  if (b === 'ANGELONE') return 'angelone';
  return 'historical';
}

export function parseInstrumentParts(
  globalId: string,
  meta?: Partial<InstrumentMetadata>
): { symbol: string; exchange: string; segment: string } {
  const parts = String(globalId || '').split(':');
  const exchange = (meta?.exchange || parts[0] || 'NSE').toUpperCase();
  const symbol = meta?.symbol || parts[1] || globalId;
  const segment =
    meta?.segment ||
    (exchange === 'MCX'
      ? 'COMMODITY'
      : exchange === 'NFO' || exchange === 'BFO'
        ? 'FNO'
        : 'EQUITY');
  return { symbol, exchange, segment };
}

export function normalizeCandleToMarketRecord(
  globalId: string,
  interval: string,
  candle: Candle,
  source: NormalizedDataSource,
  meta?: Partial<InstrumentMetadata>
): NormalizedMarketRecord {
  const { symbol, exchange, segment } = parseInstrumentParts(globalId, meta);
  return {
    symbol,
    exchange,
    segment,
    interval,
    timestamp: candle.time,
    open: candle.open,
    high: candle.high,
    low: candle.low,
    close: candle.close,
    volume: candle.volume ?? 0,
    ltp: candle.close,
    source,
  };
}

export function normalizeTickToMarketRecord(
  quote: QuoteSnapshot,
  interval = 'tick',
  meta?: Partial<InstrumentMetadata>
): NormalizedMarketRecord {
  const { symbol, exchange, segment } = parseInstrumentParts(quote.globalId, meta);
  const src = quote.isSimulated
    ? 'historical'
    : brokerIdToSource(quote.source);
  return {
    symbol,
    exchange,
    segment,
    interval,
    timestamp: quote.providerTimestamp || quote.receiveTimestamp || Date.now(),
    open: quote.open ?? quote.ltp,
    high: quote.high ?? quote.ltp,
    low: quote.low ?? quote.ltp,
    close: quote.close ?? quote.ltp,
    volume: quote.volume ?? 0,
    ltp: quote.ltp,
    source: src,
  };
}
