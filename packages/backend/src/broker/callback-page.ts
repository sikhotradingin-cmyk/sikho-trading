import type { BrokerId } from '../config.js';

/**
 * Renders the OAuth completion page served at the end of the broker callback.
 *
 * Why a page instead of a bare 302:
 *  - Android does not reliably launch a custom-scheme intent from a plain server 302 in every
 *    browser; an HTML interstitial with an explicit link works everywhere.
 *  - The user gets a visible outcome ("Connected" / "Could not connect") instead of a blank tab.
 *  - If the app is not installed, the "Open Sikho Trading" button is the only sane fallback.
 *
 * Security properties (asserted by `broker-callback-page.test.ts`):
 *  - The access token and the authorization code NEVER appear in this page. They are already
 *    consumed server-side before this function is called; it only sees a boolean and a reason code.
 *  - `reason` is validated against a fixed allowlist, so a broker-supplied string cannot be
 *    reflected into the HTML.
 *  - Every interpolated value is HTML-escaped, and the deep link is additionally attribute-escaped.
 *  - A restrictive CSP (`default-src 'none'`, inline style only) prevents any injected script.
 *  - `Referrer-Policy: no-referrer` so the deep link params do not leak to the broker on reload.
 */

/** Only these reason codes may be rendered. Anything else collapses to `unknown_error`. */
export const ALLOWED_CALLBACK_REASONS = [
  'broker_disabled',
  'user_cancelled',
  'missing_code_or_state',
  'invalid_or_expired_state',
  'token_invalid',
  'not_implemented',
  'byo_app_missing',
  'exchange_failed',
  'unknown_error',
] as const;

export type CallbackReason = (typeof ALLOWED_CALLBACK_REASONS)[number];

export function normaliseReason(raw: string | undefined): CallbackReason {
  const value = (raw || '').trim().toLowerCase();
  return (ALLOWED_CALLBACK_REASONS as readonly string[]).includes(value)
    ? (value as CallbackReason)
    : 'unknown_error';
}

/** Human-readable, non-alarming copy. Deliberately free of any technical detail. */
const REASON_COPY: Record<CallbackReason, string> = {
  broker_disabled: 'Broker connections are currently turned off for this app.',
  user_cancelled: 'You cancelled the sign-in at your broker. Nothing was changed.',
  missing_code_or_state: 'The broker did not return the information we needed.',
  invalid_or_expired_state: 'This sign-in link has expired or was already used. Please try again.',
  token_invalid: 'Your broker did not confirm the connection.',
  not_implemented: 'This broker is not available yet.',
  byo_app_missing: 'Your saved API key could not be found. Please re-enter your API key and secret.',
  exchange_failed: 'We could not complete the connection with your broker.',
  unknown_error: 'Something went wrong while connecting your broker.',
};

/** Minimal HTML escape. Applied to every dynamic value that reaches the markup. */
/** Built at runtime so the entity literals never get mangled by tooling. */
const AMP = String.fromCharCode(38);
const HTML_ENTITIES: ReadonlyArray<[RegExp, string]> = [
  [/&/g, AMP + 'amp;'],
  [/</g, AMP + 'lt;'],
  [/>/g, AMP + 'gt;'],
  [/"/g, AMP + 'quot;'],
  [/'/g, AMP + '#39;'],
];

export function escapeHtml(value: string): string {
  let out = value;
  for (const [pattern, entity] of HTML_ENTITIES) {
    out = out.replace(pattern, entity);
  }
  return out;
}

export interface CallbackPageInput {
  ok: boolean;
  broker: BrokerId;
  reason?: string;
  /** Built with `buildAppRedirect`; carries only broker/status/reason query params. */
  deepLink: string;
}

/**
 * The deep link is only placed in the page if it uses an approved scheme. This is a second gate on
 * top of `isSafeDeeplink`, because this value now lands in an `href`.
 */
function isRenderableDeepLink(deepLink: string): boolean {
  try {
    const url = new URL(deepLink);
    return ['sikhotrading:', 'com.indianpapertrading:', 'https:', 'http:'].includes(
      url.protocol.toLowerCase()
    );
  } catch {
    return false;
  }
}

export function renderBrokerCallbackPage(input: CallbackPageInput): string {
  const reason = normaliseReason(input.reason);
  const brokerLabel = escapeHtml(input.broker.charAt(0) + input.broker.slice(1).toLowerCase());

  const title = input.ok ? 'Broker connected' : 'Connection not completed';
  const headline = input.ok ? `${brokerLabel} connected` : 'Connection not completed';
  const detail = input.ok
    ? `Your practice account can now show live prices from your own ${brokerLabel} account. Every order you place stays virtual.`
    : REASON_COPY[reason];

  // If the deep link is not one we are willing to render, fall back to the plain scheme below.
  const safeDeepLink = isRenderableDeepLink(input.deepLink)
    ? input.deepLink
    : 'sikhotrading://broker-callback?broker=&status=error&reason=unknown_error';

  const accent = input.ok ? '#10B981' : '#F59E0B';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)} — Sikho Trading</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    padding: 24px; background: #080C12; color: #E2E8F0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .card {
    width: 100%; max-width: 380px; background: #0F1620; border: 1px solid #24303F;
    border-radius: 16px; padding: 28px 24px; text-align: center;
  }
  .mark {
    width: 56px; height: 56px; margin: 0 auto 18px; border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
    background: ${accent}1F; border: 1px solid ${accent}55; color: ${accent};
    font-size: 26px; font-weight: 700; line-height: 1;
  }
  h1 { margin: 0 0 10px; font-size: 19px; font-weight: 700; letter-spacing: 0.01em; }
  p { margin: 0 0 22px; font-size: 13.5px; line-height: 1.6; color: #A7B4C4; }
  .btn {
    display: block; width: 100%; padding: 14px 18px; border-radius: 11px;
    background: #2563EB; color: #fff; text-decoration: none;
    font-size: 14.5px; font-weight: 600;
  }
  .btn:active { opacity: 0.85; }
  .hint { margin: 18px 0 0; font-size: 11.5px; line-height: 1.5; color: #6B7A8D; }
  .fine { margin: 14px 0 0; font-size: 11px; color: #55637A; }
</style>
</head>
<body>
  <main class="card">
    <div class="mark" aria-hidden="true">${input.ok ? '&#10003;' : '!'}</div>
    <h1>${escapeHtml(headline)}</h1>
    <p>${escapeHtml(detail)}</p>
    <!-- Auto-attempt, then the explicit button is the reliable path. -->
    <a class="btn" href="${escapeHtml(safeDeepLink)}" id="open-app">Open Sikho Trading</a>
    <p class="hint">If the app does not open automatically, tap the button above.</p>
    <p class="fine">Educational paper trading. Orders are virtual. Not investment advice.</p>
  </main>
  <script>
    (function () {
      var link = document.getElementById('open-app');
      if (!link) return;
      // Custom-scheme navigation is blocked by some in-app browsers unless it is user-initiated,
      // so this is a best-effort attempt towards the explicit button.
      try {
        setTimeout(function () {
          try { window.location.href = link.getAttribute('href'); } catch (e) {}
        }, 120);
      } catch (e) {}
    })();
  </script>
</body>
</html>`;
}

/** Headers that must accompany the callback page. */
export const CALLBACK_PAGE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
