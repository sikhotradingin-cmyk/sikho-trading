# Sikho Trading — Project Context & Architecture Briefing

> **Canonical Reference for Agents (Antigravity / Roo Code / Contributors)**
> Load this file first before modifying backend, mobile Android shell, WebView SPA, or deployment configs.

---

## 1. Product Identity & Architecture

* **App Name:** Sikho Trading (`com.indianpapertrading`)
* **Category:** Educational Indian securities paper-trading simulator (virtual funds only; NSE, BSE, NFO, BFO, MCX).
* **Mobile Stack:** Hybrid Android application:
  * **Native Shell:** Kotlin (`MainActivity.kt`, `AdMobManager.kt`) hosting a hardened local `WebView` (`MIXED_CONTENT_NEVER_ALLOW` in release, `usesCleartextTraffic="false"`), `EncryptedSharedPreferences` (`AES-256-GCM`) session storage, Google `CredentialManager` Sign-In, UMP consent, and AdMob ads.
  * **Frontend SPA:** Bundled offline in `packages/mobile/android/app/src/main/assets/www/` (`index.html`, `app.js`, `styles.css`, `ux.js`, `history.js`, `chart-adapter.js` with KLineChart v10 + TradingView Lightweight Charts).
* **Backend Stack:** Node.js + TypeScript + Fastify v5 (`packages/backend`) deployed on Render (`sikho-trading-api`), backed by PostgreSQL (`sikho-trading-db`).
* **Play Store Track:** Personal developer account -> closed testing track (12+ testers for 14 days continuous opt-in), Target Audience **18+**.

---

## 2. Business & Monetization Model

1. **Google AdMob Ads:**
   * Anchored adaptive **Banner**, frequency-capped **Interstitial**, **App Open**, and opt-in **Rewarded** ads ("Watch ad = 60 min ad-free", max 3/day client-side).
   * Governed strictly by Google UMP consent (`canRequestAds()`).
2. **Broker Referral / Affiliate Commission:**
   * Optional account-opening links for **Angel One (DRA)**, **Upstox**, and **Fyers** (subject to partner approvals; configured via `REFERRAL_LINKS_JSON`, default `[]` = hidden).
   * Clicks are logged with rate-limiting via `POST /api/v1/referral/click` (`(user_id, broker, ts)`).
3. **In-App Subscriptions Disabled:**
   * `SUBSCRIPTIONS_ENABLED = false` on client. Do **not** re-enable subscription modals or "Upgrade to Pro" prompts until Play Billing is wired in a future milestone. Backend billing verification code remains intact but dormant.

---

## 3. Market Data Model & Licensing Boundaries

1. **`PRACTICE` Mode (Default for all users):**
   * Uses the deterministic simulated `DEMO` provider.
   * **No shared live broker token in production:** `MARKET_DATA_PROVIDER=DEMO` and `ALLOW_SHARED_LIVE_FEED=false` by default to eliminate exchange data redistribution licensing risk.
2. **`LIVE_BROKER` Mode (Optional, User-Initiated):**
   * Users may connect **their own** broker account via OAuth (**Upstox** certified first; **Fyers** kept disabled until unverified endpoints are confirmed; **Angel One** "Coming soon" stub).
   * **Strict Isolation Contract:**
     * User OAuth access tokens are sealed at rest with **AES-256-GCM** (`BROKER_TOKEN_ENC_KEY`, key-versioned) and never sent to the client or logged.
     * Live ticks from a user's broker socket live **exclusively in that user's in-memory session** (`UserFeedManager`, capped by `MAX_BROKER_SESSIONS=100`). Never persisted to PostgreSQL, Redis, MongoDB, or shared across users.
     * **Read-Only Broker Clients:** Only market-data and profile validation scopes/endpoints exist. Zero real order-placement, modification, holdings, or funds endpoints (`read-only-enforcement.test.ts` fails the build if any are added).
   * **Orders Always Virtual:** Even in `LIVE_BROKER` mode, every order executes strictly inside `SimulationEngine` against virtual paper capital. Orders, positions, and trade closures record `data_source` (`PRACTICE` | `LIVE_BROKER`).

---

## 4. Regulatory & SEBI / Exchange / DRA Compliance Rules

* **Educational Positioning Only:** No stock tips, buy/sell recommendations, guaranteed returns, profit promises, or inducement to trade ("trade karo / paisa kamao" wording is strictly prohibited).
* **Angel One DRA / Partner Rules:** Never induce clients to trade or promise real-market outcomes based on virtual results.
* **Mandatory Affiliate Disclosure:** Wherever referral links appear, display:
  > *"Affiliate link: account kholne par humein commission mil sakta hai. Optional hai. Investment advice nahi."*
* **Live Broker Mode Disclosure:** Display clearly:
  > *"Live data via your broker account • Orders are virtual"*

---

## 5. Server-Driven Feature Flags & Environment Controls

All new user-facing capabilities are gated behind server/build flags. **Flag OFF => UI completely hidden.**

| Flag / Env Var | Default | Purpose |
| :--- | :--- | :--- |
| `MARKET_DATA_PROVIDER` | `DEMO` | Primary market data mode (`DEMO` in prod unless `ALLOW_SHARED_LIVE_FEED=true`). |
| `ALLOW_SHARED_LIVE_FEED` | `false` | Blocks accidental shared-token live feed in production. |
| `BROKER_CONNECT_ENABLED` | `false` | Master switch for `/api/v1/broker/*`, `/api/v1/data-mode`, and Connect Broker UI. |
| `BROKER_UPSTOX_ENABLED` | `false` | Enables Upstox OAuth + MarketDataFeedV3 per-user live feed (Priority 1). |
| `BROKER_FYERS_ENABLED` | `false` | Must remain `false` until Fyers v3 host/socket/field assumptions are verified against official docs. |
| `BROKER_TOKEN_ENC_KEY` | *(required if enabled)* | Base64 32-byte AES-256-GCM key for `BrokerTokenVault`. |
| `APP_DEEPLINK_BASE` | `sikhotrading://broker-callback` | OAuth callback redirect target back to Android app (`status=success\|error`, `broker=<id>`; never carries tokens/codes). |
| `MAX_BROKER_SESSIONS` | `100` | Per-process cap on concurrent per-user live broker WebSockets (logged/monitored). |
| `REFERRAL_LINKS_JSON` | `[]` | JSON array `[{"broker":"UPSTOX","label":"...","url":"https://..."}]`. Empty => referral UI hidden. |
| `REWARDED_ADS_ENABLED` | `false` | Server flag in `/api/v1/app-config` controlling Rewarded Ad ad-free pass UI (also requires non-empty `REWARDED_AD_UNIT_ID` on Android). |
| `SUBSCRIPTIONS_ENABLED` | `false` (client) | Keeps Pro/Subscription UI hidden. |
| `ENABLE_FCM` / `-PenableFcm` | `false` | Keeps `POST_NOTIFICATIONS` and FCM service stripped until `google-services.json` is added. |
| `-PtestAds=true` | `false` | Swaps release AdMob IDs with Google official sample test units for closed testing. |

---

## 6. Key Architectural Decisions & Documented Assumptions

* **Certification Order:** Upstox first -> Fyers second (after verifying official v3 docs) -> Angel One later.
* **PKCE:** Deferred for Upstox/Fyers (standard confidential-client server-side `client_secret` exchange with single-use hashed `state` nonce).
* **Instrument Key Mapping (Upstox):** Uses `UpstoxInstrumentLookup` backed by the Upstox BOD instrument master (`packages/backend/data/upstox_bod_master.json.gz`), resolving ISIN-based equity keys (`NSE_EQ|INE...`), index keys (`NSE_INDEX|Nifty 50`), NFO/BFO derivative keys (`NSE_FO|...`, `BSE_FO|...`), and MCX keys (`MCX_FO|...`), plus reverse mapping back to canonical `globalId` (`EXCHANGE:SYMBOL:TOKEN`).
* **ASSUMPTION — Upstox Access Token Expiry:** Upstox `/v2/login/authorization/token` and `/v2/user/profile` do not return an `expires_at` timestamp; Upstox daily access tokens reset around **03:30 AM IST** each morning. When the broker response omits `expires_at`, we compute the **next 03:30 IST** timestamp as `expiresAt` AND retain immediate HTTP `401`/`403` + WebSocket close (`1008`/`4001`) detection to mark connections `EXPIRED` and auto-fallback the user to `PRACTICE` mode.
* **ASSUMPTION — Fyers API v3 Unverified Details:** Host URLs (`api-t1.fyers.in`, `socket.fyers.in`) and JSON/WebSocket tick field names in `fyers-provider.ts` are unverified against live Fyers v3 credentials; `BROKER_FYERS_ENABLED` must stay `false` until verified.
* **Mobile Test Suite:** `packages/mobile/test-assets/*.test.js` holds the 74+ WebView SPA regression tests, while `packages/mobile/src/**/*.test.ts` holds 3 legacy store tests. Both must run under `npm --workspace=packages/mobile test`.
