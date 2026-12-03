# Broker Connect — Partner Go-Live & Rollback Runbook

> **Purpose:** Exact env flag changes when Upstox (or Fyers) partner OAuth approval is granted, and how to roll back immediately without an app update.

---

## 1. Go-Live Checklist (After Upstox Partner Approval)
1. Confirm `UPSTOX_CLIENT_ID`, `UPSTOX_CLIENT_SECRET`, and `UPSTOX_REDIRECT_URI` (`https://sikho-trading-api.onrender.com/api/v1/broker/upstox/callback`) are set in Render (`sikho-trading-api` -> Environment).
2. Verify `BROKER_CONNECT_ENABLED=true`, `BROKER_UPSTOX_ENABLED=true`, `BROKER_TOKEN_ENC_KEY` is present.
3. Flip:
   - `BROKER_PARTNER_LOGIN_ENABLED=true`
4. Keep `BROKER_BYO_KEY_ENABLED=true` so existing Own-API-Key users continue working seamlessly.
5. Verify `/api/v1/app-config` returns `brokerPartnerLoginEnabled: true` and `brokers[upstox].partnerEnabled: true`.
6. Verify the **Quick Connect (1-Tap)** button appears in the mobile app's Upstox Connect sheet without requiring an APK update.

---

## 2. Fyers Go-Live (Blocked Until Verified)
Do **not** set `BROKER_FYERS_ENABLED=true` until:
1. Official Fyers API v3 raw WebSocket URL, authentication handshake, and binary/JSON tick frame format are verified with live credentials.
2. `FyersProvider` is tested end-to-end against live/sandbox Fyers v3 endpoints.

---

## 3. Instant Rollback (Zero App Update Required)
- **Disable Quick Connect only (keep BYO working):**
  Set `BROKER_PARTNER_LOGIN_ENABLED=false` on Render -> **Save Changes** (restarts in ~30s).
- **Disable all Broker Connect routes & UI immediately:**
  Set `BROKER_CONNECT_ENABLED=false` on Render -> all `/api/v1/broker/*` and `/api/v1/data-mode` routes disappear (`404`), active feeds close, and all users fall back to `PRACTICE` mode.
