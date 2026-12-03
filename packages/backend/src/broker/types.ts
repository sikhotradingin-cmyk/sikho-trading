import { Candle, QuoteSnapshot, Timeframe } from '@trading/shared';
import type { BrokerCredentials, BrokerId } from '../config.js';

export type { BrokerId };

/**
 * A per-user broker session as handed to the provider.
 *
 * `accessToken` is decrypted in memory only for the duration of a call or the lifetime of a live
 * WebSocket and is never persisted decrypted, cached in a shared store, or logged.
 */
export interface BrokerSession {
  userId: string;
  broker: BrokerId;
  accessToken: string;
  /** Broker-side identity of the account (display + cross-check only). */
  brokerUserId?: string;
  expiresAt?: number | null;
}

export interface BrokerAuthUrl {
  url: string;
  /** Opaque single-use state that the callback must echo back. */
  state: string;
  /** PKCE verifier when the broker supports/requires it; stored server-side, never sent to client. */
  codeVerifier?: string;
}

export interface ExchangedToken {
  accessToken: string;
  /** Refresh token when the broker issues one. Stored sealed; never returned to the client. */
  refreshToken?: string;
  expiresAt?: number | null;
  brokerUserId?: string;
  grantedScopes?: string[];
}

export interface TokenValidation {
  valid: boolean;
  expiresAt?: number | null;
  brokerUserId?: string;
  reason?: 'EXPIRED' | 'UNAUTHORIZED' | 'NETWORK' | 'MALFORMED' | string;
}

/** An open live feed. Implementations own the transport; callers only see ticks and close(). */
export interface BrokerFeed {
  readonly broker: BrokerId;
  /** Subscribe to ticks for these canonical global ids. Resolves once wired. */
  subscribe(globalIds: string[]): Promise<void>;
  unsubscribe(globalIds: string[]): Promise<void>;
  /** Registers the only legal consumer of this feed's ticks. */
  onTick(listener: (quote: QuoteSnapshot) => void): void;
  onExpired(listener: (reason: string) => void): void;
  onError(listener: (err: unknown) => void): void;
  isOpen(): boolean;
  close(): Promise<void>;
}

export interface HistoricalQuery {
  globalId: string;
  timeframe: Timeframe;
  /** Unix seconds, inclusive. */
  from?: number;
  /** Unix seconds, inclusive. */
  to?: number;
  limit?: number;
}

/**
 * READ-ONLY broker data provider contract.
 *
 * There is deliberately no method for placing, modifying or cancelling orders, reading funds,
 * holdings or positions, or requesting any trading scope. Adding one would break the read-only
 * guarantee that `read-only-enforcement.test.ts` asserts.
 */
export interface BrokerDataProvider {
  readonly broker: BrokerId;
  readonly displayName: string;

  /** Builds the broker consent URL for a specific user. */
  buildAuthUrl(userId: string, state: string, codeVerifier?: string, credentialsOverride?: BrokerCredentials): BrokerAuthUrl;

  /** Trades the authorization code for an access token (server-to-server only). */
  exchangeCode(code: string, codeVerifier?: string, credentialsOverride?: BrokerCredentials): Promise<ExchangedToken>;

  /** Confirms a token still works and reads its expiry. Never throws for an expected 401. */
  validateToken(accessToken: string): Promise<TokenValidation>;

  /** Opens a live market-data feed for one user's own token. */
  openFeed(session: BrokerSession, subscriptions: string[]): Promise<BrokerFeed>;

  /** Fetches historical candles with the user's own token. */
  fetchHistorical(session: BrokerSession, query: HistoricalQuery): Promise<Candle[]>;

  /** Best-effort token revocation at the broker. Must not throw. */
  revoke(accessToken: string): Promise<boolean>;

  /** Maps our canonical globalId to this broker's symbol/instrument id. */
  toBrokerSymbol(globalId: string): string | null;
}
