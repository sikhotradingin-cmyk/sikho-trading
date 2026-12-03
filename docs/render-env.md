# Render environment checklist

Service: `sikho-trading-api` (Blueprint: [`render.yaml`](../render.yaml))
Health check: `GET /health`

Every variable below is read by the code cited in the last column. Variables marked
**required** must be present or the deployment is broken (the process exits or the endpoint
fails).

---

## 0. Per-user broker connections (LIVE market data)

Feature: users may connect **their own** broker account so they see live prices instead of
simulated ones. Trading logic, the virtual ledger, and the order engine are unchanged — the broker
is used for **market data only**.

**Master switch**

| Variable | Default | Effect |
|---|---|---|
| `BROKER_CONNECT_ENABLED` | absent → `false` | When not `"true"`, **no** `/api/v1/broker/*` or `/api/v1/data-mode` route is registered at all. The paths do not exist. |

**Per-broker switches** (only meaningful when the master switch is on)

| Variable | Default | Broker |
|---|---|---|
| `BROKER_FYERS_ENABLED` | `false` | Fyers (keep `false` until Fyers v3 WS URL/frame format is verified) |
| `BROKER_UPSTOX_ENABLED` | `false` (Blueprint: `true`) | Upstox (per-user token; reuses the existing protobuf decoder + instrument master) |
| `BROKER_BYO_KEY_ENABLED` | `true` | Allows users to register their own encrypted developer API key + secret (no partner approval needed) |
| `BROKER_PARTNER_LOGIN_ENABLED` | `false` | Platform-wide partner OAuth ("Quick connect"); keep `false` until broker approval |
| `BROKER_PARTNER_ALLOWLIST_EMAILS` | `""` | Comma-separated emails permitted to use partner OAuth in production for owner testing |

A broker is only offered when its flag **and** its three credentials are all present. Otherwise
the route responds `503 ERR_BROKER_DISABLED` and lists what is actually available.

**Token encryption (required when the master switch is on)**

| Variable | Notes |
|---|---|
| `BROKER_TOKEN_ENC_KEY` | Base64 of exactly 32 bytes. AES-256-GCM. **Startup fails fast if missing or malformed** while `BROKER_CONNECT_ENABLED=true` — user broker tokens are never written unencrypted. |

Generate one:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

**Key rotation.** Add a higher version alongside the old key and the old rows keep decrypting with
their original version while new writes use the newest:

| Variable | Notes |
|---|---|
| `BROKER_TOKEN_ENC_KEY_2` | Optional second-generation key. Highest version present is used for new encryptions. |
| `BROKER_TOKEN_ENC_KEY_<N>` | Any positive integer. |

Removing an old version makes rows sealed with it unreadable (they report
`ERR_TOKEN_UNREADABLE` and the user must reconnect). Rotate *then* delete, never the reverse.

**Broker credentials** — server-side only, never sent to a client

| Variable | Broker |
|---|---|
| `FYERS_APP_ID` | Fyers client id |
| `FYERS_SECRET` | Fyers secret (hashed into `appIdHash`; never transmitted) |
| `FYERS_REDIRECT_URI` | Must match the Fyers app console exactly |
| `UPSTOX_CLIENT_ID` | Upstox client id |
| `UPSTOX_CLIENT_SECRET` | Upstox secret |
| `UPSTOX_REDIRECT_URI` | Must match the Upstox app console exactly |

**Redirect target + limits**

| Variable | Default | Notes |
|---|---|---|
| `APP_DEEPLINK_BASE` | `sikhotrading://broker-callback` | Where the OAuth callback sends the user back, with `?broker=&status=&reason=`. Only `https:`, `http:`, `sikhotrading:` and `com.indianpapertrading:` schemes are accepted; anything else falls back to the default, so this cannot become an open redirect. |
| `MAX_BROKER_SESSIONS` | `100` | Concurrent live feed sockets **per process**. Sized for the Render 512 MB instance; raise only after measuring RSS. Aggregated counts are logged as `[broker-sessions]` and exposed in `/health` (`brokerSessions`). |
| `BROKER_FEED_IDLE_TIMEOUT_MS` | `300000` (5 min) | A user's socket is closed after this long with no tick, dropping its in-memory quote cache. |
| `REFERRAL_LINKS_JSON` | `[]` | JSON array of approved broker affiliate links: `[{"broker":"upstox","label":"Open Free Upstox Account","url":"https://link.upstox.com/..."}]`. HTTPS + approved broker hosts only. Empty `[]` hides referral UI completely. |
| `REWARDED_ADS_ENABLED` | `false` | Server-driven flag enabling the Profile `"Watch ad = 60 min ad-free"` button (also requires Android `REWARDED_AD_UNIT_ID` to be non-empty). |

**Broker callback URLs to register in each broker's console**

```
https://<your-api-host>/api/v1/broker/fyers/callback
https://<your-api-host>/api/v1/broker/upstox/callback
```

**Data-isolation guarantee (do not weaken).** A user's broker ticks live only on that user's
session object in memory. They are never written to Postgres, Redis, Mongo, or a pub/sub channel,
and never merged into the shared provider's quote cache. `getQuote(userId, globalId)` is the only
read path and `userId` is mandatory. `user-feed-manager.test.ts` asserts this.

**Scopes requested.** Market data only. There is no order-placement, funds, holdings or positions
endpoint anywhere in the broker client modules — `read-only-enforcement.test.ts` fails the build if
one is added.

---

## 1. Must be set

| Variable | Required value | Why | Read by |
|---|---|---|---|
| `NODE_ENV` | `production` | Enables production guards; `JWT_SECRET` check becomes fatal | `config.ts`, `server.ts` |
| `JWT_SECRET` | long random string (Render `generateValue: true`) | **Process exits with `[FATAL]` if missing in production** | `config.ts` line 163 |
| `DATABASE_URL` | Render Postgres connection string | Financial core; migrations run on boot | `config.ts`, `db/database.ts` |
| `DATABASE_SSL` | `"true"` | Managed Postgres requires TLS | `db/database.ts` line 22 |
| `MARKET_DATA_PROVIDER` | `DEMO` | **Production default.** Live broker adapters are gated | `config.ts` `resolveMarketDataProviderMode()` |
| `ALLOW_SHARED_LIVE_FEED` | `"false"` | **Safety gate.** `UPSTOX`/`SMARTAPI` are ignored unless this is `"true"` | `config.ts` `parseAllowSharedLiveFeed()`, `server.ts` |
| `SIKHO_ACCESS_MODE` | `FREE_LAUNCH` | Launch promotion: all practice features unlocked, billing untouched | `monetization/access-policy.ts` |
| `PORT` | `10000` | Render injects the port; must match | `config.ts` |
| `HOST` | `0.0.0.0` | Bind on all interfaces | `config.ts` |
| `GOOGLE_CLIENT_ID` | `18709659572-6d1j4db60j60vo0a0ek5kumvv06vu4fi.apps.googleusercontent.com` | Native Google Sign-In audience check | `config.ts` |

`render.yaml` already sets all of the above except `DATABASE_URL` (wired from the managed database)
and `JWT_SECRET` (generated).

---

## 2. Market data — the gate you should not flip casually

Default behaviour with the committed `render.yaml`:

```
MARKET_DATA_PROVIDER=DEMO
ALLOW_SHARED_LIVE_FEED=false
```

Startup log in this state:

```
[market-data] Serving SIMULATED prices (DEMO provider). Set ALLOW_SHARED_LIVE_FEED=true ...
```

`/api/v1/feed-health` reports `activeProvider.source = "DEMO"`, `isSimulated = true`, and the app
renders **"Practice Mode • Simulated Prices"**.

If someone sets `MARKET_DATA_PROVIDER=UPSTOX` without also setting `ALLOW_SHARED_LIVE_FEED=true`,
the adapter is **not initialised** and you get an explicit warning:

```
[market-data] MARKET_DATA_PROVIDER=UPSTOX was requested but ALLOW_SHARED_LIVE_FEED is not "true".
Shared broker tokens must never back a public deployment. Falling back to DEMO (simulated prices).
```

To deliberately enable a live shared feed (only with the broker's written permission for
redistribution):

| Variable | Value |
|---|---|
| `MARKET_DATA_PROVIDER` | `UPSTOX` or `SMARTAPI` |
| `ALLOW_SHARED_LIVE_FEED` | `true` |
| `UPSTOX_ANALYTICS_TOKEN` | the token (`sync: false` in the blueprint, set in the dashboard) |
| `SMARTAPI_API_KEY` / `SMARTAPI_CLIENT_CODE` / `SMARTAPI_PASSWORD` / `SMARTAPI_TOTP_SECRET` | SmartAPI credentials |

Unrecognised values fall back to `DEMO`; a typo can never silently point production at a broker.

---

## 3. Optional / feature-dependent

| Variable | Default | Effect |
|---|---|---|
| `CORS_ORIGIN` | same-origin only in production | Comma-separated allowlist. Add any new web origin explicitly. |
| `ENFORCE_LOCAL_DEV_IP` | `false` | `true` restricts the dev server to loopback/private networks |
| `SIKHO_APP_OPEN_AD_UNIT_ID` | empty | Production App Open ad unit. **Empty = App Open ads disabled** with `PRODUCTION_APP_OPEN_UNIT_NOT_CONFIGURED`. Must never be a `ca-app-pub-3940256099942544/*` sample unit. |
| `SIKHO_MIN_VERSION_CODE` | `0` → treated as unset | Forces an update prompt below this code |
| `SIKHO_LATEST_VERSION_CODE` | `0` → treated as unset | Current store version for the update banner |
| `SIKHO_UPDATE_URL` | `https://sikhotrading.in/` | Where the update prompt sends users |
| `SIKHO_UPDATE_NOTES` | empty | Release-note text in the update prompt |
| `SIKHO_MAINTENANCE_MODE` | `false` | Blocks trading mutations, keeps balances readable |
| `SIKHO_MAINTENANCE_MSG` | built-in default | Message shown during maintenance |
| `SIKHO_MAINTENANCE_UNTIL` | empty | ISO timestamp for expected return |
| `ADMIN_GRANT_SECRET` | empty | Required for the `/admin` complimentary-grant endpoint; leave empty to disable it |
| `REDIS_URL` | unset → disabled | Hot tick cache / pub-sub. Without it the app still serves REST. |
| `MONGODB_URI` | unset → disabled | Drawings / watchlists / alerts document store |
| `MYSQL_URL` | unset → disabled | sikhotrading.in web platform tables |
| `PG_POOL_MAX` | `20` | Postgres pool ceiling per instance |
| `PG_IDLE_TIMEOUT_MS` | `30000` | Pool idle timeout |
| `PG_CONNECT_TIMEOUT_MS` | `10000` | Pool connect timeout |
| `RENDER_GIT_COMMIT` / `GIT_COMMIT` | injected by Render | Reported in `/api/v1/app-version` as the build revision |

---

## 4. Post-deploy verification

```bash
# 1. Service is up
curl -s https://sikho-trading-api.onrender.com/health

# 2. Provider policy is correct for launch
curl -s https://sikho-trading-api.onrender.com/api/v1/feed-health | jq '.activeProvider.source, .activeProvider.isSimulated'
# expected: "DEMO", true

# 3. Launch access mode is active
curl -s -H "Authorization: Bearer <token>" https://sikho-trading-api.onrender.com/api/v1/access | jq '.accessMode, .fullFeatureAccess, .adsRequired'
# expected: "FREE_LAUNCH", true, true

# 4. App version policy is wired
curl -s https://sikho-trading-api.onrender.com/api/v1/app-version | jq '.'
```

Expected startup log block:

```
[market-data] Serving SIMULATED prices (DEMO provider). ...
```

Unexpected and must be investigated immediately:

```
[market-data] MARKET_DATA_PROVIDER=UPSTOX was requested but ALLOW_SHARED_LIVE_FEED is not "true".
[FATAL] JWT_SECRET environment variable is missing in production. Exiting.
```

---

## 5. Notes specific to this release

- `MARKET_DATA_PROVIDER` was previously `UPSTOX` in `render.yaml`; it is now `DEMO`. If your live
  Render service still has `UPSTOX` stored as a dashboard override, the blueprint value will not
  win — **clear the dashboard override** or the gate will emit the fallback warning on every boot.
- `SIKHO_ACCESS_MODE=FREE_LAUNCH` is now declared in the blueprint so the promotion is visible in
  the repo rather than only in the dashboard.
- Do not add `SIKHO_APP_OPEN_AD_UNIT_ID` until a real App Open unit has been created in AdMob; the
  production-candidate build already handles the empty case gracefully.
