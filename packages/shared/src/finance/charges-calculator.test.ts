import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  calculateTradeCharges,
  calculateLegCharges,
  calculateRoundTripPreview,
  detectSegmentAndExchange,
  roundPaise,
} from './charges-calculator.js';

describe('Comprehensive Statutory Indian Brokerage & Charges Engine', () => {
  // 1. Equity Delivery (Zero brokerage, 0.1% STT both sides, 0.015% stamp buy)
  describe('Segment 1: Equity Delivery', () => {
    it('calculates BUY leg charges correctly (Zero Brokerage, 0.1% STT, 0.015% Stamp)', () => {
      // 100 shares of Reliance @ 2500 = ₹2,50,000 turnover
      const leg = calculateLegCharges({
        segment: 'EQUITY_DELIVERY',
        exchange: 'NSE',
        side: 'BUY',
        price: 2500,
        quantity: 100,
      });

      assert.strictEqual(leg.brokerage, 0); // ₹0 on Delivery
      assert.strictEqual(leg.stt, 250); // 0.1% of 250,000 = 250
      assert.strictEqual(leg.stampDuty, 38); // 0.015% of 250,000 = 37.5 -> rounded 38
      // Exchange (NSE 0.00297%): 250,000 * 0.0000297 = 7.425 -> 7.43
      assert.strictEqual(leg.exchangeCharges, 7.43);
      // SEBI (0.0001%): 250,000 * 0.000001 = 0.25
      assert.strictEqual(leg.sebiCharges, 0.25);
      // GST: 18% of (0 + 7.43 + 0.25 = 7.68) = 1.3824 -> 1.38
      assert.strictEqual(leg.gst, 1.38);
      const expectedTotal = roundPaise(0 + 250 + 7.43 + 0.25 + 38 + 1.38);
      assert.strictEqual(leg.totalCharges, expectedTotal);
    });

    it('calculates SELL leg charges correctly (Zero Brokerage, 0.1% STT, No Stamp)', () => {
      // Sell 100 shares @ 2600 = ₹2,60,000 turnover
      const leg = calculateLegCharges({
        segment: 'EQUITY_DELIVERY',
        exchange: 'NSE',
        side: 'SELL',
        price: 2600,
        quantity: 100,
      });

      assert.strictEqual(leg.brokerage, 0); // ₹0 on Delivery
      assert.strictEqual(leg.stt, 260); // 0.1% on Sell = 260
      assert.strictEqual(leg.stampDuty, 0); // No stamp on sell
      assert.strictEqual(leg.exchangeCharges, 7.72); // 260,000 * 0.0000297 = 7.722 -> 7.72
      assert.strictEqual(leg.sebiCharges, 0.26); // 260,000 * 0.000001 = 0.26
      assert.strictEqual(leg.gst, 1.44); // 18% of (7.72 + 0.26) = 1.4364 -> 1.44
    });
  });

  // 2. Equity Intraday (min(20, 0.03%), STT 0.025% on sell, Stamp 0.003% on buy)
  describe('Segment 2: Equity Intraday', () => {
    it('calculates Intraday BUY and SELL legs accurately', () => {
      // BUY 100 shares @ 2500 = 250,000 turnover
      const buy = calculateLegCharges({
        segment: 'EQUITY_INTRADAY',
        exchange: 'NSE',
        side: 'BUY',
        price: 2500,
        quantity: 100,
      });

      // Brokerage: min(20, 250000 * 0.0003 = 75) => 20
      assert.strictEqual(buy.brokerage, 20);
      assert.strictEqual(buy.stt, 0); // No STT on Intraday Buy
      assert.strictEqual(buy.stampDuty, 8); // 0.003% of 250,000 = 7.5 -> rounded 8
      assert.strictEqual(buy.exchangeCharges, 7.43); // 250,000 * 0.0000297 = 7.425 -> 7.43
      assert.strictEqual(buy.sebiCharges, 0.25);
      // GST: 18% of (20 + 7.43 + 0.25 = 27.68) = 4.9824 -> 4.98
      assert.strictEqual(buy.gst, 4.98);

      // SELL 100 shares @ 2520 = 252,000 turnover
      const sell = calculateLegCharges({
        segment: 'EQUITY_INTRADAY',
        exchange: 'NSE',
        side: 'SELL',
        price: 2520,
        quantity: 100,
      });

      assert.strictEqual(sell.brokerage, 20);
      assert.strictEqual(sell.stt, 63); // 0.025% of 252,000 = 63
      assert.strictEqual(sell.stampDuty, 0); // No stamp on sell
      assert.strictEqual(sell.exchangeCharges, 7.48); // 252,000 * 0.0000297 = 7.4844 -> 7.48
      assert.strictEqual(sell.sebiCharges, 0.25);
      assert.strictEqual(sell.gst, 4.99); // 18% of (20 + 7.48 + 0.25 = 27.73) = 4.9914 -> 4.99
    });

    it('calculates small turnover brokerage capped at 0.03%', () => {
      // 10 shares @ 100 = ₹1,000 turnover
      const leg = calculateLegCharges({
        segment: 'EQUITY_INTRADAY',
        exchange: 'NSE',
        side: 'BUY',
        price: 100,
        quantity: 10,
      });
      // 1000 * 0.0003 = 0.30 (< 20)
      assert.strictEqual(leg.brokerage, 0.3);
    });
  });

  // 3. Equity / Index Futures (min(20, 0.03%), STT 0.02% on sell, Stamp 0.002% on buy)
  describe('Segment 3: Equity / Index Futures', () => {
    it('calculates NIFTY Futures BUY and SELL legs on NSE', () => {
      // 1 lot NIFTY = 25 units @ 24,000 = ₹6,00,000 contract value
      const buy = calculateLegCharges({
        segment: 'FUTURES_EQUITY',
        exchange: 'NSE',
        side: 'BUY',
        price: 24000,
        quantity: 25,
      });

      assert.strictEqual(buy.brokerage, 20); // max 20
      assert.strictEqual(buy.stt, 0); // No STT on buy
      assert.strictEqual(buy.stampDuty, 12); // 0.002% of 600,000 = 12
      // Exchange (NSE Futures 0.00173%): 600,000 * 0.0000173 = 10.38
      assert.strictEqual(buy.exchangeCharges, 10.38);
      // SEBI (0.0001%): 600,000 * 0.000001 = 0.60
      assert.strictEqual(buy.sebiCharges, 0.60);
      // GST: 18% of (20 + 10.38 + 0.60 = 30.98) = 5.5764 -> 5.58
      assert.strictEqual(buy.gst, 5.58);

      const sell = calculateLegCharges({
        segment: 'FUTURES_EQUITY',
        exchange: 'NSE',
        side: 'SELL',
        price: 24100,
        quantity: 25,
      });
      // Turnover = 24100 * 25 = 602,500
      assert.strictEqual(sell.brokerage, 20);
      assert.strictEqual(sell.stt, 121); // 0.02% of 602,500 = 120.5 -> rounded 121
      assert.strictEqual(sell.stampDuty, 0);
      assert.strictEqual(sell.exchangeCharges, 10.42); // 602,500 * 0.0000173 = 10.42325 -> 10.42
    });
  });

  // 4. Equity / Index Options (Flat ₹20/leg, STT 0.1% on sell, Stamp 0.003% on buy)
  describe('Segment 4: Equity / Index Options', () => {
    it('calculates SENSEX Options on BSE and NIFTY Options on NSE', () => {
      // 1 lot SENSEX = 20 units @ 150 buy, 200 sell
      const trade = calculateTradeCharges({
        segment: 'OPTIONS_EQUITY',
        exchange: 'BSE',
        buyPrice: 150,
        sellPrice: 200,
        quantity: 20,
      });

      assert.strictEqual(trade.brokerage, 40); // ₹20 buy + ₹20 sell = ₹40
      assert.strictEqual(trade.stt, 4); // 0.1% of (200 * 20 = 4000) = 4
      assert.strictEqual(trade.stampDuty, 0); // 0.003% of 3000 = 0.09 -> 0
      // BSE Options 0.0325% on 7000 = 2.275 -> 2.28
      assert.strictEqual(trade.exchangeCharges, 2.28);
      // SEBI 0.0001% on 7000 = 0.007 -> 0.01
      assert.strictEqual(trade.sebiCharges, 0.01);
      // GST: 18% of (40 + 2.28 + 0.01 = 42.29) = 7.6122 -> 7.61
      assert.strictEqual(trade.gst, 7.61);
      assert.strictEqual(trade.totalCharges, 53.9);
      assert.strictEqual(trade.grossPnL, 1000);
      assert.strictEqual(trade.netPnL, 946.1);
      assert.strictEqual(trade.breakevenPoints, 2.7);
    });
  });

  // 5. Commodity Futures (MCX) (min(20, 0.03%), CTT 0.01% on sell, Stamp 0.002% on buy, MCX Txn 0.0021%)
  describe('Segment 5: Commodity Futures (MCX)', () => {
    it('calculates Crude Oil MCX Futures accurately', () => {
      // 100 barrels Crude Oil @ 6000 = ₹6,00,000 turnover
      const buy = calculateLegCharges({
        segment: 'FUTURES_COMMODITY',
        exchange: 'MCX',
        side: 'BUY',
        price: 6000,
        quantity: 100,
      });

      assert.strictEqual(buy.brokerage, 20); // 600000 * 0.0003 = 180 > 20 => 20
      assert.strictEqual(buy.stt, 0); // No CTT on buy
      assert.strictEqual(buy.stampDuty, 12); // 0.002% of 600,000 = 12
      // MCX Futures 0.0021%: 600,000 * 0.000021 = 12.60
      assert.strictEqual(buy.exchangeCharges, 12.60);
      assert.strictEqual(buy.sebiCharges, 0.60); // 0.0001% = 0.60
      // GST: 18% of (20 + 12.60 + 0.60 = 33.20) = 5.976 -> 5.98
      assert.strictEqual(buy.gst, 5.98);

      const sell = calculateLegCharges({
        segment: 'FUTURES_COMMODITY',
        exchange: 'MCX',
        side: 'SELL',
        price: 6050,
        quantity: 100,
      });
      // Turnover = 605,000
      assert.strictEqual(sell.brokerage, 20);
      assert.strictEqual(sell.stt, 61); // CTT 0.01% of 605,000 = 60.5 -> rounded 61
      assert.strictEqual(sell.stampDuty, 0);
      assert.strictEqual(sell.exchangeCharges, 12.71); // 605,000 * 0.000021 = 12.705 -> 12.71
    });

    it('calculates Gold Futures with priceQuoteMultiplier (10g quote vs 100g lot)', () => {
      // Gold quote: ₹75,000 per 10g. 1 lot = 1 unit with quoteRatio = 10.
      // Turnover = 75,000 * 1 * 10 = ₹7,50,000
      const leg = calculateLegCharges({
        segment: 'FUTURES_COMMODITY',
        exchange: 'MCX',
        side: 'BUY',
        price: 75000,
        quantity: 1,
        quoteRatio: 10,
      });

      assert.strictEqual(leg.legValue, 750000);
      assert.strictEqual(leg.brokerage, 20);
      assert.strictEqual(leg.stampDuty, 15); // 0.002% of 750,000 = 15
      assert.strictEqual(leg.exchangeCharges, 15.75); // 750,000 * 0.000021 = 15.75
    });
  });

  // 6. Commodity Options (MCX) (Flat ₹20, CTT 0.05% on sell, Stamp 0.003% on buy, MCX Txn 0.0418%)
  describe('Segment 6: Commodity Options (MCX)', () => {
    it('calculates Crude Oil MCX Options accurately', () => {
      // 100 units @ 150 premium = ₹15,000 turnover
      const buy = calculateLegCharges({
        segment: 'OPTIONS_COMMODITY',
        exchange: 'MCX',
        side: 'BUY',
        price: 150,
        quantity: 100,
      });

      assert.strictEqual(buy.brokerage, 20); // Flat ₹20
      assert.strictEqual(buy.stt, 0); // No CTT on buy
      assert.strictEqual(buy.stampDuty, 0); // 0.003% of 15,000 = 0.45 -> rounded 0
      // MCX Options 0.0418%: 15,000 * 0.000418 = 6.27
      assert.strictEqual(buy.exchangeCharges, 6.27);
      assert.strictEqual(buy.sebiCharges, 0.02); // 15,000 * 0.000001 = 0.015 -> 0.02
      // GST: 18% of (20 + 6.27 + 0.02 = 26.29) = 4.7322 -> 4.73
      assert.strictEqual(buy.gst, 4.73);

      const sell = calculateLegCharges({
        segment: 'OPTIONS_COMMODITY',
        exchange: 'MCX',
        side: 'SELL',
        price: 200,
        quantity: 100,
      });
      // Turnover = 20,000
      assert.strictEqual(sell.brokerage, 20);
      assert.strictEqual(sell.stt, 10); // CTT 0.05% of 20,000 = 10
      assert.strictEqual(sell.stampDuty, 0);
      assert.strictEqual(sell.exchangeCharges, 8.36); // 20,000 * 0.000418 = 8.36
    });
  });

  // Round-Trip Pre-Trade Preview & Breakeven
  describe('Round-Trip Pre-Trade Preview', () => {
    it('provides both single leg and round-trip breakdown with breakeven points', () => {
      const preview = calculateRoundTripPreview({
        segment: 'OPTIONS_EQUITY',
        exchange: 'NSE',
        side: 'BUY',
        price: 100,
        quantity: 50, // 1 lot NIFTY option
      });

      assert.strictEqual(preview.thisLeg.brokerage, 20);
      assert.strictEqual(preview.thisLeg.stt, 0);
      assert.ok(preview.thisLeg.totalCharges > 20);

      // Round trip has both legs (Buy + Sell):
      assert.strictEqual(preview.roundTrip.brokerage, 40); // 20 + 20
      assert.strictEqual(preview.roundTrip.stt, 5); // 0.1% on sell (5000 * 0.001 = 5)
      assert.ok(preview.roundTrip.totalCharges > 45);
      assert.ok(preview.roundTrip.breakevenPoints > 0);
      // Breakeven points = roundTripTotal / 50
      assert.strictEqual(preview.roundTrip.breakevenPoints, roundPaise(preview.roundTrip.totalCharges / 50));
    });
  });

  // Segment Detection
  describe('Segment Detection Matrix', () => {
    it('accurately identifies all segments from symbol and metadata', () => {
      // Equity Delivery
      const eqDel = detectSegmentAndExchange({
        symbol: 'RELIANCE',
        instrumentType: 'EQUITY_STOCK',
        exchange: 'NSE',
        productType: 'DELIVERY',
      });
      assert.strictEqual(eqDel.segment, 'EQUITY_DELIVERY');
      assert.strictEqual(eqDel.exchange, 'NSE');

      // Equity Intraday
      const eqIntra = detectSegmentAndExchange({
        symbol: 'INFY',
        instrumentType: 'EQUITY_STOCK',
        exchange: 'BSE',
        productType: 'INTRADAY',
      });
      assert.strictEqual(eqIntra.segment, 'EQUITY_INTRADAY');
      assert.strictEqual(eqIntra.exchange, 'BSE');

      // Equity Futures
      const fut = detectSegmentAndExchange({
        symbol: 'NIFTY26NOVFUT',
        instrumentType: 'FUTIDX',
        exchange: 'NSE',
      });
      assert.strictEqual(fut.segment, 'FUTURES_EQUITY');
      assert.strictEqual(fut.exchange, 'NSE');

      // Equity Options
      const opt = detectSegmentAndExchange({
        symbol: 'BSE:SENSEX26NOV78000CE',
        instrumentType: 'OPTIDX',
        exchange: 'BSE',
      });
      assert.strictEqual(opt.segment, 'OPTIONS_EQUITY');
      assert.strictEqual(opt.exchange, 'BSE');

      // Commodity Futures
      const comFut = detectSegmentAndExchange({
        symbol: 'MCX:GOLD26DECFUT',
        instrumentType: 'FUTCOM',
        exchange: 'MCX',
      });
      assert.strictEqual(comFut.segment, 'FUTURES_COMMODITY');
      assert.strictEqual(comFut.exchange, 'MCX');

      // Commodity Options
      const comOpt = detectSegmentAndExchange({
        symbol: 'MCX:CRUDEOIL26DEC6000CE',
        instrumentType: 'OPTCOM',
        exchange: 'MCX',
      });
      assert.strictEqual(comOpt.segment, 'OPTIONS_COMMODITY');
      assert.strictEqual(comOpt.exchange, 'MCX');
    });
  });
});
