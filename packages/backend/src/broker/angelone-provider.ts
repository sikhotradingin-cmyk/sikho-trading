import { Candle, QuoteSnapshot, Timeframe } from '@trading/shared';
import { WebSocket } from 'ws';
import type { BrokerCredentials } from '../config.js';
import { redactBrokerError } from './redact.js';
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
 * Per-user Angel One SmartAPI read-only data provider.
 *
 * Endpoints used (market data & session auth only):
 *   POST https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword
 *   GET  https://apiconnect.angelone.in/rest/secure/angelbroking/user/v1/getProfile
 *   POST https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData
 *   POST https://apiconnect.angelone.in/rest/secure/angelbroking/user/v1/logout
 *   WSS  wss://smartapisocket.angelone.in/smart-stream
 *
 * Security & Read-Only Contract:
 *   - MPIN/password and TOTP are used strictly in memory for `loginByPassword` and are NEVER stored or logged.
 *   - Only the resulting `jwtToken` + `feedToken` envelope is sealed in BrokerTokenVault.
 *   - Zero order, funds, holdings, or positions endpoints exist in this file.
 */

export const ANGELONE_LOGIN_URL = 'https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword';
export const ANGELONE_PROFILE_URL = 'https://apiconnect.angelone.in/rest/secure/angelbroking/user/v1/getProfile';
export const ANGELONE_CANDLE_URL = 'https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData';
export const ANGELONE_LOGOUT_URL = 'https://apiconnect.angelone.in/rest/secure/angelbroking/user/v1/logout';
export const ANGELONE_WS_URL = 'wss://smartapisocket.angelone.in/smart-stream';

export class NotImplementedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotImplementedError';
  }
}

export class AngelOneBrokerError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly brokerCode?: string
  ) {
    super(message);
    this.name = 'AngelOneBrokerError';
  }
}

export interface AngelOneSessionEnvelope {
  apiKey: string;
  clientCode: string;
  jwtToken: string;
  feedToken: string;
}

export function parseAngelOneEnvelope(rawToken: string): AngelOneSessionEnvelope | null {
  if (!rawToken) return null;
  try {
    const parsed = JSON.parse(rawToken);
    if (parsed && typeof parsed === 'object' && parsed.jwtToken && parsed.apiKey && parsed.clientCode) {
      return {
        apiKey: String(parsed.apiKey),
        clientCode: String(parsed.clientCode),
        jwtToken: String(parsed.jwtToken),
        feedToken: String(parsed.feedToken || ''),
      };
    }
  } catch {
    // Allow raw JWT in unit tests
  }
  return null;
}

export function angelOneExchangeSegment(exchange: string): { segment: string; exchangeType: number } | null {
  switch (exchange.toUpperCase()) {
    case 'NSE':
      return { segment: 'NSE', exchangeType: 1 };
    case 'NFO':
      return { segment: 'NFO', exchangeType: 2 };
    case 'BSE':
      return { segment: 'BSE', exchangeType: 3 };
    case 'BFO':
      return { segment: 'BFO', exchangeType: 4 };
    case 'MCX':
      return { segment: 'MCX', exchangeType: 5 };
    default:
      return null;
  }
}

export function angelOneInterval(tf: Timeframe): string | null {
  switch (tf) {
    case '1m':
      return 'ONE_MINUTE';
    case '3m':
      return 'THREE_MINUTE';
    case '5m':
      return 'FIVE_MINUTE';
    case '15m':
      return 'FIFTEEN_MINUTE';
    case '30m':
      return 'THIRTY_MINUTE';
    case '1h':
      return 'ONE_HOUR';
    case '1D':
      return 'ONE_DAY';
    default:
      return null;
  }
}

function toIstDateTimeStr(unixSeconds: number): string {
  const shifted = new Date((unixSeconds + 5 * 3600 + 1800) * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

export interface AngelOneProviderOptions {
  fetchImpl?: typeof fetch;
  webSocketImpl?: any;
  wsUrl?: string;
  clientPublicIp?: string;
}

export class AngelOneProvider implements BrokerDataProvider {
  readonly broker = 'ANGELONE' as const;
  readonly displayName = 'Angel One SmartAPI';

  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: any;
  private readonly wsUrl: string;
  private readonly clientPublicIp: string;

  constructor(options?: AngelOneProviderOptions) {
    this.fetchImpl = options?.fetchImpl || fetch;
    this.WebSocketImpl = options?.webSocketImpl;
    this.wsUrl = options?.wsUrl || ANGELONE_WS_URL;
    this.clientPublicIp = (options?.clientPublicIp || '').trim() || '45.115.52.180';
  }

  isConfigured(): boolean {
    return true;
  }

  buildAuthUrl(_userId: string, _state: string, _codeVerifier?: string, _credentialsOverride?: BrokerCredentials): BrokerAuthUrl {
    throw new NotImplementedError('Angel One SmartAPI uses direct API Key + Client Code + MPIN + TOTP session login.');
  }

  async exchangeCode(_code: string, _codeVerifier?: string, _credentialsOverride?: BrokerCredentials): Promise<ExchangedToken> {
    throw new NotImplementedError('Angel One SmartAPI uses direct session login.');
  }

  async loginWithCredentials(input: {
    apiKey: string;
    clientCode: string;
    mpin: string;
    totp: string;
  }): Promise<ExchangedToken> {
    const res = await this.fetchImpl(ANGELONE_LOGIN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-UserType': 'USER',
        'X-SourceID': 'WEB',
        'X-ClientLocalIP': '127.0.0.1',
        'X-ClientPublicIP': this.clientPublicIp,
        'X-MACAddress': '00:00:00:00:00:00',
        'X-PrivateKey': input.apiKey,
      },
      body: JSON.stringify({
        clientcode: input.clientCode,
        password: input.mpin,
        totp: input.totp,
      }),
      signal: AbortSignal.timeout(15000),
    });

    const json: any = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403 || json?.errorcode === 'AB1007' || json?.errorcode === 'AB1050') {
      throw new AngelOneBrokerError('Invalid Angel One Client Code, MPIN, TOTP, or API Key.', res.status || 401, 'UNAUTHORIZED');
    }
    if (!res.ok || !json?.status || !json?.data?.jwtToken) {
      throw new AngelOneBrokerError('Angel One SmartAPI login failed.', res.status, String(json?.errorcode || `HTTP_${res.status}`));
    }

    const envelope: AngelOneSessionEnvelope = {
      apiKey: input.apiKey,
      clientCode: input.clientCode,
      jwtToken: String(json.data.jwtToken),
      feedToken: String(json.data.feedToken || ''),
    };

    // Angel One SmartAPI daily session typically resets at midnight / early morning IST
    const now = Date.now();
    const ist = new Date(now + (5 * 60 + 30) * 60 * 1000);
    let expiresAt = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1, 0, 0, 0) - (5 * 60 + 30) * 60 * 1000;
    if (expiresAt <= now) expiresAt += 24 * 60 * 60 * 1000;

    return {
      accessToken: JSON.stringify(envelope),
      refreshToken: json.data.refreshToken ? String(json.data.refreshToken) : undefined,
      expiresAt,
      brokerUserId: input.clientCode,
      grantedScopes: ['market_data'],
    };
  }

  async validateToken(accessToken: string): Promise<TokenValidation> {
    const env = parseAngelOneEnvelope(accessToken);
    if (!env) return { valid: false, reason: 'MALFORMED' };

    try {
      const res = await this.fetchImpl(ANGELONE_PROFILE_URL, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${env.jwtToken}`,
          'X-PrivateKey': env.apiKey,
          'X-UserType': 'USER',
          'X-SourceID': 'WEB',
          'X-ClientLocalIP': '127.0.0.1',
          'X-ClientPublicIP': this.clientPublicIp,
          'X-MACAddress': '00:00:00:00:00:00',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10000),
      });
      if (res.status === 401 || res.status === 403) {
        return { valid: false, reason: 'EXPIRED' };
      }
      if (!res.ok) {
        return { valid: false, reason: `HTTP_${res.status}` };
      }
      const json: any = await res.json().catch(() => ({}));
      if (json?.status === false) {
        return { valid: false, reason: 'EXPIRED' };
      }
      return { valid: true, brokerUserId: env.clientCode };
    } catch (err) {
      redactBrokerError(err);
      return { valid: false, reason: 'NETWORK' };
    }
  }

  toBrokerSymbol(globalId: string): string | null {
    const parts = String(globalId || '').split(':');
    if (parts.length < 3) return null;
    const seg = angelOneExchangeSegment(parts[0]);
    const token = parts[2];
    if (!seg || !token) return null;
    return `${seg.segment}|${token}`;
  }

  async fetchHistorical(session: BrokerSession, query: HistoricalQuery): Promise<Candle[]> {
    const env = parseAngelOneEnvelope(session.accessToken);
    if (!env) throw new AngelOneBrokerError('Invalid Angel One session.', 401, 'UNAUTHORIZED');

    const parts = String(query.globalId || '').split(':');
    const seg = angelOneExchangeSegment(parts[0] || '');
    const symboltoken = parts[2] || '';
    const interval = angelOneInterval(query.timeframe);
    if (!seg || !symboltoken || !interval) return [];

    const toSec = query.to ?? Math.floor(Date.now() / 1000);
    const fromSec = query.from ?? toSec - (query.timeframe === '1D' ? 180 * 86400 : 14 * 86400);

    const res = await this.fetchImpl(ANGELONE_CANDLE_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.jwtToken}`,
        'X-PrivateKey': env.apiKey,
        'X-UserType': 'USER',
        'X-SourceID': 'WEB',
        'X-ClientLocalIP': '127.0.0.1',
        'X-ClientPublicIP': this.clientPublicIp,
        'X-MACAddress': '00:00:00:00:00:00',
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        exchange: seg.segment,
        symboltoken,
        interval,
        fromdate: toIstDateTimeStr(fromSec),
        todate: toIstDateTimeStr(toSec),
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (res.status === 401 || res.status === 403) {
      throw new AngelOneBrokerError('Angel One token expired.', res.status, 'UNAUTHORIZED');
    }
    if (!res.ok) {
      throw new AngelOneBrokerError('Angel One historical fetch failed.', res.status, `HTTP_${res.status}`);
    }

    const json: any = await res.json().catch(() => ({}));
    const rows: any[] = Array.isArray(json?.data) ? json.data : [];
    const candles: Candle[] = [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const ts = Math.floor(Date.parse(String(row[0])) / 1000);
      if (!Number.isFinite(ts)) continue;
      candles.push({
        time: ts,
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5] || 0),
      });
    }
    return candles.sort((a, b) => a.time - b.time);
  }

  async openFeed(session: BrokerSession, subscriptions: string[]): Promise<BrokerFeed> {
    const env = parseAngelOneEnvelope(session.accessToken);
    if (!env) throw new AngelOneBrokerError('Invalid Angel One session.', 401, 'UNAUTHORIZED');

    const WsCtor = this.WebSocketImpl ?? WebSocket;
    const tokenToGlobalId = new Map<string, string>();
    const activeSubs = new Set<string>(subscriptions);

    let tickListener: ((q: QuoteSnapshot) => void) | null = null;
    let expiredListener: ((reason: string) => void) | null = null;
    let errorListener: ((err: unknown) => void) | null = null;
    let open = false;
    let closed = false;
    let heartbeatTimer: NodeJS.Timeout | null = null;

    const ws = new WsCtor(this.wsUrl, {
      headers: {
        Authorization: env.jwtToken,
        'x-api-key': env.apiKey,
        'x-client-code': env.clientCode,
        'x-feed-token': env.feedToken,
      },
    });

    const sendSubAction = (action: 1 | 0, gids: string[]) => {
      if (!open || closed || gids.length === 0) return;
      const grouped = new Map<number, string[]>();
      for (const gid of gids) {
        const parts = gid.split(':');
        const seg = angelOneExchangeSegment(parts[0] || '');
        const token = parts[2];
        if (!seg || !token) continue;
        tokenToGlobalId.set(token, gid);
        const arr = grouped.get(seg.exchangeType) ?? [];
        arr.push(token);
        grouped.set(seg.exchangeType, arr);
      }
      const tokenList = Array.from(grouped.entries()).map(([exchangeType, tokens]) => ({
        exchangeType,
        tokens,
      }));
      if (tokenList.length === 0) return;
      ws.send(
        JSON.stringify({
          correlationID: 'sikho_live',
          action,
          params: { mode: 2, tokenList },
        })
      );
    };

    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        open = true;
        sendSubAction(1, Array.from(activeSubs));
        heartbeatTimer = setInterval(() => {
          try {
            if (open && !closed) ws.send('ping');
          } catch {}
        }, 25000);
        resolve();
      };
      const onError = (err: unknown) => {
        if (!open) reject(err);
        else errorListener?.(err);
      };
      ws.once?.('open', onOpen);
      ws.once?.('error', onError);
      if (typeof ws.addEventListener === 'function' && !ws.once) {
        ws.addEventListener('open', onOpen);
        ws.addEventListener('error', onError);
      }
    });

    const handleMessage = (raw: any) => {
      try {
        if (typeof raw === 'string') {
          if (raw === 'pong') return;
          const msg = JSON.parse(raw);
          if (msg?.ltp && msg?.token && tokenToGlobalId.has(String(msg.token))) {
            const gid = tokenToGlobalId.get(String(msg.token))!;
            tickListener?.({
              globalId: gid,
              token: String(msg.token),
              ltp: Number(msg.ltp),
              open: Number(msg.open ?? msg.ltp),
              high: Number(msg.high ?? msg.ltp),
              low: Number(msg.low ?? msg.ltp),
              close: Number(msg.close ?? msg.ltp),
              volume: Number(msg.volume ?? 0),
              providerTimestamp: Number(msg.timestamp || Date.now()),
              receiveTimestamp: Date.now(),
              source: 'SMARTAPI',
              isSimulated: false,
            } as QuoteSnapshot);
          }
          return;
        }
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        // SmartWebSocketV2 Mode 2 Quote binary packet >= 123 bytes
        if (buf.length >= 51) {
          const tokenEnd = buf.indexOf(0, 2);
          const token = buf.subarray(2, tokenEnd > 2 && tokenEnd <= 27 ? tokenEnd : 27).toString('utf8').trim();
          const gid = tokenToGlobalId.get(token);
          if (!gid) return;
          const ltp = buf.readInt32LE(43) / 100;
          const openP = buf.length >= 107 ? buf.readInt32LE(91) / 100 : ltp;
          const highP = buf.length >= 107 ? buf.readInt32LE(95) / 100 : ltp;
          const lowP = buf.length >= 107 ? buf.readInt32LE(99) / 100 : ltp;
          const closeP = buf.length >= 107 ? buf.readInt32LE(103) / 100 : ltp;
          const vol = buf.length >= 75 ? Number(buf.readBigInt64LE(67)) : 0;
          tickListener?.({
            globalId: gid,
            token,
            ltp,
            open: openP,
            high: highP,
            low: lowP,
            close: closeP,
            volume: vol,
            providerTimestamp: Date.now(),
            receiveTimestamp: Date.now(),
            source: 'SMARTAPI',
            isSimulated: false,
          } as QuoteSnapshot);
        }
      } catch (err) {
        errorListener?.(err);
      }
    };

    const handleClose = (code?: number) => {
      open = false;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (!closed && (code === 1008 || code === 4001 || code === 4003)) {
        expiredListener?.('TOKEN_EXPIRED');
      }
    };

    if (typeof ws.on === 'function') {
      ws.on('message', handleMessage);
      ws.on('close', handleClose);
    } else if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('message', (ev: any) => handleMessage(ev.data));
      ws.addEventListener('close', (ev: any) => handleClose(ev.code));
    }

    return {
      broker: 'ANGELONE',
      async subscribe(globalIds: string[]) {
        globalIds.forEach((id) => activeSubs.add(id));
        sendSubAction(1, globalIds);
      },
      async unsubscribe(globalIds: string[]) {
        globalIds.forEach((id) => activeSubs.delete(id));
        sendSubAction(0, globalIds);
      },
      onTick(listener) {
        tickListener = listener;
      },
      onExpired(listener) {
        expiredListener = listener;
      },
      onError(listener) {
        errorListener = listener;
      },
      isOpen() {
        return open && !closed;
      },
      async close() {
        closed = true;
        open = false;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        try {
          ws.close();
        } catch {}
      },
    };
  }

  async revoke(accessToken: string): Promise<boolean> {
    const env = parseAngelOneEnvelope(accessToken);
    if (!env) return false;
    try {
      const res = await this.fetchImpl(ANGELONE_LOGOUT_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.jwtToken}`,
          'X-PrivateKey': env.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ clientcode: env.clientCode }),
        signal: AbortSignal.timeout(5000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}
