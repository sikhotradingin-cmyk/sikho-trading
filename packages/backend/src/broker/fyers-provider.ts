import { Candle, QuoteSnapshot, Timeframe } from '@trading/shared';
import { createHash } from 'node:crypto';
import type { BrokerCredentials } from '../config.js';
import { redactBrokerError, scrubUrl } from './redact.js';
import type {
  BrokerAuthUrl,
  BrokerDataProvider,
  BrokerFeed,
  BrokerSession,
  ExchangedToken,
  HistoricalQuery,
  TokenValidation,
} from './types.js';

/**
 * Per-user Fyers data provider (API v3).
 *
 * Endpoints used (market data / auth only):
 *   GET  https://api-t1.fyers.in/api/v3/generate-authcode   (consent page)
 *   POST https://api-t1.fyers.in/api/v3/validate-authcode   (code -> token; SHA-256 appIdHash)
 *   GET  https://api-t1.fyers.in/api/v3/profile             (token validation)
 *   GET  https://api-t1.fyers.in/data/history               (historical candles)
 *   GET  https://api-t1.fyers.in/data/quotes                (REST snapshot)
 *   wss  (socket URL returned by the v3 data socket endpoint)
 *   POST https://api-t1.fyers.in/api/v3/logout              (revoke)
 *
 * No order / funds / holdings / positions endpoint exists in this file by design.
 */
export const FYERS_AUTH_URL = 'https://api-t1.fyers.in/api/v3/generate-authcode';
export const FYERS_VALIDATE_AUTHCODE_URL = 'https://api-t1.fyers.in/api/v3/validate-authcode';
export const FYERS_PROFILE_URL = 'https://api-t1.fyers.in/api/v3/profile';
export const FYERS_HISTORY_URL = 'https://api-t1.fyers.in/data/history';
export const FYERS_QUOTES_URL = 'https://api-t1.fyers.in/data/quotes';
export const FYERS_LOGOUT_URL = 'https://api-t1.fyers.in/api/v3/logout';

/**
 * Fyers requires `appIdHash = sha256(app_id + ":" + secret)` on the token-exchange call.
 * Exported so tests can assert it without duplicating the formula.
 */
export function fyersAppIdHash(appId: string, secret: string): string {
  return createHash('sha256').update(`${appId}:${secret}`, 'utf8').digest('hex');
}

/** Fyers resolution strings. 1D uses "D"; intraday uses "<minutes>". */
export function fyersResolution(tf: Timeframe): string | null {
  switch (tf) {
    case '1m':
      return '1';
    case '3m':
      return '3';
    case '5m':
      return '5';
    case '15m':
      return '15';
    case '30m':
      return '30';
    case '1h':
      return '60';
    case '1D':
      return 'D';
    default:
      return null;
  }
}

export interface FyersProviderOptions {
  credentials: BrokerCredentials;
  fetchImpl?: typeof fetch;
  webSocketImpl?: any;
  /** Override the socket URL lookup (tests). */
  socketUrl?: string;
}

export class FyersBrokerError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly brokerCode?: string
  ) {
    super(message);
    this.name = 'FyersBrokerError';
  }
}

export class FyersProvider implements BrokerDataProvider {
  readonly broker = 'FYERS' as const;
  readonly displayName = 'Fyers';

  private readonly credentials: BrokerCredentials;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: any;
  private readonly socketUrl?: string;

  constructor(options: FyersProviderOptions) {
    this.credentials = options.credentials;
    this.fetchImpl = options.fetchImpl || fetch;
    this.WebSocketImpl = options.webSocketImpl;
    this.socketUrl = options.socketUrl;
  }

  isConfigured(credentialsOverride?: BrokerCredentials): boolean {
    const creds = credentialsOverride ?? this.credentials;
    return Boolean(creds.appId && creds.secret && creds.redirectUri);
  }

  buildAuthUrl(_userId: string, state: string, _codeVerifier?: string, credentialsOverride?: BrokerCredentials): BrokerAuthUrl {
    const creds = credentialsOverride ?? this.credentials;
    if (!creds.appId || !creds.redirectUri) {
      throw new FyersBrokerError('FYERS_APP_ID, FYERS_SECRET and FYERS_REDIRECT_URI must all be set.');
    }
    const url = new URL(FYERS_AUTH_URL);
    url.searchParams.set('client_id', creds.appId);
    url.searchParams.set('redirect_uri', creds.redirectUri);
    url.searchParams.set('response_type', 'code');
    // `state` is opaque to Fyers and echoed back; we validate it server-side.
    url.searchParams.set('state', state);
    return { url: url.toString(), state };
  }

  async exchangeCode(code: string, _codeVerifier?: string, credentialsOverride?: BrokerCredentials): Promise<ExchangedToken> {
    const creds = credentialsOverride ?? this.credentials;
    if (!this.isConfigured(creds)) {
      throw new FyersBrokerError('Fyers OAuth is not configured on this deployment.');
    }
    const payload = {
      grant_type: 'authorization_code',
      appIdHash: fyersAppIdHash(creds.appId!, creds.secret!),
      code,
    };

    const res = await this.fetchImpl(FYERS_VALIDATE_AUTHCODE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });

    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || (typeof json?.s === 'string' && json.s.toUpperCase() !== 'OK')) {
      throw new FyersBrokerError('Fyers token exchange was rejected.', res.status, `FYERS_${json?.code ?? res.status}`);
    }

    const accessToken = json?.access_token;
    if (typeof accessToken !== 'string' || accessToken.length < 8) {
      throw new FyersBrokerError('Fyers token response did not contain an access token.', res.status, 'MALFORMED_TOKEN_RESPONSE');
    }

    return {
      accessToken,
      refreshToken: typeof json?.refresh_token === 'string' ? json.refresh_token : undefined,
      brokerUserId: typeof json?.fy_id === 'string' ? json.fy_id : undefined,
      grantedScopes: ['data'],
    };
  }

  async validateToken(accessToken: string): Promise<TokenValidation> {
    try {
      const res = await this.fetchImpl(FYERS_PROFILE_URL, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 401 || res.status === 403) return { valid: false, reason: 'UNAUTHORIZED' };
      const json: any = await res.json().catch(() => ({}));
      // Fyers v3 returns { s: "ok", code: 200, data: {...} } or { s: "error", code, message }.
      if (typeof json?.s === 'string' && json.s.toLowerCase() === 'error') {
        const code = Number(json?.code);
        if (code === 401 || code === 403) return { valid: false, reason: 'UNAUTHORIZED' };
        return { valid: false, reason: `FYERS_${json?.code ?? 'ERROR'}` };
      }
      if (!res.ok) return { valid: false, reason: `HTTP_${res.status}` };
      return { valid: true, brokerUserId: json?.data?.fy_id ? String(json.data.fy_id) : undefined, expiresAt: null };
    } catch (err) {
      redactBrokerError(err); // normalise, never surface
      return { valid: false, reason: 'NETWORK' };
    }
  }

  async openFeed(session: BrokerSession, subscriptions: string[]): Promise<BrokerFeed> {
    const url = this.socketUrl || 'wss://socket.fyers.in/data/websocket/v3';
    return new FyersFeed(url, session, subscriptions, this.WebSocketImpl);
  }

  async fetchHistorical(session: BrokerSession, query: HistoricalQuery): Promise<Candle[]> {
    const resolution = fyersResolution(query.timeframe);
    if (!resolution) return [];
    const symbol = this.toBrokerSymbol(query.globalId);
    if (!symbol) return [];

    const nowSec = Math.floor(Date.now() / 1000);
    const toSec = query.to ?? nowSec;
    const fromSec = query.from ?? toSec - 30 * 24 * 3600;

    const url = new URL(FYERS_HISTORY_URL);
    url.searchParams.set('symbol', symbol);
    url.searchParams.set('resolution', resolution);
    url.searchParams.set('date_format', '1');
    url.searchParams.set('range_from', String(fromSec));
    url.searchParams.set('range_to', String(toSec));
    url.searchParams.set('cont_flag', '1');

    const res = await this.fetchImpl(url.toString(), {
      headers: { Authorization: `Bearer ${session.accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(12000),
    });

    if (res.status === 401 || res.status === 403) {
      throw new FyersBrokerError('Fyers historical request rejected (token expired).', res.status, 'UNAUTHORIZED');
    }
    if (!res.ok) {
      throw new FyersBrokerError(`Fyers historical request failed: ${scrubUrl(url.toString())}`, res.status, `HTTP_${res.status}`);
    }

    const json: any = await res.json().catch(() => ({}));
    if (typeof json?.s === 'string' && json.s.toLowerCase() === 'error') {
      throw new FyersBrokerError('Fyers historical request returned an error.', res.status, `FYERS_${json?.code ?? 'ERROR'}`);
    }

    const raw: any[] = Array.isArray(json?.candles) ? json.candles : [];
    const candles: Candle[] = [];
    for (const row of raw) {
      if (!Array.isArray(row) || row.length < 5) continue;
      const time = Math.floor(Number(row[0]));
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5] ?? 0);
      if (!Number.isFinite(time) || time <= 0) continue;
      if (![open, high, low, close].every((n) => Number.isFinite(n) && n > 0)) continue;
      candles.push({ time, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
    }
    candles.sort((a, b) => a.time - b.time);
    return query.limit && query.limit > 0 ? candles.slice(-query.limit) : candles;
  }

  async revoke(accessToken: string): Promise<boolean> {
    try {
      const res = await this.fetchImpl(FYERS_LOGOUT_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fyers_id: '' }),
        signal: AbortSignal.timeout(8000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Our globalId is `EXCHANGE:SYMBOL:TOKEN`. Fyers wants `EXCHANGE:SYMBOL-SERIES`, which is the
   * symbol in the middle segment. When the middle segment is missing we refuse rather than guess.
   */
  toBrokerSymbol(globalId: string): string | null {
    const parts = String(globalId || '').split(':');
    if (parts.length < 2) return null;
    const [exchange, symbol] = parts;
    if (!exchange || !symbol) return null;
    return `${exchange}:${symbol}`;
  }
}

/**
 * One user's Fyers data socket. Same isolation contract as UpstoxFeed: ticks go only to the owning
 * user's listener and are never written to any shared store.
 */
export class FyersFeed implements BrokerFeed {
  readonly broker = 'FYERS' as const;
  private ws: any = null;
  private open = false;
  private tickListener: ((q: QuoteSnapshot) => void) | null = null;
  private expiredListener: ((reason: string) => void) | null = null;
  private errorListener: ((err: unknown) => void) | null = null;
  private currentSubs: string[] = [];

  constructor(
    private readonly socketUrl: string,
    private readonly session: BrokerSession,
    subscriptions: string[],
    private readonly WebSocketImpl: any
  ) {
    this.currentSubs = [...subscriptions];
  }

  async subscribe(globalIds: string[]): Promise<void> {
    this.currentSubs = Array.from(new Set([...this.currentSubs, ...globalIds]));
    if (!this.ws) this.connect();
    else if (this.open) this.sendSubscribe(this.currentSubs);
  }

  async unsubscribe(globalIds: string[]): Promise<void> {
    this.currentSubs = this.currentSubs.filter((id) => !globalIds.includes(id));
    if (this.open && this.ws) this.sendSubscribe(this.currentSubs);
  }

  onTick(listener: (quote: QuoteSnapshot) => void): void {
    this.tickListener = listener;
  }

  onExpired(listener: (reason: string) => void): void {
    this.expiredListener = listener;
  }

  onError(listener: (err: unknown) => void): void {
    this.errorListener = listener;
  }

  isOpen(): boolean {
    return this.open;
  }

  private connect(): void {
    const WS = this.WebSocketImpl || (globalThis as any).WebSocket;
    if (!WS) throw new Error('No WebSocket implementation available for Fyers feed.');
    const ws = new WS(this.socketUrl);
    this.ws = ws;

    ws.onopen = () => {
      this.open = true;
      this.sendAuthorize();
    };

    ws.onmessage = (event: any) => {
      if (!this.tickListener) return;
      let msg: any;
      try {
        msg = typeof event.data === 'string' ? JSON.parse(event.data) : null;
      } catch {
        return;
      }
      if (!msg) return;

      if (msg.type === 'error' || msg.s === 'error') {
        const code = Number(msg.code);
        if (code === 401 || code === 403) this.expiredListener?.('WS_UNAUTHORIZED');
        else this.errorListener?.(new Error(`Fyers socket error ${msg.code ?? ''}`));
        return;
      }

      const ticks = Array.isArray(msg.d) ? msg.d : msg.v ? [{ ...msg.v, symbol: msg.symbol }] : [];
      for (const t of ticks) {
        const ltp = Number(t?.ltp ?? t?.v?.lp);
        if (!Number.isFinite(ltp) || ltp <= 0) continue;
        const symbol = String(t?.symbol || t?.s || '');
        if (!symbol) continue;
        this.tickListener({
          globalId: symbol,
          token: symbol,
          ltp,
          open: Number(t?.open_price ?? t?.v?.o ?? ltp),
          high: Number(t?.high_price ?? t?.v?.h ?? ltp),
          low: Number(t?.low_price ?? t?.v?.l ?? ltp),
          close: Number(t?.prev_close_price ?? t?.v?.c ?? ltp),
          volume: Number.isFinite(Number(t?.vol_traded_today)) ? Number(t.vol_traded_today) : undefined,
          providerTimestamp: Number(t?.last_traded_time) ? Number(t.last_traded_time) * 1000 : Date.now(),
          lastTradeTimestamp: Number(t?.last_traded_time) ? Number(t.last_traded_time) * 1000 : undefined,
          receiveTimestamp: Date.now(),
          source: 'FYERS',
          isSimulated: false,
        } as QuoteSnapshot);
      }
    };

    ws.onerror = (err: any) => this.errorListener?.(err);

    ws.onclose = (ev: any) => {
      this.open = false;
      if (ev?.code === 1008 || ev?.code === 4001) this.expiredListener?.('WS_CLOSED_UNAUTHORIZED');
    };
  }

  private sendAuthorize(): void {
    try {
      this.ws?.send(
        JSON.stringify({
          T: 'auth',
          type: 'auth',
          data: { access_token: this.session.accessToken, fyers_id: this.session.brokerUserId || '' },
        })
      );
    } catch (err) {
      this.errorListener?.(err);
    }
  }

  private sendSubscribe(symbols: string[]): void {
    try {
      this.ws?.send(
        JSON.stringify({ T: 'SUB_L2_DP', type: 'subscribe', symbol: symbols, data: { symbols, mode: 'Full' } })
      );
    } catch (err) {
      this.errorListener?.(err);
    }
  }

  async close(): Promise<void> {
    this.open = false;
    this.tickListener = null;
    this.expiredListener = null;
    this.errorListener = null;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
  }
}
