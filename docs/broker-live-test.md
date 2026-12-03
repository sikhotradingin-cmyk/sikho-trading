# Broker Connect — Owner Live Test Guide (Upstox)

> **Purpose:** Step-by-step instructions for the owner to verify **LIVE_BROKER** mode using a real Upstox account against `sikho-trading-api.onrender.com` and `SikhoTrading-v43-closedtest.apk`.

---

## 1. Pre-requisites on Render (`sikho-trading-api`)
Confirm the following environment variables are set on Render:
- `BROKER_CONNECT_ENABLED=true`
- `BROKER_UPSTOX_ENABLED=true`
- `BROKER_BYO_KEY_ENABLED=true`
- `BROKER_PARTNER_LOGIN_ENABLED=false`
- `BROKER_FYERS_ENABLED=false`
- `BROKER_TOKEN_ENC_KEY=<32-byte base64 AES-256-GCM key>`
- `APP_DEEPLINK_BASE=sikhotrading://broker-callback`

*(Optional for Quick Connect owner testing only: set `BROKER_PARTNER_ALLOWLIST_EMAILS=<your-email>` plus `UPSTOX_CLIENT_ID`, `UPSTOX_CLIENT_SECRET`, `UPSTOX_REDIRECT_URI`.)*

---

## 2. Create Your Upstox Developer App (Own API Key Mode)
1. Open [https://account.upstox.com/developer/apps](https://account.upstox.com/developer/apps) and sign in with your Upstox account.
2. Click **New App**.
3. Set **App Name** (e.g., `Sikho Trading Personal`).
4. Set **Redirect URL** to the exact URL shown in the app wizard:
   ```
   https://sikho-trading-api.onrender.com/api/v1/broker/upstox/callback
   ```
5. Create the app and copy the **API Key** (`client_id`) and **API Secret** (`client_secret`).

---

## 3. Connect in the Sikho Trading App
1. Open **Sikho Trading** (`versionCode 43`) and sign in.
2. Tap **Connect Broker** (from the Markets header chip, Explore card, Chart header chip, or Profile -> Data Mode).
3. Select **Upstox** -> follow the 4-step **Own API Key** wizard:
   - Paste your **API Key** and **API Secret**.
   - Tap **Test & Connect**.
4. Complete the Upstox login (mobile/OTP/PIN/TOTP happens **only** on Upstox's hosted OAuth page — never inside Sikho Trading).
5. On the callback page, tap **Open Sikho Trading** (or wait for the `sikhotrading://broker-callback?broker=upstox&status=success` deep link).

---

## 4. What Should Appear & What Screenshots to Capture
1. **Header / Profile Badge:** Shows `LIVE • Upstox (your account)` and disclosure `"Live data via your broker account • Orders are virtual"`.
2. **Markets / Watchlist / Index Strip:** Live LTP and % change updating during market hours (or last close + `"Market closed"` outside `09:15–15:30 IST` / weekends).
3. **Chart:** TradingView chart loads live candles & ticks for `NSE:RELIANCE` or `NSE:NIFTY 50` (and unsupported symbols show `"Live data unavailable"` without crashing).
4. **Virtual Order Ticket & Positions:** Place a small virtual order -> confirm it executes **only** in the virtual paper account (verify in your real Upstox app that **zero** real orders/positions were created).
5. **Disconnect / Delete:** Tap **Disconnect** (or **Remove saved API key**) -> verify mode returns to `PRACTICE` and live stream stops.

Capture screenshots of (1) Wizard, (2) Connected `LIVE • Upstox` badge + Markets, (3) Live Chart, (4) Virtual Order confirmation, and (5) Disconnected `PRACTICE` state.
