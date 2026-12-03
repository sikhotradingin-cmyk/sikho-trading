# Play Console → Data safety declaration

Derived from the actual code paths in this repository. Every row cites where the data is
collected so the form can be re-verified after any change.

Legend: **C** = collected, **S** = shared with third parties.

---

## Summary for the form

- Does your app collect or share any of the required user data types? **Yes**
- Is all of the user data encrypted in transit? **Yes** (HTTPS only — `usesCleartextTraffic="false"`)
- Do you provide a way for users to request that their data is deleted? **Yes** — in-app
  "Delete Account & Data" (`profile` screen) plus `https://sikhotrading.in/delete-account`
- Is data collection optional for any type? **No** for email/account; **Yes** for notifications
  (FCM disabled in this build)

---

## Data types

| Data type | C | S | Purpose | Optional? | Source in code |
|---|---|---|---|---|---|
| **Email address** | ✅ | ❌ | Account management, sign-in, account recovery | No — required to create an account | `migrations/003_auth_upstox_drawings_holdings.sql` (`users.email`); email/password and Google sign-in flows |
| **User IDs** | ✅ | ❌ | Account management; associates orders, positions, watchlists, journal with the account | No | `users.id`, JWT `sub`; `MainActivity` bridge stores session in `EncryptedSharedPreferences` |
| **Name** (display name / Google profile name) | ✅ | ❌ | Account management, in-app greeting | Yes — a default is generated if absent | Google credential flow; `VirtualAccountEngine` account label |
| **Password** | ✅ (hashed) | ❌ | Authentication | No — only for email sign-up | Argon2/bcrypt hash stored server-side; never returned by any API |
| **App activity — in-app actions** | ✅ | ❌ | App functionality: order placement, position changes, watchlists, journal entries, capital resets, and optional broker referral link click counts (`user_id`, `broker`, timestamp) | No (referral clicks only recorded if user taps an optional referral link) | `orders`, `positions`, `ledger`, `execution_history`, `watchlists`, `journal`, `referral_clicks` (migration 014) |
| **App activity — other actions** | ✅ | ❌ | Analytics for ad-frequency capping and optional rewarded ad-free pass expiry (client-side only) | No | `AdMobManager` impression counters & rewarded pass window in local prefs |
| **App info and performance — crash logs** | ❌ | ❌ | Not collected | — | No crash SDK in `build.gradle` |
| **App info and performance — diagnostics** | ❌ | ❌ | Not collected | — | No analytics SDK |
| **Device or other IDs — advertising ID** | ✅ | ✅ | Advertising or marketing (AdMob banner / interstitial / app open / optional rewarded ad for FREE tier) | Yes — user can opt out via UMP consent & OS ad settings | Google Mobile Ads SDK `play-services-ads:23.6.0`; consent via `user-messaging-platform:3.1.0` |
| **Financial info — purchase history** | ❌ | ❌ | **Not collected in this build.** `SUBSCRIPTIONS_ENABLED = false`; the Play Billing path is disabled and no purchase records are created | — | `app.js` line 33; `billing-service.ts` present but unreachable while the flag is false |
| **Financial info — other financial info** | ❌ | ❌ | The virtual ledger holds **simulated** balances only; no bank, card, UPI or brokerage data is ever requested | — | Virtual capital is generated server-side |
| **Location — approximate / precise** | ❌ | ❌ | Not requested; no location permission in the manifest | — | `AndroidManifest.xml` declares only INTERNET and ACCESS_NETWORK_STATE |
| **Personal info — phone number** | ❌ | ❌ | Not collected | — | No phone field in `users` |
| **Personal info — address** | ❌ | ❌ | Not collected | — | — |
| **Messages — emails / SMS / in-app messages** | ❌ | ❌ | Not collected | — | — |
| **Photos and videos** | ❌ | ❌ | Not collected | — | — |
| **Audio** | ❌ | ❌ | Not collected | — | — |
| **Files and docs** | ❌ | ❌ | Not collected | — | — |
| **Calendar** | ❌ | ❌ | Not collected | — | — |
| **Contacts** | ❌ | ❌ | Not collected | — | — |
| **Health and fitness** | ❌ | ❌ | Not collected | — | — |
| **Web browsing history** | ❌ | ❌ | Not collected. The WebView loads only bundled local assets | — | `currentlyTrustedUrl` is restricted to `appassets.androidplatform.net` / `file:///android_asset/www/` |
| **Device or other IDs — IMEI/MAC/serial** | ❌ | ❌ | Not collected; no such permission requested | — | — |
| **Broker connection data** (see below) | ✅ | ❌ | Optional feature: user-initiated LIVE market data | **Yes — entirely opt-in** | `broker_connections` table, migration 013 |

### Broker connection data (only when the user chooses "Connect Broker")

This is a **new, optional** category. It does not apply at all to users who never connect a broker,
and the feature can be disabled deployment-wide with `BROKER_CONNECT_ENABLED=false` (the default).

| Item | Collected | Shared | Purpose | Notes |
|---|---|---|---|---|
| User developer API key & secret (BYO mode) | ✅ | ❌ | Live market data OAuth exchange | Optional; encrypted at rest with **AES-256-GCM** (`broker_user_apps`, migration 015). Used only for market-data sign-in, never logged or returned to clients, and deleted immediately on Remove Key / Disconnect or Account Delete. |
| Broker OAuth access token | ✅ | ❌ | Live market data only | Encrypted at rest with **AES-256-GCM** (`BROKER_TOKEN_ENC_KEY`, key-versioned). Never returned to the client, never logged, never cached in a shared store. |
| Broker account identifier (broker-side user id) | ✅ | ❌ | Display + cross-check that the token belongs to the connecting user | Not used for profiling |
| Granted OAuth scopes | ✅ | ❌ | Audit / UI display | Read-only, market-data scope only |
| Connection status and timestamps | ✅ | ❌ | Show connection state, drive token expiry | — |
| Broker password / PIN / TOTP | ❌ | ❌ | **Never requested and never stored.** OAuth code exchange only — we never see a broker password. | — |
| Orders / funds / holdings / positions | ❌ | ❌ | **No such endpoint exists in our broker clients.** A build-time test fails if one is added. | — |

**Data-safety answers for this category**

- Is the broker data **ephemeral** (processed but not stored)? **No** — the access token is stored
  (encrypted) so live data survives an app restart. Everything else about it is ephemeral.
- Is it **required** or **optional**? **Optional** — the user explicitly taps "Connect Broker".
- Is it **encrypted in transit**? **Yes** — HTTPS/WSS only.
- Can the user **delete** it? **Yes**, three ways: "Disconnect" in the broker settings (revokes at
  the broker and deletes the row), full account deletion, or simply never connecting.
- Is it **shared with third parties**? **No.** It goes to the broker it belongs to and nowhere else.

**Reviewer note.** The broker token is scoped to market data. It cannot place an order, read funds,
or move money, because the corresponding API calls do not exist in the codebase. This is enforced
by `read-only-enforcement.test.ts`, which scans the broker client sources for order/funds/holdings
path fragments and fails the test run if any appear.

### Advertising ID specifics

- Collected by the Google Mobile Ads SDK, not by our backend.
- Shared with Google (AdMob) as the ad-serving partner.
- Purposes: **Advertising or marketing** only. Not used for analytics or personalisation outside ads.
- Users can change/delete the advertising ID in Android Settings, and can withdraw consent in-app
  via **Profile → Privacy & Ad Consent Settings** (`UMP` privacy options form).
- `AD_ID` permission is contributed by the Ads SDK manifest merge; it disappears automatically if
  the ads dependency is removed.

---

## Data handling statements

**Encryption in transit** — Yes. HTTPS/WSS only; `android:usesCleartextTraffic="false"`, and the
release build uses `MIXED_CONTENT_NEVER_ALLOW`.

**Data deletion request** — Yes. In-app: Profile → *Delete Account & Data*. Web:
`https://sikhotrading.in/delete-account`. Deletion writes a pseudonymous tombstone
(`email_sha256` in `009_account_deletion_tombstones.sql`) so the account cannot be resurrected;
it stores a hash, not the email.

**Data retention** — `010_retention_checkpoints.sql` defines the retention windows. Trade history
is retained for the account lifetime so P&L reporting stays consistent; deleting the account
removes it.

**Children** — The app is not directed to children. See `content-rating.md`; target audience is 18+.

**Data not collected but sometimes assumed by reviewers:**

| Type | Why a reviewer might expect it | Reality |
|---|---|---|
| Purchase history | The app has a "subscription" concept in its UI strings | Billing is disabled (`SUBSCRIPTIONS_ENABLED=false`); no purchase is ever made or recorded |
| Financial info | It is a "trading" app | Balances are virtual and server-generated; no payment instrument is collected |
| Contacts | Social/leaderboard features are common | None implemented |

If billing is enabled in a future build, **purchase history must be flipped to Collected** before
that release is uploaded.
