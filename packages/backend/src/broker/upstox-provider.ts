import { Candle, InstrumentMetadata, QuoteSnapshot, Timeframe } from '@trading/shared';
import type { BrokerCredentials } from '../config.js';
import {
  decodeUpstoxFeedResponseProto,
  UpstoxAdapter,
  upstoxEpochMs,
} from '../providers/upstox-adapter.js';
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
 * Per-user Upstox data provider.
 *
 * Unlike `UpstoxAdapter` (which runs on ONE shared operator analytics token), this class is handed
 * the individual user's own access token for every call. It reuses the verified pieces of the
 * existing adapter:
 *
 *   - `UpstoxAdapter.initMasterOnly()` for BOD ISIN-based equity, index, NFO/BFO, and MCX keys
 *   - `decodeUpstoxFeedResponseProto` for MarketDataFeedV3 protobuf frames
 *   - `upstoxEpochMs` for timestamp normalisation
 *
 * Endpoints used (all market data / auth only):
 *   POST https://api.upstox.com/v2/login/authorization/token   (code -> token)
 *   GET  https://api.upstox.com/v2/user/profile                (token validation)
 *   GET  https://api.upstox.com/v3/feed/market-data-feed/authorize (feed redirect url)
 *   GET  https://api.upstox.com/v3/historical-candle/...       (historical candles)
 *   GET  https://api.upstox.com/v2/market-quote/quotes         (REST snapshot fallback)
 *   DELETE https://api.upstox.com/v2/login/authorization/detach (revoke)
 *
 * There is NO order, funds, holdings or positions endpoint anywhere in this file by design.
 */

const UPSTOX_API = 'https://api.upstox.com';
export const UPSTOX_AUTH_URL = 'https://api.upstox.com/v2/login/authorization/dialog';
export const UPSTOX_TOKEN_URL = `${UPSTOX_API}/v2/login/authorization/token`;
export const UPSTOX_PROFILE_URL = `${UPSTOX_API}/v2/user/profile`;
export const UPSTOX_FEED_AUTHORIZE_URL = `${UPSTOX_API}/v3/feed/market-data-feed/authorize`;
export const UPSTOX_QUOTE_URL = `${UPSTOX_API}/v2/market-quote/quotes`;
export const UPSTOX_LOGOUT_URL = `${UPSTOX_API}/v2/login/authorization/detach`;

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/**
 * ASSUMPTION: Upstox daily access tokens do not include an `expires_at` or `expires_in` field in
 * `/v2/login/authorization/token` or `/v2/user/profile`; Upstox invalidates issued user tokens
 * daily around 03:30 AM IST. When the broker response omits explicit expiry metadata, we compute
 * the next 03:30:00 IST timestamp as `expiresAt` AND still enforce immediate HTTP 401/403 + WS
 * unauthorized close detection at runtime.
 */
export function computeNextUpstoxExpiryMs(nowMs: number = Date.now()): number {
  const istShifted = new Date(nowMs + IST_OFFSET_MS);
  const year = istShifted.getUTCFullYear();
  const month = istShifted.getUTCMonth();
  const day = istShifted.getUTCDate();

  // 03:30:00 IST expressed in shifted-UTC milliseconds, then converted back to real UTC epoch ms.
  let targetUtcMs = Date.UTC(year, month, day, 3, 30, 0, 0) - IST_OFFSET_MS;
  if (targetUtcMs <= nowMs) {
    targetUtcMs = Date.UTC(year, month, day + 1, 3, 30, 0, 0) - IST_OFFSET_MS;
  }
  return targetUtcMs;
}

function parseOptionalBrokerExpiryMs(payload: any, nowMs: number): number | null {
  if (!payload || typeof payload !== 'object') return null;
  const rawExpiresAt = payload.expires_at ?? payload.expiresAt ?? payload?.data?.expires_at;
  if (typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0) {
    return rawExpiresAt < 100_000_000_000 ? rawExpiresAt * 1000 : rawExpiresAt;
  }
  if (typeof rawExpiresAt === 'string' && rawExpiresAt.trim()) {
    const asNum = Number(rawExpiresAt);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 100_000_000_000 ? asNum * 1000 : asNum;
    }
    const parsedDate = Date.parse(rawExpiresAt);
    if (Number.isFinite(parsedDate) && parsedDate > 0) return parsedDate;
  }
  const rawExpiresIn = payload.expires_in ?? payload.expiresIn ?? payload?.data?.expires_in;
  if (typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0) {
    return nowMs + rawExpiresIn * 1000;
  }
  return null;
}

let sharedMasterPromise: Promise<UpstoxAdapter> | null = null;
let sharedMasterInstance: UpstoxAdapter | null = null;

/** Lazily loads the Upstox BOD instrument master once per process (no network if local .gz exists). */
export async function ensureUpstoxInstrumentMaster(): Promise<UpstoxAdapter> {
  if (sharedMasterInstance) return sharedMasterInstance;
  if (!sharedMasterPromise) {
    sharedMasterPromise = (async () => {
      const adapter = new UpstoxAdapter({});
      await adapter.initMasterOnly();
      sharedMasterInstance = adapter;
      return adapter;
    })();
  }
  return sharedMasterPromise;
}

export interface InstrumentMasterLookup {
  resolveInstrument(globalIdOrKey: string): InstrumentMetadata | undefined;
}

/** Maps our canonical timeframe to Upstox v3 `unit`/`interval` path segments. */
export function upstoxTimeframeSegment(tf: Timeframe): { unit: string; interval: string } | null {
  switch (tf) {
    case '1m':
      return { unit: 'minutes', interval: '1' };
    case '3m':
      return { unit: 'minutes', interval: '3' };
    case '5m':
      return { unit: 'minutes', interval: '5' };
    case '15m':
      return { unit: 'minutes', interval: '15' };
    case '30m':
      return { unit: 'minutes', interval: '30' };
    case '1h':
      return { unit: 'hours', interval: '1' };
    case '1D':
      return { unit: 'days', interval: '1' };
    default:
      return null;
  }
}

/** Unix seconds -> YYYY-MM-DD in IST, which is what the Upstox historical path expects. */
export function toIstDateString(unixSeconds: number): string {
  // Shift to IST, then read the UTC getters of the shifted instant.
  const shifted = new Date((unixSeconds + 5 * 3600 + 1800) * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export interface UpstoxProviderOptions {
  credentials: BrokerCredentials;
  /** Injectable for tests: must be a fetch-compatible function. */
  fetchImpl?: typeof fetch;
  /** Injectable WebSocket constructor for tests. */
  webSocketImpl?: any;
  /** Injectable instrument master lookup (defaults to the loaded Upstox BOD master). */
  instrumentMaster?: InstrumentMasterLookup;
  /** Injectable clock for deterministic expiry tests. */
  now?: () => number;
}

export class UpstoxBrokerError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly brokerCode?: string
  ) {
    super(message);
    this.name = 'UpstoxBrokerError';
  }
}

export class UpstoxProvider implements BrokerDataProvider {
  readonly broker = 'UPSTOX' as const;
  readonly displayName = 'Upstox';

  private readonly credentials: BrokerCredentials;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: any;
  private instrumentMaster: InstrumentMasterLookup | null;
  private readonly now: () => number;

  constructor(options: UpstoxProviderOptions) {
    this.credentials = options.credentials;
    this.fetchImpl = options.fetchImpl || fetch;
    this.WebSocketImpl = options.webSocketImpl;
    this.instrumentMaster = options.instrumentMaster ?? sharedMasterInstance;
    this.now = options.now ?? Date.now;
  }

  private async ensureMaster(): Promise<InstrumentMasterLookup | null> {
    if (this.instrumentMaster) return this.instrumentMaster;
    try {
      this.instrumentMaster = await ensureUpstoxInstrumentMaster();
      return this.instrumentMaster;
    } catch {
      return null;
    }
  }

  isConfigured(credentialsOverride?: BrokerCredentials): boolean {
    const creds = credentialsOverride ?? this.credentials;
    return Boolean(creds.appId && creds.secret && creds.redirectUri);
  }

  buildAuthUrl(_userId: string, state: string, _codeVerifier?: string, credentialsOverride?: BrokerCredentials): BrokerAuthUrl {
    const creds = credentialsOverride ?? this.credentials;
    if (!creds.appId || !creds.redirectUri) {
      throw new UpstoxBrokerError('UPSTOX_CLIENT_ID, UPSTOX_CLIENT_SECRET and UPSTOX_REDIRECT_URI must all be set.');
    }
    const url = new URL(UPSTOX_AUTH_URL);
    url.searchParams.set('client_id', creds.appId);
    url.searchParams.set('redirect_uri', creds.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', state);
    // Read-only: the only data scope requested is market data + profile.
    url.searchParams.set('scope', 'market_data');
    return { url: url.toString(), state };
  }

  async exchangeCode(code: string, _codeVerifier?: string, credentialsOverride?: BrokerCredentials): Promise<ExchangedToken> {
    const creds = credentialsOverride ?? this.credentials;
    if (!this.isConfigured(creds)) {
      throw new UpstoxBrokerError('Upstox OAuth is not configured on this deployment.');
    }
    const body = new URLSearchParams({
      code,
      client_id: creds.appId!,
      client_secret: creds.secret!,
      redirect_uri: creds.redirectUri!,
      grant_type: 'authorization_code',
    });

    const res = await this.fetchImpl(UPSTOX_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(15000),
    });

    if (res.status === 401 || res.status === 403) {
      throw new UpstoxBrokerError('Upstox token exchange unauthorized.', res.status, 'UNAUTHORIZED');
    }
    if (!res.ok) {
      // Never surface the response body: it can echo the code or secret.
      throw new UpstoxBrokerError('Upstox token exchange was rejected.', res.status, `HTTP_${res.status}`);
    }

    const json: any = await res.json().catch(() => ({}));
    const accessToken = json?.access_token;
    if (typeof accessToken !== 'string' || accessToken.length < 8) {
      throw new UpstoxBrokerError('Upstox token response did not contain an access token.', res.status, 'MALFORMED_TOKEN_RESPONSE');
    }

    const nowMs = this.now();
    // ASSUMPTION: Fall back to next 03:30 IST when Upstox omits explicit expiry in token response.
    const expiresAt = parseOptionalBrokerExpiryMs(json, nowMs) ?? computeNextUpstoxExpiryMs(nowMs);

    return {
      accessToken,
      refreshToken: typeof json?.refresh_token === 'string' ? json.refresh_token : undefined,
      expiresAt,
      brokerUserId: typeof json?.user_id === 'string' ? json.user_id : undefined,
      grantedScopes: typeof json?.scope === 'string' ? json.scope.split(/[\s,]+/).filter(Boolean) : ['market_data'],
    };
  }

  async validateToken(accessToken: string): Promise<TokenValidation> {
    try {
      const res = await this.fetchImpl(UPSTOX_PROFILE_URL, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 401 || res.status === 403) {
        return { valid: false, reason: 'UNAUTHORIZED' };
      }
      if (!res.ok) {
        return { valid: false, reason: `HTTP_${res.status}` };
      }
      const json: any = await res.json().catch(() => ({}));
      const userId = json?.data?.user_id;
      const nowMs = this.now();
      const expiresAt = parseOptionalBrokerExpiryMs(json, nowMs) ?? computeNextUpstoxExpiryMs(nowMs);
      return {
        valid: true,
        brokerUserId: typeof userId === 'string' ? userId : undefined,
        // ASSUMPTION: Upstox access tokens reset daily around 03:30 IST when profile omits expiry.
        expiresAt,
      };
    } catch (err) {
      const safe = redactBrokerError(err);
      return { valid: false, reason: safe.name === 'TimeoutError' ? 'NETWORK' : 'NETWORK' };
    }
  }

  /** Authorises a WebSocket feed URL for THIS user's token only. */
  private async authorizeFeedUrl(accessToken: string): Promise<string> {
    const res = await this.fetchImpl(UPSTOX_FEED_AUTHORIZE_URL, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 401 || res.status === 403) {
      throw new UpstoxBrokerError('Upstox feed authorisation rejected (token expired).', res.status, 'UNAUTHORIZED');
    }
    if (!res.ok) {
      throw new UpstoxBrokerError('Upstox feed authorisation failed.', res.status, `HTTP_${res.status}`);
    }
    const json: any = await res.json().catch(() => ({}));
    const feedUrl = json?.data?.authorizedRedirectUri || json?.data?.authorized_redirect_uri;
    if (typeof feedUrl !== 'string' || !feedUrl) {
      throw new UpstoxBrokerError('Upstox feed authorisation returned no URL.', res.status, 'MALFORMED_FEED_RESPONSE');
    }
    return feedUrl;
  }

  async openFeed(session: BrokerSession, subscriptions: string[]): Promise<BrokerFeed> {
    await this.ensureMaster();
    const feedUrl = await this.authorizeFeedUrl(session.accessToken);
    return new UpstoxFeed(
      feedUrl,
      session.broker,
      subscriptions,
      this.WebSocketImpl,
      (gid) => this.toBrokerSymbol(gid),
      (brokerKey) => this.fromBrokerSymbol(brokerKey)
    );
  }

  async fetchHistorical(session: BrokerSession, query: HistoricalQuery): Promise<Candle[]> {
    const segment = upstoxTimeframeSegment(query.timeframe);
    if (!segment) return [];

    await this.ensureMaster();
    const brokerSymbol = this.toBrokerSymbol(query.globalId);
    if (!brokerSymbol) return [];

    const encodedKey = encodeURIComponent(brokerSymbol);
    const nowSec = Math.floor(this.now() / 1000);
    const toSec = query.to ?? nowSec;
    const fromSec = query.from ?? toSec - 30 * 24 * 3600;

    const url =
      `https://api.upstox.com/v3/historical-candle/${encodedKey}/` +
      `${segment.unit}/${segment.interval}/${toIstDateString(toSec)}/${toIstDateString(fromSec)}`;

    const res = await this.fetchImpl(url, {
      headers: { Authorization: `Bearer ${session.accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(12000),
    });

    if (res.status === 401 || res.status === 403) {
      throw new UpstoxBrokerError('Upstox historical request rejected (token expired).', res.status, 'UNAUTHORIZED');
    }
    if (!res.ok) {
      throw new UpstoxBrokerError(
        `Upstox historical request failed: ${scrubUrl(url)}`,
        res.status,
        `HTTP_${res.status}`
      );
    }

    const json: any = await res.json().catch(() => ({}));
    const raw: any[] = Array.isArray(json?.data?.candles) ? json.data.candles : [];
    const candles: Candle[] = [];
    for (const row of raw) {
      if (!Array.isArray(row) || row.length < 5) continue;
      const time = Math.floor(upstoxEpochMs(row[0]) / 1000);
      if (!Number.isFinite(time) || time <= 0) continue;
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5] ?? 0);
      if (![open, high, low, close].every((n) => Number.isFinite(n) && n > 0)) continue;
      candles.push({ time, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
    }
    candles.sort((a, b) => a.time - b.time);
    return query.limit && query.limit > 0 ? candles.slice(-query.limit) : candles;
  }

  async revoke(accessToken: string): Promise<boolean> {
    try {
      const res = await this.fetchImpl(UPSTOX_LOGOUT_URL, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Resolves a canonical `EXCHANGE:SYMBOL:TOKEN` globalId (or an already-formatted Upstox key) to
   * Upstox's exact `instrument_key` using the Upstox BOD instrument master:
   *   - Equities: `NSE_EQ|INE...` (ISIN-based, never raw numeric NSE token)
   *   - Indices:  `NSE_INDEX|Nifty 50`, `BSE_INDEX|SENSEX`, etc.
   *   - F&O:      `NSE_FO|<token>`, `BSE_FO|<token>`
   *   - MCX:      `MCX_FO|<token>`
   *
   * Never guesses an `NSE|<numericToken>` equity key — returns null if an equity cannot be
   * resolved to an ISIN-backed master entry.
   */
  toBrokerSymbol(globalId: string): string | null {
    const raw = String(globalId || '').trim();
    if (!raw) return null;

    // Already an Upstox instrument_key (e.g. `NSE_EQ|INE002A01018` or `NSE_INDEX|Nifty 50`).
    if (raw.includes('|') && !raw.includes(':')) {
      return raw;
    }

    const master = this.instrumentMaster ?? sharedMasterInstance;
    if (master) {
      const resolved = master.resolveInstrument(raw);
      if (resolved?.upstoxInstrumentKey) {
        return resolved.upstoxInstrumentKey;
      }
      // Handle DEMO fixture ids (e.g. `NSE:NIFTY50:999000` -> `NSE:NIFTY 50:99926000`)
      if (raw === 'NSE:NIFTY50:999000') {
        const nifty = master.resolveInstrument('NSE:NIFTY 50:99926000');
        if (nifty?.upstoxInstrumentKey) return nifty.upstoxInstrumentKey;
      }
    }

    const parts = raw.split(':');
    if (parts.length < 3) return null;
    const [exchangeRaw, symbol, token] = parts;
    const exchange = exchangeRaw.toUpperCase();
    if (!exchange || !symbol || !token) return null;

    // Token slot explicitly carries an Upstox key
    if (token.includes('|')) return token;

    // Derivatives use segment_FO|<exchange_token> in Upstox when master is not yet hydrated
    if (exchange === 'NFO' && /^\d+$/.test(token)) return `NSE_FO|${token}`;
    if (exchange === 'BFO' && /^\d+$/.test(token)) return `BSE_FO|${token}`;
    if (exchange === 'MCX' && /^\d+$/.test(token)) return `MCX_FO|${token}`;

    // Equities require ISIN (`NSE_EQ|INE...`) and spot indices require exact Upstox index names;
    // refuse to guess a malformed `NSE|2885` key.
    return null;
  }

  /** Maps an incoming Upstox `instrument_key` back to our canonical `globalId`. */
  fromBrokerSymbol(instrumentKey: string): string {
    const master = this.instrumentMaster ?? sharedMasterInstance;
    if (master) {
      const resolved = master.resolveInstrument(instrumentKey);
      if (resolved?.globalId) return resolved.globalId;
    }
    return instrumentKey;
  }
}

/**
 * One user's Upstox MarketDataFeedV3 socket.
 *
 * Ticks are delivered ONLY to the `listener` registered by the owning UserFeedManager, which is
 * scoped to that user's request context. Nothing in this class writes to a shared cache, DB,
 * Redis, pub/sub channel or log.
 */
export class UpstoxFeed implements BrokerFeed {
  readonly broker;
  private ws: any = null;
  private open = false;
  private tickListener: ((q: QuoteSnapshot) => void) | null = null;
  private expiredListener: ((reason: string) => void) | null = null;
  private errorListener: ((err: unknown) => void) | null = null;
  /** Canonical globalIds requested by the user. */
  private currentSubs: string[] = [];
  /** Map from Upstox `instrument_key` -> canonical `globalId`(s) requested by this session. */
  private keyToGlobalIds = new Map<string, Set<string>>();

  constructor(
    private readonly authorizedUrl: string,
    broker: BrokerFeed['broker'],
    subscriptions: string[],
    private readonly WebSocketImpl: any,
    private readonly toKey: (globalId: string) => string | null = (id) => id,
    private readonly fromKey: (instrumentKey: string) => string = (k) => k
  ) {
    this.broker = broker;
    this.registerSubscriptions(subscriptions);
  }

  private registerSubscriptions(globalIds: string[]): string[] {
    const upstoxKeys: string[] = [];
    for (const gid of globalIds) {
      const key = this.toKey(gid);
      if (!key) continue;
      if (!this.currentSubs.includes(gid)) {
        this.currentSubs.push(gid);
      }
      if (!this.keyToGlobalIds.has(key)) {
        this.keyToGlobalIds.set(key, new Set());
      }
      this.keyToGlobalIds.get(key)!.add(gid);
      upstoxKeys.push(key);
    }
    return Array.from(new Set(upstoxKeys));
  }

  async subscribe(globalIds: string[]): Promise<void> {
    const newKeys = this.registerSubscriptions(globalIds);
    if (!this.ws) {
      this.connect();
    } else if (this.open && newKeys.length > 0) {
      this.sendSubscribe(Array.from(this.keyToGlobalIds.keys()));
    }
  }

  async unsubscribe(globalIds: string[]): Promise<void> {
    const toRemove = new Set(globalIds);
    this.currentSubs = this.currentSubs.filter((id) => !toRemove.has(id));
    const unsubKeys: string[] = [];
    for (const [key, gids] of this.keyToGlobalIds.entries()) {
      for (const id of toRemove) gids.delete(id);
      if (gids.size === 0) {
        this.keyToGlobalIds.delete(key);
        unsubKeys.push(key);
      }
    }
    if (this.open && this.ws && unsubKeys.length > 0) {
      this.sendUnsubscribe(unsubKeys);
    }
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
    if (!WS) throw new Error('No WebSocket implementation available for Upstox feed.');
    // Upstox MarketDataFeedV3 expects a protobuf subprotocol.
    const ws = new WS(this.authorizedUrl, ['proto']);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      this.open = true;
      const keys = Array.from(this.keyToGlobalIds.keys());
      if (keys.length > 0) {
        this.sendSubscribe(keys);
      }
    };

    ws.onmessage = (event: any) => {
      if (!this.tickListener) return;
      try {
        const buf = Buffer.from(event.data as ArrayBuffer);
        const ticks = decodeUpstoxFeedResponseProto(buf);
        for (const tick of ticks) {
          if (!tick.instrumentKey) continue;
          const ltp = Number(tick.ltp);
          if (!Number.isFinite(ltp) || ltp <= 0) continue;

          const mappedIds = this.keyToGlobalIds.get(tick.instrumentKey);
          const targetGlobalIds =
            mappedIds && mappedIds.size > 0
              ? Array.from(mappedIds)
              : [this.fromKey(tick.instrumentKey)];

          for (const canonicalId of targetGlobalIds) {
            const tokenPart = canonicalId.includes(':') ? canonicalId.split(':').slice(2).join(':') : tick.instrumentKey;
            this.tickListener({
              globalId: canonicalId,
              token: tokenPart || tick.instrumentKey,
              ltp,
              open: Number(tick.open ?? ltp),
              high: Number(tick.high ?? ltp),
              low: Number(tick.low ?? ltp),
              close: Number(tick.close ?? tick.cp ?? ltp),
              bidPrice: tick.bidPrice,
              bidQty: tick.bidQty,
              askPrice: tick.askPrice,
              askQty: tick.askQty,
              volume: tick.volume,
              openInterest: tick.oi,
              providerTimestamp: upstoxEpochMs(tick.currentTs) || upstoxEpochMs(tick.ltt),
              lastTradeTimestamp: upstoxEpochMs(tick.ltt),
              receiveTimestamp: Date.now(),
              source: 'UPSTOX',
              isSimulated: false,
            } as QuoteSnapshot);
          }
        }
      } catch (err) {
        this.errorListener?.(err);
      }
    };

    ws.onerror = (err: any) => {
      const msg = String(err?.message || err || '');
      if (msg.includes('401') || msg.includes('403') || msg.toLowerCase().includes('unauthorized')) {
        this.expiredListener?.('WS_HANDSHAKE_UNAUTHORIZED');
        return;
      }
      this.errorListener?.(err);
    };

    ws.onclose = (ev: any) => {
      this.open = false;
      // Upstox closes with a policy-violation-ish code on an expired/revoked token.
      if (
        ev?.code === 1008 ||
        ev?.code === 4001 ||
        ev?.code === 4401 ||
        String(ev?.reason || '').toLowerCase().includes('unauthorized') ||
        String(ev?.reason || '').includes('401')
      ) {
        this.expiredListener?.('WS_CLOSED_UNAUTHORIZED');
      }
    };
  }

  private sendSubscribe(keys: string[]): void {
    if (!this.ws || keys.length === 0) return;
    try {
      this.ws.send(
        JSON.stringify({
          guid: `sikho-${Date.now()}`,
          method: 'sub',
          data: { mode: 'full', instrumentKeys: keys },
        })
      );
    } catch (err) {
      this.errorListener?.(err);
    }
  }

  private sendUnsubscribe(keys: string[]): void {
    if (!this.ws || keys.length === 0) return;
    try {
      this.ws.send(
        JSON.stringify({
          guid: `sikho-unsub-${Date.now()}`,
          method: 'unsub',
          data: { mode: 'full', instrumentKeys: keys },
        })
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
    this.keyToGlobalIds.clear();
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
  }
}
