'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WWW_DIR = path.resolve(__dirname, '../android/app/src/main/assets/www');
const indexHtml = fs.readFileSync(path.join(WWW_DIR, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(WWW_DIR, 'app.js'), 'utf8');

test('SUBSCRIPTIONS_ENABLED remains false and Pro upgrade flows stay hidden', () => {
  assert.match(appJs, /const\s+SUBSCRIPTIONS_ENABLED\s*=\s*false\s*;/);
});

test('Data mode chip defaults to Practice • Simulated and supports LIVE broker wording', () => {
  assert.ok(indexHtml.includes('id="header-data-mode-chip"'), 'header data mode chip must exist');
  assert.ok(indexHtml.includes('id="prof-data-mode-chip"'), 'profile data mode chip must exist');
  assert.ok(indexHtml.includes('Practice • Simulated'), 'default Practice chip text must exist');
  assert.ok(appJs.includes('LIVE • ${formatBrokerDisplayName(connectedBroker)} (your account)'), 'LIVE chip formatter must match spec');
  assert.ok(
    appJs.includes('Live data via your broker account • Orders are virtual'),
    'Live mode label must explicitly state orders are virtual'
  );
});

test('Live Market buttons are visible by default while Referral sections and Rewarded ads stay flag-gated', () => {
  assert.match(indexHtml, /id="header-connect-broker-cta"[^>]*style="[^"]*display:inline-flex;/);
  assert.match(indexHtml, /id="chart-live-market-btn"[^>]*style="[^"]*display:inline-flex;/);
  assert.match(indexHtml, /id="prof-broker-actions"[^>]*style="[^"]*display:flex;/);
  assert.match(indexHtml, /id="prof-referral-section"[^>]*style="[^"]*display:none;/);
  assert.match(indexHtml, /id="broker-connect-referral-section"[^>]*style="[^"]*display:none;/);
  assert.match(indexHtml, /id="prof-rewarded-ad-wrap"[^>]*style="[^"]*display:none;/);

  // Referral & Rewarded flags must still fail closed by default
  assert.match(appJs, /rewardedAdsEnabled:\s*false/);
  assert.match(appJs, /referral:\s*\[\]/);
});

test('Connect broker bottom sheet has exact trust copy, Angel One coming soon, and deep-link callback', () => {
  const expectedCopy =
    'Login broker ke official page pe hota hai, hum aapka password kabhi nahi dekhte. Token encrypted store hota hai, sirf market data ke liye. Koi real order nahi jayega. Kabhi bhi disconnect kar sakte ho.';
  assert.ok(indexHtml.includes(expectedCopy), 'Connect broker modal must include exact trust copy');
  assert.ok(appJs.includes('Coming soon'), 'Angel One must render Coming soon');
  assert.ok(appJs.includes('/api/v1/broker/${encodeURIComponent(brokerId)}/connect-url'), 'connect-url endpoint must be wired');
  assert.ok(appJs.includes('window.onBrokerOAuthCallback'), 'deep-link callback handler must be registered');
  assert.ok(appJs.includes('/api/v1/data-mode'), 'data-mode switch endpoint must be wired');
});

test('WS broker_expired auto-falls back to PRACTICE and displays Reconnect button', () => {
  assert.ok(indexHtml.includes('id="broker-expired-banner"'), 'broker expired banner must exist');
  assert.ok(indexHtml.includes('id="btn-broker-reconnect"'), 'Reconnect button must exist');
  assert.ok(appJs.includes("msg.type === 'broker_expired'"), 'WS broker_expired handler must exist');
  assert.ok(appJs.includes('handleBrokerExpiredEvent(msg)'), 'WS broker_expired must invoke fallback handler');
  assert.ok(appJs.includes("state.dataMode = 'PRACTICE'"), 'expiry must reset dataMode to PRACTICE');
});

test('Referral section has mandatory affiliate disclosure, click tracking, and zero inducement wording', () => {
  const expectedDisclosure =
    'Affiliate link: account kholne par humein commission mil sakta hai. Optional hai. Investment advice nahi.';
  const expectedHeading = 'Broker account nahi hai? Free account kholo';

  assert.ok(indexHtml.includes(expectedHeading), 'referral heading must exist');
  assert.ok(indexHtml.includes(expectedDisclosure), 'referral disclosure must exist');
  assert.ok(appJs.includes('/api/v1/referral/click'), 'referral click telemetry call must exist');

  // Compliance wording audit: zero profit/returns/inducement claims
  const forbidden = /(guaranteed\s+returns|paisa\s+kamao|trade\s+karo|assured\s+profit|get\s+rich)/i;
  assert.equal(forbidden.test(indexHtml), false, 'index.html must not contain inducement wording');
  assert.equal(forbidden.test(appJs), false, 'app.js must not contain inducement wording');
});

test('Rewarded ad gating enforces rewardedAdsEnabled, native unit ID check, 60-min pass, and max 3/day cap', () => {
  assert.ok(indexHtml.includes('Watch ad = 60 min ad-free'), 'Rewarded ad button label must match spec');
  assert.ok(appJs.includes('MAX_REWARDED_ADS_PER_DAY = 3'), 'Rewarded ad must enforce 3/day cap');
  assert.ok(appJs.includes('REWARDED_AD_FREE_DURATION_MS = 60 * 60 * 1000'), 'Rewarded pass must be 60 minutes');
  assert.ok(appJs.includes('isRewardedAdConfigured()'), 'Rewarded ad visibility must check native unit ID configuration');
  assert.ok(appJs.includes('window.TradingzoneNative.showRewardedAd'), 'Native showRewardedAd bridge must be invoked');
  assert.ok(appJs.includes('window.onRewardedAdResult'), 'Rewarded ad callback handler must be registered');
  assert.ok(appJs.includes('setAdFreeUntil'), 'Rewarded pass must notify native AdMobManager to suppress ads');
});

test('Live Market buttons, Historical/Delayed label, and 3-broker selection (FYERS, Upstox, Angel One) are wired', () => {
  assert.ok(indexHtml.includes('id="chart-live-market-btn"'), 'Chart Live Market button must exist');
  assert.ok(indexHtml.includes('Historical / Delayed Data'), 'Chart header must show Historical / Delayed Data in Practice mode');
  assert.ok(appJs.includes("['fyers', 'upstox', 'angelone']"), '3-broker selection list must include FYERS, Upstox, Angel One');
  assert.ok(appJs.includes('selectBrokerChoice'), 'selectBrokerChoice handler must exist');
  assert.ok(appJs.includes('continueSelectedBroker'), 'continueSelectedBroker handler must exist');
  assert.ok(appJs.includes('/api/v1/broker/angelone/smartapi/login'), 'Angel One SmartAPI login endpoint must be wired');
});
