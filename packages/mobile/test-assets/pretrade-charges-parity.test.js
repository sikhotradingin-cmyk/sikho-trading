'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WWW_DIR = path.resolve(__dirname, '../android/app/src/main/assets/www');
const indexHtml = fs.readFileSync(path.join(WWW_DIR, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(WWW_DIR, 'app.js'), 'utf8');

function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `Could not find ${name}`);
  let depth = 0;
  let began = false;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') {
      depth++;
      began = true;
    } else if (src[i] === '}') {
      depth--;
      if (began && depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for ${name}`);
}

test('Order Ticket displays pre-trade statutory charges breakdown open by default across Equity, F&O, and Commodities', () => {
  assert.match(indexHtml, /<details[^>]*id="ticket-charges-drawer"[^>]*open>/, 'Charges breakdown drawer must be open upfront');
  assert.ok(indexHtml.includes('id="ticket-bd-brokerage"'));
  assert.ok(indexHtml.includes('id="ticket-bd-stt"'));
  assert.ok(indexHtml.includes('id="ticket-bd-exchange"'));
  assert.ok(indexHtml.includes('id="ticket-bd-sebi"'));
  assert.ok(indexHtml.includes('id="ticket-bd-stamp"'));
  assert.ok(indexHtml.includes('id="ticket-bd-gst"'));
  assert.ok(indexHtml.includes('id="ticket-bd-total"'));
  assert.ok(indexHtml.includes('id="ticket-bd-roundtrip"'));
  assert.ok(indexHtml.includes('id="ticket-bd-breakeven"'));

  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(
    `${extractFn(appJs, 'detectOrderSegment')}\n${extractFn(appJs, 'computeOrderStatutoryCharges')}`,
    ctx
  );

  // 1. Equity Delivery (Zero brokerage, 0.1% STT, 0.015% Stamp on BUY)
  const eqDelSeg = ctx.detectOrderSegment({ exchange: 'NSE', instrumentType: 'EQUITY_STOCK', symbol: 'RELIANCE' }, 'DELIVERY');
  assert.equal(eqDelSeg, 'EQUITY_DELIVERY');
  const eqDelBuy = ctx.computeOrderStatutoryCharges(eqDelSeg, 'BUY', 100000, 'NSE', 'RELIANCE');
  assert.equal(eqDelBuy.brokerage, 0);
  assert.equal(eqDelBuy.stt, 100);
  assert.equal(eqDelBuy.stampDuty, 15);
  assert.equal(eqDelBuy.exchangeCharges, 2.97);
  assert.equal(eqDelBuy.sebiCharges, 0.1);

  // 2. Equity Intraday (0.03% capped at ₹20, 0.025% STT on SELL)
  const eqIntraSeg = ctx.detectOrderSegment({ exchange: 'NSE', instrumentType: 'EQUITY_STOCK', symbol: 'TCS' }, 'INTRADAY');
  assert.equal(eqIntraSeg, 'EQUITY_INTRADAY');
  const eqIntraSell = ctx.computeOrderStatutoryCharges(eqIntraSeg, 'SELL', 100000, 'NSE', 'TCS');
  assert.equal(eqIntraSell.brokerage, 20);
  assert.equal(eqIntraSell.stt, 25);
  assert.equal(eqIntraSell.stampDuty, 0);

  // 3. F&O Futures (NSE & BSE BFO parity)
  const futSeg = ctx.detectOrderSegment({ exchange: 'BFO', instrumentType: 'FUTIDX', symbol: 'SENSEX26DECFUT' }, 'INTRADAY');
  assert.equal(futSeg, 'FUTURES_EQUITY');
  const bfoFutSell = ctx.computeOrderStatutoryCharges(futSeg, 'SELL', 100000, 'BFO', 'SENSEX26DECFUT');
  assert.equal(bfoFutSell.brokerage, 20);
  assert.equal(bfoFutSell.stt, 20);
  assert.equal(bfoFutSell.exchangeCharges, 1.5); // BSE futures 0.0015%

  // 4. F&O Options (Flat ₹20 brokerage, 0.1% STT on SELL)
  const optSeg = ctx.detectOrderSegment({ exchange: 'NFO', instrumentType: 'OPTIDX', symbol: 'NIFTY26DEC25000CE' }, 'INTRADAY');
  assert.equal(optSeg, 'OPTIONS_EQUITY');
  const optSell = ctx.computeOrderStatutoryCharges(optSeg, 'SELL', 20000, 'NFO', 'NIFTY26DEC25000CE');
  assert.equal(optSell.brokerage, 20);
  assert.equal(optSell.stt, 20);

  // 5. MCX Commodity Futures & Options
  const mcxFutSeg = ctx.detectOrderSegment({ exchange: 'MCX', instrumentType: 'FUTCOM', symbol: 'CRUDEOIL26DECFUT' }, 'INTRADAY');
  assert.equal(mcxFutSeg, 'FUTURES_COMMODITY');
  const mcxFutSell = ctx.computeOrderStatutoryCharges(mcxFutSeg, 'SELL', 200000, 'MCX', 'CRUDEOIL26DECFUT');
  assert.equal(mcxFutSell.brokerage, 20);
  assert.equal(mcxFutSell.stt, 20); // 0.01% CTT on non-agri sell
  assert.equal(mcxFutSell.exchangeCharges, 4.2); // 0.0021%

  const mcxOptSeg = ctx.detectOrderSegment({ exchange: 'MCX', instrumentType: 'OPTCOM', symbol: 'CRUDEOIL26DEC6000CE' }, 'INTRADAY');
  assert.equal(mcxOptSeg, 'OPTIONS_COMMODITY');
  const mcxOptBuy = ctx.computeOrderStatutoryCharges(mcxOptSeg, 'BUY', 10000, 'MCX', 'CRUDEOIL26DEC6000CE');
  assert.equal(mcxOptBuy.brokerage, 20);
  assert.equal(mcxOptBuy.stt, 0);
});
