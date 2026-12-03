# Sikho Trading — Real-Device Testing Guide (Debug APK)

This guide explains how to configure backend URLs, networking, WebView DevTools (`chrome://inspect`), and sign-in when testing `com.indianpapertrading.debug` (`app-debug.apk`) on a physical Android phone.

---

## (a) Default Backend URL (Production Render)
- By default, the debug build points to:
  ```
  https://sikho-trading-api.onrender.com
  ```
- You can override the compiled default at build time using Gradle properties or environment variables:
  ```powershell
  .\gradlew.bat assembleDebug -PdebugServerUrl="http://192.168.1.50:4000"
  ```
  or set `DEBUG_SERVER_URL` in your shell environment before building.

---

## (b) Local Backend via LAN IP (Same Wi-Fi)
1. Connect your PC and Android phone to the **same Wi-Fi network**.
2. Start the backend locally on port `4000` (`HOST=0.0.0.0`, `PORT=4000`).
3. Allow inbound TCP port `4000` in **Windows Defender Firewall** (Private network):
   ```powershell
   New-NetFirewallRule -DisplayName "Sikho Trading Backend 4000" -Direction Inbound -Protocol TCP -LocalPort 4000 -Action Allow
   ```
4. Find your PC's IPv4 address (`ipconfig`), e.g. `192.168.1.50`, and use `http://192.168.1.50:4000` in the Debug Server URL picker.
5. **Debug-Only Cleartext HTTP/WS:**
   - Release builds strictly enforce `android:usesCleartextTraffic="false"` and `MIXED_CONTENT_NEVER_ALLOW`.
   - Debug builds (`src/debug/AndroidManifest.xml` + `src/debug/res/xml/network_security_config.xml`) enable `cleartextTrafficPermitted="true"` and `MIXED_CONTENT_ALWAYS_ALLOW` **only in debug** so `http://<PC-LAN-IP>:4000` and `ws://<PC-LAN-IP>:4000/ws` work without affecting release security.

---

## (c) Local Backend via USB (`adb reverse`)
If Wi-Fi isolation blocks LAN traffic, connect your phone via USB with **USB Debugging** enabled:
```powershell
adb reverse tcp:4000 tcp:4000
```
Then set the Debug Server URL inside the app to:
```
http://localhost:4000
```

---

## (d) WebSocket URL Derivation & CORS Origin
- **WebSocket URL:** The SPA derives the WebSocket endpoint directly from `API_BASE` in `app.js`:
  ```js
  const wsUrl = API_BASE.replace(/^http/, 'ws') + '/ws';
  ```
  - `https://sikho-trading-api.onrender.com` → `wss://sikho-trading-api.onrender.com/ws`
  - `http://192.168.1.50:4000` → `ws://192.168.1.50:4000/ws`
  - `http://localhost:4000` → `ws://localhost:4000/ws`
- **CORS & WebSocket Origin:** The Android WebView serves the SPA from `https://appassets.androidplatform.net` (via `WebViewAssetLoader`).
  - Backend production defaults (`DEFAULT_ALLOWED_ORIGINS` in `packages/backend/src/server.ts`) explicitly allow `https://appassets.androidplatform.net` for both HTTP CORS and `/ws` upgrades.
  - When running a local backend with custom `CORS_ORIGIN`, include `https://appassets.androidplatform.net`:
    ```env
    CORS_ORIGIN=https://appassets.androidplatform.net,http://localhost:4000
    ```

---

## (e) Using the Debug Server URL Modal (Dev Picker)
- In debug builds (`ENABLE_DEV_SERVER_PICKER = true`), tap the **Server status / URL** row on the Auth screen (or Profile diagnostics) to open the **Server Config** modal (`#modal-server-config`).
- Enter your backend URL (`https://sikho-trading-api.onrender.com`, `http://<PC-LAN-IP>:4000`, or `http://localhost:4000`) and tap **Save**.
- The URL is saved to `localStorage` (`tz_api_base`), immediately updates `API_BASE`, reconnects the WebSocket, and refreshes `/api/v1/feed-health`. *(In release builds, `ENABLE_DEV_SERVER_PICKER = false` and this picker is disabled.)*

---

## Sign-In Note (Debug Key vs. Google Sign-In)
- `app-debug.apk` is signed with the **Android debug keystore** (`~/.android/debug.keystore`), **not** the Play upload keystore.
- **Google Sign-In** (`CredentialManager`) will fail with a developer/SHA-1 mismatch unless your debug keystore's SHA-1 fingerprint is registered in the Google Cloud Console OAuth 2.0 Android client.
- **Email / Password login & registration** (and `/api/v1/auth/dev-login` against a local dev backend) work immediately without needing debug SHA-1 registration.

---

## Chrome DevTools (`chrome://inspect`)
- `MainActivity.kt` enables `WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)` (`true` in debug, `false` in release).
- Connect the phone over USB, open `chrome://inspect/#devices` in desktop Chrome, and click **inspect** under `com.indianpapertrading.debug` to view Console logs, Network requests, and DOM/chart errors live.
