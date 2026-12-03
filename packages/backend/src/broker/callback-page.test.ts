import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALLOWED_CALLBACK_REASONS,
  CALLBACK_PAGE_HEADERS,
  escapeHtml,
  normaliseReason,
  renderBrokerCallbackPage,
} from './callback-page.js';

/**
 * The OAuth callback now renders an HTML interstitial instead of issuing a bare 302.
 * These tests pin the two things that matter:
 *   1. no secret can ever reach the page, and
 *   2. nothing attacker-influenced can escape into the markup.
 */

const SECRET_TOKEN = 'SECRET-ACCESS-TOKEN-should-never-appear-1234567890';
const SECRET_CODE = 'AUTH_CODE_should_never_appear_abcdef';

function page(overrides: Partial<Parameters<typeof renderBrokerCallbackPage>[0]> = {}): string {
  return renderBrokerCallbackPage({
    ok: false,
    broker: 'UPSTOX',
    reason: 'exchange_failed',
    deepLink: 'sikhotrading://broker-callback?broker=upstox&status=error&reason=exchange_failed',
    ...overrides,
  });
}

test('success page renders an open-app link and the virtual-orders disclosure', () => {
  const html = page({ ok: true, deepLink: 'sikhotrading://broker-callback?broker=upstox&status=success' });

  assert.match(html, /Upstox connected/);
  assert.match(html, /Open Sikho Trading/);
  assert.match(html, /sikhotrading:\/\/broker-callback/);
  // The mandatory wording from PROJECT_CONTEXT section 4 must be present.
  assert.match(html, /Orders are virtual/);
  assert.match(html, /Not investment advice/);
});

test('error page shows a friendly reason and never a stack trace', () => {
  const html = page({ ok: false, reason: 'invalid_or_expired_state' });

  assert.match(html, /Connection not completed/);
  assert.match(html, /expired or was already used/);
  assert.equal(/at\s+\w+\s+\(/.test(html), false, 'no stack frames');
});

test('the page never contains a token or authorization code', () => {
  const html = page({ ok: true });
  assert.equal(html.includes(SECRET_TOKEN), false);
  assert.equal(html.includes(SECRET_CODE), false);
  assert.equal(/\baccess_token\b/.test(html), false);
  assert.equal(/\brefresh_token\b/.test(html), false);
});

test('only allowlisted reasons are rendered; anything else collapses to unknown_error', () => {
  for (const reason of ALLOWED_CALLBACK_REASONS) {
    assert.equal(normaliseReason(reason), reason);
  }

  assert.equal(normaliseReason('<script>alert(1)</script>'), 'unknown_error');
  assert.equal(normaliseReason('../../etc/passwd'), 'unknown_error');
  assert.equal(normaliseReason(undefined), 'unknown_error');
  assert.equal(normaliseReason(''), 'unknown_error');

  const html = page({ reason: '<img src=x onerror=alert(1)>' });
  assert.equal(html.includes('<img src=x'), false);
  assert.match(html, /Something went wrong/);
});

test('the reason code is never echoed raw into the page', () => {
  const html = page({ reason: 'broker_disabled' });
  assert.equal(html.includes('broker_disabled'), false, 'raw code should not be echoed');
  assert.match(html, /turned off for this app/);
});

test('a hostile deep link is replaced rather than rendered', () => {
  const html = page({ ok: true, deepLink: 'javascript:alert(document.cookie)' });

  assert.equal(html.includes('javascript:alert'), false, 'javascript: href must be dropped');
  assert.match(html, /sikhotrading:\/\/broker-callback/);
});

test('a hostile broker label is escaped', () => {
  const html = renderBrokerCallbackPage({
    ok: true,
    broker: 'UPSTOX<script>alert(1)</script>' as any,
    deepLink: 'sikhotrading://broker-callback?status=success',
  });
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.match(html, /<script>/);
});

test('escapeHtml covers all five significant characters', () => {
  const input = String.fromCharCode(60, 38, 62, 34, 39);
  const amp = String.fromCharCode(38);
  const expected = ['lt;', 'amp;', 'gt;', 'quot;', '#' + '39;'].map((s) => amp + s).join('');
  assert.equal(escapeHtml(input), expected);
});

test('response headers pin no-store, no-referrer and a restrictive CSP', () => {
  assert.equal(CALLBACK_PAGE_HEADERS['Cache-Control'], 'no-store');
  assert.equal(CALLBACK_PAGE_HEADERS['Referrer-Policy'], 'no-referrer');
  assert.equal(CALLBACK_PAGE_HEADERS['X-Content-Type-Options'], 'nosniff');
  assert.equal(CALLBACK_PAGE_HEADERS['X-Frame-Options'], 'DENY');
  assert.match(CALLBACK_PAGE_HEADERS['Content-Security-Policy'], /default-src 'none'/);
  assert.match(CALLBACK_PAGE_HEADERS['Content-Security-Policy'], /frame-ancestors 'none'/);
  // The page must never be allowed to make a network request.
  assert.equal(/connect-src/.test(CALLBACK_PAGE_HEADERS['Content-Security-Policy']), false);
});

test('the page is self-contained: no external resources of any kind', () => {
  const html = page({ ok: true });
  assert.equal(/https?:\/\//.test(html), false, 'no absolute URLs, so no third-party fetch');
  assert.equal(/<img\b/i.test(html), false);
  assert.equal(/<link\b/i.test(html), false);
  assert.equal(/@import/.test(html), false);
});
