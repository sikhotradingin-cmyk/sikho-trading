import { QuoteSnapshot } from '@trading/shared';
import type { BrokerId } from '../config.js';
import type { BrokerRepository } from './broker-repository.js';
import { redactBrokerError } from './redact.js';
import type { BrokerDataProvider, BrokerFeed, BrokerSession } from './types.js';
import { BrokerTokenVault } from './token-vault.js';

/**
 * Per-user live broker feed manager.
 *
 * THE DATA-ISOLATION CONTRACT
 * ---------------------------
 * A broker's market-data licence permits an individual user to consume their OWN account's data.
 * It does not permit redistribution. Therefore:
 *
 *   1. Every session is keyed by userId and holds that user's feed only.
 *   2. `getQuote(userId, globalId)` is the ONLY read path. There is no `getQuote(globalId)`
 *      overload, no global quote map, and no fallthrough to another user.
 *   3. Ticks are stored on the session object and nowhere else: not in the shared
 *      DeterministicProvider, not in Redis, not in Mongo, not in the DB, not in pub/sub.
 *   4. Tick payloads are never logged. Errors go through `redactBrokerError`.
 *   5. When a session ends (idle timeout, disconnect, token expiry, shutdown, account delete) its
 *      in-memory quote cache is dropped with it.
 *
 * `data-isolation.test.ts` asserts 1-5 behaviourally.
 */

export type UserFeedState = 'IDLE' | 'CONNECTING' | 'LIVE' | 'RECONNECTING' | 'EXPIRED' | 'CLOSED';

export interface UserFeedSession {
  userId: string;
  broker: BrokerId;
  state: UserFeedState;
  feed: BrokerFeed | null;
  /** This user's own ticks. Never shared, never persisted. */
  quotes: Map<string, QuoteSnapshot>;
  subscriptions: Set<string>;
  lastTickAt: number;
  connectedAt: number;
  idleTimer: NodeJS.Timeout | null;
  reconnectAttempts: number;
  reconnectTimer: NodeJS.Timeout | null;
  tokenExpiresAt: number | null;
  /** Callback the WebSocket layer registers to push "broker_expired" to this user only. */
  onExpired?: (reason: string) => void;
}

export interface UserFeedManagerOptions {
  repository: BrokerRepository;
  vault: BrokerTokenVault;
  providers: Map<BrokerId, BrokerDataProvider>;
  maxSessions?: number;
  idleTimeoutMs?: number;
  /** Hard ceiling on subscriptions per user to bound memory per socket. */
  maxSubscriptionsPerUser?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  now?: () => number;
  /** Invoked when a session receives a quote tick (strictly scoped to userId). */
  onSessionTick?: (userId: string, quote: QuoteSnapshot) => void;
  /** Invoked when a session expires (strictly scoped to userId). */
  onSessionExpired?: (userId: string, broker: BrokerId, reason: string) => void;
  /** Optional structured metric logger (defaults to console.info). */
  sessionLogger?: (message: string) => void;
}

export interface SessionStatus {
  userId: string;
  broker: BrokerId | null;
  state: UserFeedState;
  subscriptions: number;
  connectedAt: number | null;
  lastTickAt: number | null;
}

export interface SessionMetrics {
  activeSessions: number;
  maxSessions: number;
  utilizationPct: number;
  peakSessions: number;
  totalOpened: number;
  totalClosed: number;
  totalExpired: number;
  capRejections: number;
}

const DEFAULT_MAX_SUBSCRIPTIONS_PER_USER = 200;
/** After this many failed reopens the session is dropped rather than retrying forever. */
const MAX_RECONNECT_ATTEMPTS = 6;

export class SessionCapExceededError extends Error {
  constructor(limit: number) {
    super(`MAX_BROKER_SESSIONS (${limit}) reached. No new live broker sessions can be opened.`);
    this.name = 'SessionCapExceededError';
  }
}

export class NoActiveConnectionError extends Error {
  constructor(userId: string) {
    super(`User ${userId} has no ACTIVE broker connection.`);
    this.name = 'NoActiveConnectionError';
  }
}

export class UserFeedManager {
  private readonly sessions = new Map<string, UserFeedSession>();
  private readonly repository: BrokerRepository;
  private readonly vault: BrokerTokenVault;
  private readonly providers: Map<BrokerId, BrokerDataProvider>;
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly maxSubscriptionsPerUser: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly now: () => number;
  private onSessionTick?: (userId: string, quote: QuoteSnapshot) => void;
  private onSessionExpired?: (userId: string, broker: BrokerId, reason: string) => void;
  private readonly sessionLogger: (message: string) => void;
  private peakSessions = 0;
  private totalOpened = 0;
  private totalClosed = 0;
  private totalExpired = 0;
  private capRejections = 0;

  constructor(options: UserFeedManagerOptions) {
    this.repository = options.repository;
    this.vault = options.vault;
    this.providers = options.providers;
    this.maxSessions = options.maxSessions ?? 100;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 5 * 60 * 1000;
    this.maxSubscriptionsPerUser = options.maxSubscriptionsPerUser ?? DEFAULT_MAX_SUBSCRIPTIONS_PER_USER;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30000;
    this.now = options.now ?? Date.now;
    this.onSessionTick = options.onSessionTick;
    this.onSessionExpired = options.onSessionExpired;
    this.sessionLogger = options.sessionLogger ?? ((msg) => console.info(msg));
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  get maxSessionCount(): number {
    return this.maxSessions;
  }

  /** Aggregated capacity metrics against MAX_BROKER_SESSIONS (contains zero user or tick data). */
  getMetrics(): SessionMetrics {
    const activeSessions = this.sessions.size;
    const utilizationPct =
      this.maxSessions > 0 ? Math.round((activeSessions / this.maxSessions) * 10000) / 100 : 0;
    return {
      activeSessions,
      maxSessions: this.maxSessions,
      utilizationPct,
      peakSessions: this.peakSessions,
      totalOpened: this.totalOpened,
      totalClosed: this.totalClosed,
      totalExpired: this.totalExpired,
      capRejections: this.capRejections,
    };
  }

  /** Registers server-level per-user WebSocket listeners (still strictly keyed by userId). */
  setManagerListeners(listeners: {
    onSessionTick?: (userId: string, quote: QuoteSnapshot) => void;
    onSessionExpired?: (userId: string, broker: BrokerId, reason: string) => void;
  }): void {
    this.onSessionTick = listeners.onSessionTick;
    this.onSessionExpired = listeners.onSessionExpired;
  }

  private logSessionMetric(event: string, broker?: BrokerId): void {
    const m = this.getMetrics();
    this.sessionLogger(
      `[broker-sessions] event=${event}${broker ? ` broker=${broker}` : ''} active=${m.activeSessions}/${m.maxSessions} (${m.utilizationPct}%) peak=${m.peakSessions} opened=${m.totalOpened} expired=${m.totalExpired} capRejections=${m.capRejections}`
    );
  }

  /** Read-only status for the authenticated user. Contains no tokens and no tick data. */
  getStatus(userId: string): SessionStatus {
    const session = this.sessions.get(userId);
    if (!session) {
      return { userId, broker: null, state: 'IDLE', subscriptions: 0, connectedAt: null, lastTickAt: null };
    }
    return {
      userId,
      broker: session.broker,
      state: session.state,
      subscriptions: session.subscriptions.size,
      connectedAt: session.connectedAt || null,
      lastTickAt: session.lastTickAt || null,
    };
  }

  hasLiveSession(userId: string): boolean {
    const s = this.sessions.get(userId);
    return Boolean(s && (s.state === 'LIVE' || s.state === 'CONNECTING' || s.state === 'RECONNECTING'));
  }

  /**
   * Reads a quote from ONE user's own cache.
   *
   * The userId parameter is mandatory and is the entire security boundary of this method. There is
   * deliberately no overload that omits it.
   */
  getQuote(userId: string, globalId: string): QuoteSnapshot | null {
    const session = this.sessions.get(userId);
    if (!session) return null;
    return session.quotes.get(globalId) ?? null;
  }

  /** Snapshot copy for a user's own subscribed ids. Exported only for that user's response. */
  getQuoteMapCopy(userId: string): Map<string, QuoteSnapshot> {
    const session = this.sessions.get(userId);
    if (!session) return new Map();
    return new Map(session.quotes);
  }

  /**
   * Opens (or reuses) this user's single feed and subscribes the requested ids.
   * When `preferredBroker` is supplied and differs from an already-open session, the stale
   * session is closed first so switching brokers never leaves two sockets open or reuses the wrong feed.
   * Rejects when the user has no ACTIVE connection or the global session cap is hit.
   */
  async ensureSession(
    userId: string,
    globalIds: string[],
    preferredBroker?: BrokerId
  ): Promise<SessionStatus> {
    const existing = this.sessions.get(userId);
    if (existing) {
      if (preferredBroker && existing.broker !== preferredBroker) {
        await this.closeSession(userId);
      } else {
        if (globalIds.length > 0) await this.subscribe(userId, globalIds);
        return this.getStatus(userId);
      }
    }

    if (this.sessions.size >= this.maxSessions) {
      this.capRejections += 1;
      this.logSessionMetric('cap_rejected');
      throw new SessionCapExceededError(this.maxSessions);
    }

    const connection = preferredBroker
      ? await this.repository.findActive(userId, preferredBroker)
      : await this.repository.findAnyActive(userId);
    if (!connection) throw new NoActiveConnectionError(userId);

    const provider = this.providers.get(connection.broker);
    if (!provider) throw new NoActiveConnectionError(userId);

    // Skip an obviously-expired token without hitting the broker.
    if (connection.expiresAt && connection.expiresAt <= this.now()) {
      await this.repository.markStatus(connection.id, 'EXPIRED');
      throw new NoActiveConnectionError(userId);
    }

    const accessToken = this.vault.decrypt({
      ciphertextB64: connection.encryptedAccessToken,
      ivB64: connection.iv,
      authTagB64: connection.authTag,
      keyVersion: connection.keyVersion,
    });

    const session: UserFeedSession = {
      userId,
      broker: connection.broker,
      state: 'CONNECTING',
      feed: null,
      quotes: new Map(),
      subscriptions: new Set(),
      lastTickAt: 0,
      connectedAt: 0,
      idleTimer: null,
      reconnectAttempts: 0,
      reconnectTimer: null,
      tokenExpiresAt: connection.expiresAt,
    };
    this.sessions.set(userId, session);

    const brokerSession: BrokerSession = {
      userId,
      broker: connection.broker,
      accessToken,
      brokerUserId: connection.brokerUserId ?? undefined,
      expiresAt: connection.expiresAt,
    };

    const bounded = this.boundSubscriptions(globalIds);

    try {
      const feed = await provider.openFeed(brokerSession, bounded);
      session.feed = feed;
      bounded.forEach((id) => session.subscriptions.add(id));

      // The ONLY consumer of this feed's ticks is this session's own map (and this user's own WS).
      feed.onTick((quote) => {
        // Defence in depth: drop anything arriving for a session that already closed.
        const current = this.sessions.get(userId);
        if (current !== session) return;
        session.quotes.set(quote.globalId, quote);
        session.lastTickAt = this.now();
        if (session.state !== 'LIVE') {
          session.state = 'LIVE';
          session.connectedAt = this.now();
        }
        this.armIdleTimer(session);
        this.onSessionTick?.(userId, quote);
      });

      feed.onExpired((reason) => {
        this.handleExpiry(session, reason).catch(() => {
          /* expiry handling must never crash the socket callback */
        });
      });

      feed.onError((err) => {
        // Normalise and drop. Never log the tick or the token.
        const safe = redactBrokerError(err);
        // A 401-shaped failure is an expiry, not a transient blip: do not loop on it.
        if (safe.status === 401 || safe.status === 403 || safe.brokerCode === 'UNAUTHORIZED') {
          this.handleExpiry(session, 'ON_ERROR_UNAUTHORIZED').catch(() => {
            /* ignore */
          });
          return;
        }
        this.scheduleReconnect(session);
      });

      session.state = feed.isOpen() ? 'LIVE' : 'CONNECTING';
      if (session.state === 'LIVE') session.connectedAt = this.now();
      this.totalOpened += 1;
      if (this.sessions.size > this.peakSessions) {
        this.peakSessions = this.sessions.size;
      }
      this.logSessionMetric('session_opened', connection.broker);
      this.armIdleTimer(session);
      return this.getStatus(userId);
    } catch (err) {
      // Clean up the half-built session so a retry starts fresh.
      this.sessions.delete(userId);
      throw err;
    }
  }

  async subscribe(userId: string, globalIds: string[]): Promise<SessionStatus> {
    const session = this.sessions.get(userId);
    if (!session || !session.feed) throw new NoActiveConnectionError(userId);

    const bounded = this.boundSubscriptions(globalIds, session);
    if (bounded.length === 0) return this.getStatus(userId);

    await session.feed.subscribe(bounded);
    bounded.forEach((id) => session.subscriptions.add(id));
    this.armIdleTimer(session);
    return this.getStatus(userId);
  }

  async unsubscribe(userId: string, globalIds: string[]): Promise<SessionStatus> {
    const session = this.sessions.get(userId);
    if (!session) return this.getStatus(userId);
    if (session.feed) {
      try {
        await session.feed.unsubscribe(globalIds);
      } catch {
        /* best effort */
      }
    }
    globalIds.forEach((id) => {
      session.subscriptions.delete(id);
      // Do not keep serving a quote the user unsubscribed from.
      session.quotes.delete(id);
    });
    return this.getStatus(userId);
  }

  /** Closes a user's feed and drops every cached tick. Safe to call when no session exists. */
  async closeSession(userId: string, reason: UserFeedState = 'CLOSED'): Promise<void> {
    const session = this.sessions.get(userId);
    if (!session) return;
    this.sessions.delete(userId);
    this.totalClosed += 1;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
    session.quotes.clear();
    session.subscriptions.clear();
    session.state = reason;
    try {
      await session.feed?.close();
    } catch {
      /* best effort */
    }
    session.feed = null;
    this.logSessionMetric(reason === 'EXPIRED' ? 'session_expired' : 'session_closed', session.broker);
  }

  /** Drops all sessions. Called on shutdown and after a bulk account deletion. */
  async closeAll(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    await Promise.all(ids.map((id) => this.closeSession(id)));
  }

  /** Persists EXPIRED and notifies only that user. Also called by a periodic token sweep. */
  private async handleExpiry(session: UserFeedSession, reason: string): Promise<void> {
    session.state = 'EXPIRED';
    session.quotes.clear(); // stop serving data from a dead token immediately
    this.totalExpired += 1;

    const connection = await this.repository.findActive(session.userId, session.broker).catch(() => null);
    if (connection) {
      await this.repository.markStatus(connection.id, 'EXPIRED').catch(() => {
        /* the user still gets the WS event even if persistence failed */
      });
    }

    // Scoped to this user's socket only.
    session.onExpired?.(reason);
    this.onSessionExpired?.(session.userId, session.broker, reason);

    await this.closeSession(session.userId, 'EXPIRED');
  }

  /**
   * Reopens a dropped feed with exponential backoff (base * 2^n, capped).
   *
   * Cached quotes are cleared first so a reconnecting user is never served a tick from before the
   * outage as if it were live. Each attempt re-reads this user's own connection and re-decrypts
   * their own token; nothing is shared with any other session.
   */
  private scheduleReconnect(session: UserFeedSession): void {
    if (!this.sessions.has(session.userId)) return;
    if (session.reconnectTimer) return;
    if (session.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      // Give up; the user falls back to PRACTICE on their next read.
      this.closeSession(session.userId).catch(() => {
        /* ignore */
      });
      return;
    }

    session.state = 'RECONNECTING';
    session.quotes.clear();

    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** session.reconnectAttempts);
    session.reconnectAttempts += 1;

    session.reconnectTimer = setTimeout(() => {
      session.reconnectTimer = null;
      this.reopenAfterDrop(session).catch(() => this.scheduleReconnect(session));
    }, delay);
    session.reconnectTimer.unref?.();
  }

  private async reopenAfterDrop(session: UserFeedSession): Promise<void> {
    if (!this.sessions.has(session.userId)) return;

    try {
      await session.feed?.close();
    } catch {
      /* ignore */
    }
    session.feed = null;

    const connection = await this.repository.findActive(session.userId, session.broker);
    if (!connection) {
      await this.closeSession(session.userId);
      return;
    }
    if (connection.expiresAt && connection.expiresAt <= this.now()) {
      await this.handleExpiry(session, 'TOKEN_EXPIRED');
      return;
    }

    const provider = this.providers.get(session.broker);
    if (!provider) {
      await this.closeSession(session.userId);
      return;
    }

    const accessToken = this.vault.decrypt({
      ciphertextB64: connection.encryptedAccessToken,
      ivB64: connection.iv,
      authTagB64: connection.authTag,
      keyVersion: connection.keyVersion,
    });

    const resubscribe = Array.from(session.subscriptions);
    const feed = await provider.openFeed(
      {
        userId: session.userId,
        broker: session.broker,
        accessToken,
        brokerUserId: connection.brokerUserId ?? undefined,
        expiresAt: connection.expiresAt,
      },
      resubscribe
    );

    session.feed = feed;

    feed.onTick((quote) => {
      const current = this.sessions.get(session.userId);
      if (current !== session) return;
      session.quotes.set(quote.globalId, quote);
      session.lastTickAt = this.now();
      session.state = 'LIVE';
      session.reconnectAttempts = 0;
      this.armIdleTimer(session);
      this.onSessionTick?.(session.userId, quote);
    });
    feed.onExpired((reason) => {
      this.handleExpiry(session, reason).catch(() => {
        /* ignore */
      });
    });
    feed.onError((err) => {
      const safe = redactBrokerError(err);
      if (safe.status === 401 || safe.status === 403 || safe.brokerCode === 'UNAUTHORIZED') {
        this.handleExpiry(session, 'ON_ERROR_UNAUTHORIZED').catch(() => {
          /* ignore */
        });
        return;
      }
      this.scheduleReconnect(session);
    });

    session.state = feed.isOpen() ? 'LIVE' : 'RECONNECTING';
    if (resubscribe.length > 0 && feed.isOpen()) {
      await feed.subscribe(resubscribe).catch(() => {
        /* the socket will resubscribe on open */
      });
    }
  }

  /** Attaches the per-user websocket notifier used to emit `broker_expired`. */
  setExpiryNotifier(userId: string, notifier: (reason: string) => void): void {
    const session = this.sessions.get(userId);
    if (session) session.onExpired = notifier;
  }

  private armIdleTimer(session: UserFeedSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      // Only close when genuinely idle: no tick within the timeout window.
      const idleFor = this.now() - session.lastTickAt;
      if (session.lastTickAt > 0 && idleFor < this.idleTimeoutMs) {
        this.armIdleTimer(session);
        return;
      }
      this.closeSession(session.userId).catch(() => {
        /* ignore */
      });
    }, this.idleTimeoutMs);
    // Do not hold the process open for an idle-timer.
    session.idleTimer.unref?.();
  }

  private boundSubscriptions(globalIds: string[], session?: UserFeedSession): string[] {
    const requested = Array.from(new Set(globalIds.filter((id) => typeof id === 'string' && id.length > 0)));
    const already = session ? session.subscriptions.size : 0;
    const room = Math.max(0, this.maxSubscriptionsPerUser - already);
    return requested.slice(0, room);
  }
}
