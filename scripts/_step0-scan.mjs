// Temporary STEP 0 inspection: built-in study metadata + runtime network references.
import fs from 'node:fs';
import path from 'node:path';

const LIB = 'C:/Users/9823a/tv_charting_library';
const BUNDLES = path.join(LIB, 'charting_library/bundles');

const worker = fs.readdirSync(BUNDLES).find((f) => f.startsWith('chartapi-local-backend.worker'));
const workerSrc = fs.readFileSync(path.join(BUNDLES, worker), 'utf8');

const re = /description:"([^"]{1,80})",shortDescription:"([^"]{1,40})",is_price_study:(!0|!1)/g;
const found = new Map();
let m;
while ((m = re.exec(workerSrc)) !== null) found.set(m[1], { desc: m[1], short: m[2], overlay: m[3] === '!0' });

console.log(`BUILT_IN_STUDIES=${found.size}`);

const OURS = {
  MA: ['Moving Average'],
  EMA: ['Moving Average Exponential'],
  BOLL: ['Bollinger Bands'],
  SAR: ['Parabolic SAR'],
  VWAP: ['VWAP'],
  BBI: [],
  SMA: ['Moving Average'],
  RSI: ['Relative Strength Index'],
  MACD: ['MACD'],
  KDJ: ['Stochastic', 'Stochastic RSI'],
  ATR: ['Average True Range'],
  CCI: ['Commodity Channel Index'],
  WR: ['Williams %R'],
  BIAS: [],
  AO: ['Awesome Oscillator'],
  MTM: ['Momentum'],
  ROC: ['Rate Of Change'],
  PSY: [],
  VOL: ['Volume'],
  OBV: ['On Balance Volume'],
  VR: [],
  PVT: ['Price Volume Trend'],
  EMV: ['Ease Of Movement'],
};

const builtIn = [];
const custom = [];
const missing = [];

for (const [code, candidates] of Object.entries(OURS)) {
  const hit = candidates.find((c) => found.has(c));
  if (hit) {
    const meta = found.get(hit);
    // KDJ/VR need a J line / VR formula that the built-in does not expose.
    if (code === 'KDJ') {
      custom.push({ code, builtInAs: `${hit} (K/D only)`, needs: 'J line = 3K - 2D' });
    } else {
      builtIn.push({ code, name: hit, overlay: meta.overlay });
    }
  } else {
    custom.push({ code, builtInAs: null, needs: 'custom_indicators_getter' });
  }
}

console.log('\n=== BUILT-IN ===');
for (const b of builtIn) console.log(`  ${b.code.padEnd(5)} -> ${b.name}${b.overlay ? ' (overlay)' : ' (pane)'}`);

console.log('\n=== NEEDS CUSTOM (custom_indicators_getter) ===');
for (const c of custom) console.log(`  ${c.code.padEnd(5)} -> ${c.builtInAs || 'no built-in'} | ${c.needs}`);

console.log('\n=== MISSING ENTIRELY ===');
for (const c of custom.filter((x) => !x.builtInAs)) console.log(`  ${c.code}`);

// --- external network references -------------------------------------------------------------
const libJs = fs.readFileSync(path.join(BUNDLES, fs.readdirSync(BUNDLES).find((f) => /^library\..*\.js$/.test(f))), 'utf8');
const hosts = [...new Set((libJs.match(/https?:\/\/[a-zA-Z0-9.\-]+/g) || []))];
console.log('\n=== ABSOLUTE HOSTS IN library.js ===');
hosts.forEach((h) => console.log('  ' + h));

const counts = {};
for (const token of ['fetch(', 'XMLHttpRequest', 'WebSocket(', 'sendBeacon', 'importScripts']) {
  let c = 0;
  let i = 0;
  while ((i = libJs.indexOf(token, i)) >= 0) {
    c++;
    i += token.length;
  }
  counts[token] = c;
}
console.log('\n=== NETWORK PRIMITIVES ===');
Object.entries(counts).forEach(([k, v]) => console.log(`  ${k.padEnd(18)} ${v}`));

// every fetch( call site: is the URL relative or absolute?
const fetchSites = [];
let idx = 0;
while ((idx = libJs.indexOf('fetch(', idx)) >= 0) {
  const ctx = libJs.slice(Math.max(0, idx - 60), idx + 140);
  const abs = /fetch\(\s*[`"']https?:/.test(ctx);
  const tpl = /S\(\s*["']/.test(ctx) || /\$\{S\(/.test(ctx);
  fetchSites.push({ abs, tpl, ctx: ctx.replace(/\s+/g, ' ').slice(0, 110) });
  idx += 6;
}
console.log('\n=== fetch() CALL SITES ===');
fetchSites.forEach((f, i) =>
  console.log(`  #${i} absoluteHttp=${f.abs} usesS()=${f.tpl} :: ${f.ctx}`)
);
