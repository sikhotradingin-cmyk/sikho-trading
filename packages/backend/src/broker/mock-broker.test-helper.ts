import { Candle, QuoteSnapshot } from '@trading/shared';
import type {
  BrokerAuthUrl,
  BrokerDataProvider,
  BrokerFeed,
  BrokerSession,
  ExchangedToken,
  HistoricalQuery,
  TokenValidation,
} from './types.js';
import type { BrokerId } from '../config.js';

/**
 * Deterministic in-memory broker used by the test suite.
 *
 * It never opens a socket and never calls `fetch`. Tests drive it explicitly through
 * `emitTick()` / `expire()` so isolation assertions are fully synchronous and repeatable.
 */
export class MockFeed implements BrokerFeed {
  readonly broker: BrokerId;
  private tickListener: ((q: QuoteSnapshot) => void) | null = null;
  private expiredListener: ((reason: string) => void) | null = null;
  private errorListener: ((err: unknown) => void) | null = null;
  private open = true;

  readonly subscribed = new Set<string>();
  closed = false;
  /** Every tick this feed ever delivered, for cross-user leak assertions. */
  readonly deliveredTicks: Array<{ globalId: string; ltp: number }> = [];

  constructor(broker: BrokerId, initial: string[] = []) {
    this.broker = broker;
    initial.forEach((id) => this.subscribed.add(id));
  }

  async subscribe(globalIds: string[]): Promise<void> {
    globalIds.forEach((id) => this.subscribed.add(id));
  }

  async unsubscribe(globalIds: string[]): Promise<void> {
    globalIds.forEach((id) => this.subscribed.delete(id));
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

  async close(): Promise<void> {
    this.open = false;
    this.closed = true;
  }

  // --- test drivers -------------------------------------------------------------------------
  emitTick(globalId: string, ltp: number): void {
    this.deliveredTicks.push({ globalId, ltp });
    this.tickListener?.({
      globalId,
      token: globalId,
      ltp,
      open: ltp,
      high: ltp,
      low: ltp,
      close: ltp,
      providerTimestamp: Date.now(),
      receiveTimestamp: Date.now(),
      source: this.broker === 'FYERS' ? 'FYERS' : 'UPSTOX',
      isSimulated: false,
    } as QuoteSnapshot);
  }

  expire(reason = 'TOKEN_EXPIRED'): void {
    this.expiredListener?.(reason);
  }

  fail(err: unknown): void {
    this.errorListener?.(err);
  }

  simulateDrop(): void {
    this.open = false;
  }
}

export interface MockProviderOptions {
  broker: BrokerId;
  /** Token value this mock considers valid. */
  expectedToken?: string;
  /** Pre-canned token issued by exchangeCode. */
  issuedToken?: string;
  expiresAt?: number | null;
  historical?: Candle[];
  fetch?: typeof fetch;
}

export class MockBrokerProvider implements BrokerDataProvider {
  readonly broker: BrokerId;
  readonly displayName: string;

  readonly feeds: MockFeed[] = [];
  revokedTokens: string[] = [];
  exchangedCodes: Array<{ code: string; codeVerifier?: string }> = [];
  historicalCalls: HistoricalQuery[] = [];

  private readonly expectedToken: string;
  private readonly issuedToken: string;
  private readonly expiresAt: number | null;
  private readonly historical: Candle[];

  constructor(options: MockProviderOptions) {
    this.broker = options.broker;
    this.displayName = `${options.broker} (mock)`;
    this.expectedToken = options.expectedToken ?? 'valid-token';
    this.issuedToken = options.issuedToken ?? 'valid-token';
    this.expiresAt = options.expiresAt ?? null;
    this.historical = options.historical ?? [];
  }

  isConfigured(): boolean {
    return true;
  }

  buildAuthUrl(_userId: string, state: string): BrokerAuthUrl {
    return { url: `https://mock-broker.example/auth?state=${state}`, state };
  }

  async exchangeCode(code: string, codeVerifier?: string): Promise<ExchangedToken> {
    this.exchangedCodes.push({ code, codeVerifier });
    return {
      accessToken: this.issuedToken,
      expiresAt: this.expiresAt,
      brokerUserId: `broker-user-${this.broker}`,
      grantedScopes: ['data'],
    };
  }

  async validateToken(accessToken: string): Promise<TokenValidation> {
    if (accessToken !== this.expectedToken) return { valid: false, reason: 'UNAUTHORIZED' };
    return { valid: true, brokerUserId: `broker-user-${this.broker}`, expiresAt: this.expiresAt };
  }

  async openFeed(session: BrokerSession, subscriptions: string[]): Promise<BrokerFeed> {
    if (session.accessToken !== this.expectedToken) {
      // Mirrors a real 401 on the socket authorize call.
      const err: any = new Error('UNAUTHORIZED');
      err.status = 401;
      throw err;
    }
    const feed = new MockFeed(this.broker, subscriptions);
    // Tag with the owning user so tests can assert which feed a tick came from.
    (feed as any).ownerUserId = session.userId;
    this.feeds.push(feed);
    return feed;
  }

  async fetchHistorical(_session: BrokerSession, query: HistoricalQuery): Promise<Candle[]> {
    this.historicalCalls.push(query);
    return this.historical;
  }

  async revoke(accessToken: string): Promise<boolean> {
    this.revokedTokens.push(accessToken);
    return true;
  }

  toBrokerSymbol(globalId: string): string | null {
    return globalId.split(':').slice(0, 2).join(':');
  }
}
