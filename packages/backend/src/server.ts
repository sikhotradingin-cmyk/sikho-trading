import {
  createRedisService,
  createMongoService,
  createMysqlService,
  MultiDatabaseHealthService,
} from '@trading/shared-db';
import { Readable } from 'node:stream';
import { historyBounds, readTradeHistory } from './history.js';
import { previewRetentionCleanup, executeRetentionCleanup, startRetentionCron } from './engine/retention-service.js';
import {
  getVersionPolicy,
  updateVersionPolicy,
  registerDeviceInstallation,
  checkClientVersionSupported,
  dispatchReleaseAnnouncement,
} from './engine/version-policy-service.js';
import { resolveAccessPolicy } from './monetization/access-policy.js';
import Fastify, { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import websocket from '@fastify/websocket';
import {
  DisciplineGuard,
  Money,
  OrderValidator,
  PlaceOrderRequest,
  Timeframe,
  QuoteSnapshot,
  COMMODITY_CONTRACT_SPECS,
  getExchangeSessionStatus,
  InstrumentMetadata,
  isFreeTierAllowedInstrument,
  UserTier,
  validateResetCapitalAmount,
} from '@trading/shared';
import {
  config,
  isPartnerLoginAllowedForUser,
  isPlaceholderCredential,
  type ReferralLinkItem,
  validateSmartApiEnv,
  validateUpstoxEnv,
} from './config.js';
import { DeterministicProvider } from './providers/deterministic-provider.js';
import { IMarketDataProvider } from './providers/types.js';
import { SmartAPIAdapter, isIndianMarketOpen } from './providers/smartapi-adapter.js';
import { UpstoxAdapter } from './providers/upstox-adapter.js';
import { SimulationEngine } from './engine/simulation-engine.js';
import { VirtualAccountEngine } from './engine/virtual-account-engine.js';
import { initializeDatabase, IDatabase } from './db/database.js';
import { PostgresRepository } from './db/postgres-repository.js';
import { BillingService } from './monetization/billing-service.js';
import { AdsCoordinator } from './monetization/ads-coordinator.js';
import { createBrokerRuntime, type BrokerRuntime } from './broker/index.js';
import { maskClientId, registerBrokerRoutes, resolveBrokerRedirectUri } from './broker/routes.js';
import { FormingCandleTracker } from './market/forming-candles.js';
import { WebSocket } from 'ws';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { OAuth2Client } from 'google-auth-library';

// Ensure BigInt can be serialized to JSON safely
if (!(BigInt.prototype as any).toJSON) {
  (BigInt.prototype as any).toJSON = function () {
    return this.toString();
  };
}

/** Application version advertised by /health (kept in sync with the Android versionName). */
export const SERVICE_VERSION = 'v1.0.1';
const SERVICE_STARTED_AT = new Date().toISOString();

/** Browser/WebSocket clients must be told the server clock so countdowns can be corrected. */
export const WS_HEARTBEAT_INTERVAL_MS = 25000;

/**
 * Pure validation of an already cryptographically verified Google ID token payload.
 * Exported so the identity rules are unit-testable without network access to Google.
 */
export function validateGoogleIdTokenPayload(
  payload: any,
  configuredClientId: string
): { ok: true } | { ok: false; code: string; error: string } {
  if (!payload || !payload.email) {
    return { ok: false, code: 'ERR_INVALID_GOOGLE_TOKEN', error: 'Google ID token payload could not be verified.' };
  }
  if (payload.aud !== configuredClientId) {
    return { ok: false, code: 'ERR_GOOGLE_AUDIENCE_MISMATCH', error: 'Google ID token audience mismatch.' };
  }
  if (payload.email_verified === false) {
    return {
      ok: false,
      code: 'ERR_GOOGLE_EMAIL_UNVERIFIED',
      error: 'Google account email address is not verified by Google.',
    };
  }
  if (!payload.sub || typeof payload.sub !== 'string') {
    return {
      ok: false,
      code: 'ERR_GOOGLE_SUBJECT_MISSING',
      error: 'Google ID token is missing the immutable subject identifier.',
    };
  }
  return { ok: true };
}

export const DEFAULT_ALLOWED_ORIGINS = [
  'https://appassets.androidplatform.net',
  'https://sikhotrading.in',
  'https://www.sikhotrading.in',
  'https://app.sikhotrading.in',
  'capacitor://localhost',
  'http://localhost',
  'http://localhost:3000',
  'http://localhost:5173',
  'http://localhost:4000',
];

export function isAllowedRequestOrigin(
  origin: string | undefined,
  nodeEnv: string = process.env.NODE_ENV || 'development',
  corsOriginEnv: string | undefined = process.env.CORS_ORIGIN
): boolean {
  if (!origin) return true;
  if (corsOriginEnv && corsOriginEnv.trim().length > 0) {
    const allowed = corsOriginEnv
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== '*');
    return allowed.includes(origin);
  }
  if (nodeEnv !== 'production') return true;
  if (DEFAULT_ALLOWED_ORIGINS.includes(origin)) return true;
  if (origin.startsWith('https://') && origin.endsWith('.sikhotrading.in')) return true;
  return false;
}

export interface BuildServerOptions {
  /**
   * Injected broker HTTP transport. Tests pass a mock so no real broker network call is made.
   * Production leaves this undefined and the providers use the global `fetch`.
   */
  brokerFetchImpl?: typeof fetch;
  /** Injected broker WebSocket constructor, same purpose. */
  brokerWebSocketImpl?: any;
  /** Optional injected broker runtime for tests exercising flag-ON routes without mutating env. */
  brokerRuntime?: BrokerRuntime | null;
  /** Optional overrides for app-config flags in tests. */
  rewardedAdsEnabled?: boolean;
  referralLinks?: ReferralLinkItem[];
  chartEngine?: 'TV';
  /** Optional NODE_ENV override for testing production CORS/WS origin enforcement. */
  corsNodeEnv?: string;
}

export async function buildServer(
  customDb?: IDatabase,
  customProviderMode?: 'UPSTOX' | 'SMARTAPI' | 'DEMO',
  buildOptions?: BuildServerOptions
): Promise<{
  app: FastifyInstance;
  provider: IMarketDataProvider;
  accountEngine: VirtualAccountEngine;
  simEngine: SimulationEngine;
  repo: PostgresRepository;
  db: IDatabase;
  billingService: BillingService;
  /** Null when BROKER_CONNECT_ENABLED is not "true". */
  brokerRuntime: BrokerRuntime | null;
}> {
  const app = Fastify({ logger: false, trustProxy: true });

  const effectiveCorsNodeEnv = buildOptions?.corsNodeEnv ?? process.env.NODE_ENV ?? 'development';

  const corsOrigin = (origin: string | undefined, cb: (err: Error | null, allow: boolean) => void) => {
    cb(null, isAllowedRequestOrigin(origin, effectiveCorsNodeEnv, process.env.CORS_ORIGIN));
  };

  await app.register(cors, { origin: corsOrigin, exposedHeaders: ['Retry-After'] });
  await app.register(jwt, { secret: config.jwtSecret });
  await app.register(websocket);

  // Security Headers: enforce secure framing, transport security, and MIME-type integrity
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    return payload;
  });

  // Professional Safe Error Handler: Masks internal traces, database names, and raw SQL while returning actionable JSON
  app.setErrorHandler((error: any, req, reply) => {
    const statusCode =
      typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
        ? error.statusCode
        : 500;
    const requestId = (req.headers['x-auth-request-id'] as string) || req.id || randomUUID();

    if (statusCode === 429) {
      const retryAfter = error.retryAfter || 60;
      reply.header('Retry-After', retryAfter);
      return reply.status(429).send({
        code: error.code || 'ERR_RATE_LIMIT_EXCEEDED',
        error: error.message || 'Too many requests. Please wait a moment.',
        retryAfter,
        requestId,
      });
    }

    if (statusCode >= 400 && statusCode < 500) {
      return reply.status(statusCode).send({
        code: error.code || 'ERR_BAD_REQUEST',
        error: error.message || 'Invalid request.',
        requestId,
      });
    }

    console.error(`[UnhandledError] [${requestId}] ${req.method} ${req.url}:`, error?.stack || error?.message || error);
    return reply.status(500).send({
      code: 'ERR_INTERNAL_SERVER_ERROR',
      error: 'An unexpected error occurred. Please try again shortly.',
      requestId,
    });
  });

  // Security: Restrict development access strictly to loopback and RFC 1918 private LAN addresses ONLY in local dev if explicitly requested
  if (process.env.ENFORCE_LOCAL_DEV_IP === 'true') {
    app.addHook('onRequest', async (req, reply) => {
      const rawIp = req.ip || req.socket.remoteAddress || '';
      const cleanIp = rawIp.replace(/^::ffff:/, ''); // normalize IPv4-mapped IPv6
      const isPrivate =
        cleanIp === '127.0.0.1' ||
        cleanIp === '::1' ||
        cleanIp.startsWith('10.') ||
        cleanIp.startsWith('192.168.') ||
        /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(cleanIp);

      if (!isPrivate) {
        return reply.status(403).send({
          error: 'ERR_NON_LOCAL_DEV_ACCESS',
          message: 'Development server is restricted to loopback and local private networks only.',
        });
      }
    });
  }

  // Database & Repositories (automatically connects pool and executes pending migrations if DATABASE_URL is configured)
  // Use the validated config value: in test execution this resolves to TEST_DATABASE_URL (or the emulated
  // database), never the production DATABASE_URL that may be present in a shell or .env file.
  const db = customDb || (await initializeDatabase(config.databaseUrl));
  const repo = new PostgresRepository(db);

  // Polyglot Specialized Database Services (Redis, MongoDB, MySQL, MultiDb Health)
  const redisService = createRedisService(process.env.REDIS_URL);
  const mongoService = createMongoService(process.env.MONGODB_URI);
  const mysqlService = createMysqlService(process.env.MYSQL_URL);
  const multiDbHealth = new MultiDatabaseHealthService(redisService, db, mongoService, mysqlService);
  const accountEngine = new VirtualAccountEngine();
  const simEngine = new SimulationEngine(repo);
  const billingService = new BillingService(db);
  await simEngine.restorePendingOrders();
  const adsCoordinator = new AdsCoordinator();

  // ---------------------------------------------------------------------------------------------
  // Per-user broker connections (LIVE market data).
  //
  // `createBrokerRuntime` returns null when BROKER_CONNECT_ENABLED is not "true", and in that case
  // `registerBrokerRoutes` is never called, so none of the /api/v1/broker/* or /api/v1/data-mode
  // routes exist. A missing BROKER_TOKEN_ENC_KEY while the flag IS on throws here, which is a
  // deliberate fail-fast: user tokens must never be written to the DB unencrypted.
  // ---------------------------------------------------------------------------------------------
  const brokerRuntime =
    buildOptions?.brokerRuntime !== undefined
      ? buildOptions.brokerRuntime
      : createBrokerRuntime({
          db,
          fetchImpl: buildOptions?.brokerFetchImpl,
          webSocketImpl: buildOptions?.brokerWebSocketImpl,
        });
  const effectiveRewardedAdsEnabled = buildOptions?.rewardedAdsEnabled ?? config.rewardedAdsEnabled;
  const effectiveReferralLinks = buildOptions?.referralLinks ?? config.referralLinks;
  const effectiveChartEngine = buildOptions?.chartEngine ?? config.chartEngine;
  const accountToUserId = new Map<string, string>();
  repo.dataSourceResolver = (accountId: string) => {
    if (!brokerRuntime) return 'PRACTICE';
    const uid = accountToUserId.get(accountId);
    return uid && brokerRuntime.feedManager.hasLiveSession(uid) ? 'LIVE_BROKER' : 'PRACTICE';
  };
  if (brokerRuntime) {
    console.log(
      `[broker] Broker connections enabled. Ready: ${brokerRuntime.enabledBrokers.join(', ') || 'none (configure credentials)'}. ` +
        `Max live sessions: ${brokerRuntime.feedManager.maxSessionCount}.`
    );
  } else {
    console.log('[broker] Broker connections disabled (BROKER_CONNECT_ENABLED is not "true").');
  }

  const isNodeTestContext = Boolean(process.env.NODE_TEST_CONTEXT) && !customProviderMode;

  // ---------------------------------------------------------------------------------------------
  // Shared-token live feed gate.
  //
  // UpstoxAdapter and SmartAPIAdapter authenticate with ONE operator-owned broker credential for
  // every app user. Serving a shared third-party token to the public application is both a broker
  // agreement violation and a single point of failure, so a live feed is only ever activated when
  // the deployment explicitly sets ALLOW_SHARED_LIVE_FEED=true. Everything else resolves to the
  // deterministic DEMO provider.
  //
  // An explicit `customProviderMode` argument (tests / in-process harnesses) still wins, because
  // those callers construct isolated adapters and never point at a production credential.
  // ---------------------------------------------------------------------------------------------
  const configuredMode: 'UPSTOX' | 'SMARTAPI' | 'DEMO' = isNodeTestContext
    ? 'DEMO'
    : config.providerMode;
  const sharedLiveFeedAllowed = isNodeTestContext || config.allowSharedLiveFeed;

  let sharedLiveFeedBlockedReason: string | null = null;
  if (!isNodeTestContext && configuredMode !== 'DEMO' && !sharedLiveFeedAllowed) {
    sharedLiveFeedBlockedReason =
      `MARKET_DATA_PROVIDER=${configuredMode} was requested but ALLOW_SHARED_LIVE_FEED is not "true". ` +
      'Shared broker tokens must never back a public deployment. Falling back to DEMO (simulated prices).';
    console.warn(`[market-data] ${sharedLiveFeedBlockedReason}`);
  }

  const effectiveMode: 'UPSTOX' | 'SMARTAPI' | 'DEMO' =
    customProviderMode || (sharedLiveFeedAllowed ? configuredMode : 'DEMO');

  if (config.nodeEnv === 'production' && effectiveMode === 'DEMO') {
    console.warn(
      '[market-data] Serving SIMULATED prices (DEMO provider). ' +
        'Set ALLOW_SHARED_LIVE_FEED=true together with MARKET_DATA_PROVIDER only if you hold the ' +
        'broker licence for shared-account data redistribution.'
    );
  }

  // Initialize Providers. Only the selected live adapter is initialised, so an unused adapter can
  // never open a session or leak diagnostics into the startup log.
  const demoProvider = new DeterministicProvider();
  await demoProvider.init();

  const smartApiAdapter = new SmartAPIAdapter(isNodeTestContext ? {} : config.smartApi);
  if (effectiveMode === 'SMARTAPI') {
    await smartApiAdapter.init();
  }

  const upstoxAdapter = new UpstoxAdapter(isNodeTestContext ? {} : config.upstox);
  if (effectiveMode === 'UPSTOX') {
    await upstoxAdapter.init();
  }

  // Resolve Active Provider without silent cross-provider fallback
  let activeProvider: IMarketDataProvider = demoProvider;
  if (effectiveMode === 'UPSTOX') {
    activeProvider = upstoxAdapter;
  } else if (effectiveMode === 'SMARTAPI') {
    activeProvider = smartApiAdapter;
  } else {
    activeProvider = demoProvider;
  }

  if (sharedLiveFeedBlockedReason) {
    console.warn(`[market-data] Active provider: ${activeProvider.providerId} (DEMO fallback)`);
  }

  // Sync default instruments to PostgreSQL
  const instruments = await activeProvider.getInstruments();
  await repo.syncInstruments(instruments);

  app.addHook('onClose', async () => {
    // Drop every per-user broker socket and its in-memory tick cache before the DB pool closes.
    if (brokerRuntime) {
      await brokerRuntime.feedManager.closeAll().catch(() => {
        /* shutdown must not throw */
      });
    }
    await demoProvider.dispose();
    await smartApiAdapter.dispose();
    await upstoxAdapter.dispose();
    await redisService.close();
    await mongoService.close();
    await mysqlService.close();
    await db.close();
  });

  // Active WebSocket clients
  const clientTokens = new WeakMap<WebSocket, string>();
  const wsClients = new Set<{
    ws: WebSocket;
    userId?: string;
    accountId?: string;
    tier: UserTier;
    subscriptions: Set<string>;
  }>();
  repo.onMutation = accountId => {
    for(const client of wsClients) if(client.accountId===accountId && client.ws.readyState===WebSocket.OPEN)
      client.ws.send(JSON.stringify({type:'TRADING_CHANGED',accountId,eventId:randomUUID(),serverTimestamp:Date.now()}));
  };
  const engineSubscribedIds = new Set<string>();
  const engineSubscriptionReleases = new Map<string, () => void>();
  const defaultSubscriptionIds = new Set(instruments.map(i => i.globalId));
  const activeOrderSubscriptions = new Map<string, number>();

  const notifyActiveUserWebSocketsTierChanged = async (userId: string) => {
    const entitlement = await billingService.resolveEntitlement(userId);
    let openPositionSymbols = new Set<string>();
    try {
      const account = await repo.provisionInitialAccount(userId);
      if (account) {
        const userPositions = await repo.getPositions(account.id);
        for (const pos of userPositions) {
          if (pos.quantity !== 0) {
            openPositionSymbols.add(pos.globalInstrumentId);
          }
        }
      }
    } catch { }

    for (const client of wsClients) {
      if (client.userId === userId) {
        client.tier = entitlement.tier;
        if (!resolveAccessPolicy(entitlement.tier).fullFeatureAccess) {
          for (const sym of Array.from(client.subscriptions)) {
            if (openPositionSymbols.has(sym)) continue;
            const inst =
              instruments.find((i) => i.globalId === sym || i.symbol === sym) ||
              parseFallbackInstrument(sym);
            if (!isFreeTierAllowedInstrument(inst)) {
              client.subscriptions.delete(sym);
            }
          }
        }
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.send(
            JSON.stringify({
              type: 'ENTITLEMENT_UPDATED',
              tier: entitlement.tier,
              entitlement,
              access: resolveAccessPolicy(entitlement.tier),
            })
          );
        }
      }
    }
  };

  // Centralised (server-side) forming-candle aggregation. Session-open aligned, true-epoch bars so
  // that snapshots reconcile with provider history instead of creating phantom future candles.
  const formingTracker = new FormingCandleTracker();
  let wsTicksEmitted = 0;
  let lastWsEmitTime = 0;

  const ensureEngineSubscription = (globalId: string) => {
    if (engineSubscribedIds.has(globalId)) return;
    const release = activeProvider.subscribe(globalId, (quote: QuoteSnapshot) => {
      const isSnapshot=Boolean((quote as any).isSnapshot);
      if(!isSnapshot){
        simEngine.onMarketTick(quote).catch(() => { });
        formingTracker.applyTick(quote);
        // Multi-node sync: write to Redis Quote Hash and Pub/Sub for ws-gateway cluster
        redisService.setQuote(globalId, quote).catch(() => {});
        redisService.publishTick(globalId, quote).catch(() => {});
      }
      const msg = JSON.stringify({ type: 'QUOTE_TICK', data: quote, isSnapshot });
      for (const client of wsClients) {
        if (client.userId && brokerRuntime?.feedManager.hasLiveSession(client.userId)) {
          continue;
        }
        if (client.subscriptions.has(globalId) || client.subscriptions.has(quote.globalId)) {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(msg);
            wsTicksEmitted += 1;
            lastWsEmitTime = Date.now();
          }
        }
      }
    });
    engineSubscribedIds.add(globalId);
    engineSubscriptionReleases.set(globalId, release);
  };

  if (brokerRuntime) {
    brokerRuntime.feedManager.setManagerListeners({
      onSessionTick: (userId, quote) => {
        const msg = JSON.stringify({
          type: 'QUOTE_TICK',
          data: quote,
          isSnapshot: false,
          dataSource: 'LIVE_BROKER',
        });
        for (const client of wsClients) {
          if (client.userId !== userId) continue;
          if (client.subscriptions.has(quote.globalId) && client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(msg);
            wsTicksEmitted += 1;
            lastWsEmitTime = Date.now();
          }
        }
      },
      onSessionExpired: (userId, broker, reason) => {
        const msg = JSON.stringify({
          type: 'broker_expired',
          broker: broker.toLowerCase(),
          reason,
          mode: 'PRACTICE',
          serverTimestamp: Date.now(),
        });
        for (const client of wsClients) {
          if (client.userId !== userId) continue;
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(msg);
          }
        }
      },
    });
  }

  const releaseUnusedEngineSubscriptions = async () => {
    // Keep engine feeds for real open exposure and pending orders even if every UI closes.
    const exposure = new Set(await repo.getAllOpenPositionInstrumentIds());
    for (const [gid, release] of engineSubscriptionReleases) {
      if (defaultSubscriptionIds.has(gid) || exposure.has(gid) || activeOrderSubscriptions.has(gid)) continue;
      if (Array.from(wsClients).some(client => client.subscriptions.has(gid))) continue;
      release();
      engineSubscriptionReleases.delete(gid);
      engineSubscribedIds.delete(gid);
    }
  };

  for (const inst of instruments) {
    ensureEngineSubscription(inst.globalId);
  }

  const openInstIds = await repo.getAllOpenPositionInstrumentIds();
  for (const gid of openInstIds) {
    ensureEngineSubscription(gid);
  }

  const formatAccountResponse = (account: any) => ({
    ...account,
    startingBalanceINR: Money.toRupees(account.startingBalancePaise),
    cashBalanceINR: Money.toRupees(account.cashBalancePaise),
    lockedMarginINR: Money.toRupees(account.lockedMarginPaise),
    availableBalanceINR: Money.toRupees(account.availableBalancePaise),
  });

  // Serve bundled Android WebView assets on root for local inspection & visual verification
  const wwwRootCandidates = [
    path.resolve(process.cwd(), 'packages/mobile/android/app/src/main/assets/www'),
    path.resolve(__dirname, '../../mobile/android/app/src/main/assets/www'),
    path.resolve(__dirname, '../../../mobile/android/app/src/main/assets/www'),
  ];
  const wwwDir = wwwRootCandidates.find((p) => fs.existsSync(p));
  if (wwwDir) {
    const serveAsset = (fileName: string, contentType: string) => async (_req: any, reply: any) => {
      const fullPath = path.join(wwwDir, fileName);
      if (!fs.existsSync(fullPath)) return reply.status(404).send('Not found');
      reply.header('Content-Type', contentType);
      return fs.readFileSync(fullPath);
    };
    app.get('/', serveAsset('index.html', 'text/html; charset=utf-8'));
    app.get('/index.html', serveAsset('index.html', 'text/html; charset=utf-8'));
    app.get('/styles.css', serveAsset('styles.css', 'text/css; charset=utf-8'));
    app.get('/app.js', serveAsset('app.js', 'application/javascript; charset=utf-8'));
    app.get('/instrument-identity.js', serveAsset('instrument-identity.js', 'application/javascript; charset=utf-8'));
    app.get('/free-access.js', serveAsset('free-access.js', 'application/javascript; charset=utf-8'));
    app.get('/app-icon.png', serveAsset('app-icon.png', 'image/png'));
    app.get('/lightweight-charts.standalone.production.js', serveAsset('lightweight-charts.standalone.production.js', 'application/javascript; charset=utf-8'));
    app.get('/lightweight-charts.js', serveAsset('lightweight-charts.standalone.production.js', 'application/javascript; charset=utf-8'));
  }

  // Lightweight Health Check (for device connectivity & auto-discovery probes)
  app.get('/health', async () => {
    const maintenanceActive = process.env.SIKHO_MAINTENANCE_MODE === 'true';
    const minSupportedCode = Number(process.env.SIKHO_MIN_VERSION_CODE || 0) || null;
    const latestCode = Number(process.env.SIKHO_LATEST_VERSION_CODE || 0) || null;
    return {
      status: maintenanceActive ? 'maintenance' : 'ok',
      serverTimestamp: Date.now(),
      mode: activeProvider.providerId,
      // Deployment identity so the delivered revision can be verified independently of a
      // hosting dashboard (Render exposes RENDER_GIT_COMMIT to the running service).
      revision: (process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || 'unknown').trim(),
      version: SERVICE_VERSION,
      startedAt: SERVICE_STARTED_AT,
      maintenance: {
        active: maintenanceActive,
        message: maintenanceActive
          ? (process.env.SIKHO_MAINTENANCE_MSG || 'Scheduled maintenance is in progress. Your virtual balance and history remain safe.')
          : null,
        expectedReturnIso: maintenanceActive ? (process.env.SIKHO_MAINTENANCE_UNTIL || null) : null,
      },
      clientVersion: (minSupportedCode || latestCode)
        ? {
            minSupportedCode,
            latestCode,
            releaseNotes: process.env.SIKHO_UPDATE_NOTES || null,
            updateUrl: process.env.SIKHO_UPDATE_URL || 'https://sikhotrading.in/',
          }
        : null,
      brokerSessions: brokerRuntime ? brokerRuntime.feedManager.getMetrics() : null,
    };
  });

  // Server-driven app feature flags, broker availability, referral links, and active data mode
  const extractOptionalUser = (req: any): { userId: string; email?: string } | null => {
    const rawAuth = String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!rawAuth) return null;
    try {
      const decoded: any = (app as any).jwt.verify(rawAuth);
      if (!decoded?.userId) return null;
      return {
        userId: String(decoded.userId),
        email: decoded?.email ? String(decoded.email) : undefined,
      };
    } catch {
      return null;
    }
  };
  const extractOptionalUserId = (req: any): string | null => extractOptionalUser(req)?.userId ?? null;

  app.get('/api/v1/app-config', async (req: any, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const authUser = extractOptionalUser(req);
    const userId = authUser?.userId ?? null;
    const brokerConnectEnabled = Boolean(brokerRuntime);
    const brokerByoKeyEnabled = Boolean(brokerRuntime && config.broker.byoKeyEnabled);
    let userEmail = authUser?.email ?? null;
    if (
      brokerRuntime &&
      userId &&
      !userEmail &&
      config.broker.partnerAllowlistEmails.length > 0 &&
      !config.broker.partnerLoginEnabled
    ) {
      userEmail = await brokerRuntime.repository.findUserEmail(userId).catch(() => null);
    }
    const brokerPartnerLoginEnabled = Boolean(
      brokerRuntime && isPartnerLoginAllowedForUser(config.broker, userEmail)
    );
    let dataMode: 'PRACTICE' | 'LIVE_BROKER' = 'PRACTICE';
    let connectedBroker: string | null = null;

    const userConnectionsByBroker = new Map<string, string>();
    const userByoAppsByBroker = new Map<string, { clientIdMasked: string }>();
    if (brokerRuntime && userId) {
      try {
        const connections = await brokerRuntime.repository.listForUser(userId);
        for (const c of connections) {
          if (!userConnectionsByBroker.has(c.broker)) {
            userConnectionsByBroker.set(c.broker, c.status);
          }
        }
        const userApps = await brokerRuntime.repository.listActiveUserApps(userId);
        for (const appRow of userApps) {
          let masked = '****';
          try {
            const cid = brokerRuntime.vault.decrypt({
              ciphertextB64: appRow.encryptedClientId,
              ivB64: appRow.clientIdIv,
              authTagB64: appRow.clientIdTag,
              keyVersion: appRow.keyVersion,
            });
            masked = maskClientId(cid);
          } catch {
            masked = '****';
          }
          userByoAppsByBroker.set(appRow.broker, { clientIdMasked: masked });
        }
        const session = brokerRuntime.feedManager.getStatus(userId);
        if (brokerRuntime.feedManager.hasLiveSession(userId) && session.broker) {
          dataMode = 'LIVE_BROKER';
          connectedBroker = session.broker.toLowerCase();
        } else {
          const activeConn = connections.find((c) => c.status === 'ACTIVE');
          if (activeConn) {
            connectedBroker = activeConn.broker.toLowerCase();
          }
        }
      } catch {
        // Degrade safely to PRACTICE if broker status lookup fails
      }
    }

    const brokers = brokerConnectEnabled && brokerRuntime
      ? [
          {
            id: 'upstox',
            name: 'Upstox',
            enabled: brokerRuntime.enabledBrokers.includes('UPSTOX'),
            byoEnabled: (brokerRuntime.byoEnabledBrokers ?? brokerRuntime.enabledBrokers).includes('UPSTOX'),
            partnerEnabled: brokerPartnerLoginEnabled && (brokerRuntime.partnerEnabledBrokers ?? brokerRuntime.enabledBrokers).includes('UPSTOX'),
            hasByoApp: userByoAppsByBroker.has('UPSTOX'),
            clientIdMasked: userByoAppsByBroker.get('UPSTOX')?.clientIdMasked ?? null,
            redirectUri: resolveBrokerRedirectUri('UPSTOX'),
            status: !brokerRuntime.enabledBrokers.includes('UPSTOX')
              ? 'DISABLED'
              : userConnectionsByBroker.get('UPSTOX') === 'ACTIVE'
                ? 'CONNECTED'
                : userConnectionsByBroker.get('UPSTOX') === 'EXPIRED'
                  ? 'EXPIRED'
                  : 'AVAILABLE',
          },
          {
            id: 'fyers',
            name: 'Fyers',
            enabled: brokerRuntime.enabledBrokers.includes('FYERS'),
            byoEnabled: (brokerRuntime.byoEnabledBrokers ?? brokerRuntime.enabledBrokers).includes('FYERS'),
            partnerEnabled: brokerPartnerLoginEnabled && (brokerRuntime.partnerEnabledBrokers ?? brokerRuntime.enabledBrokers).includes('FYERS'),
            hasByoApp: userByoAppsByBroker.has('FYERS'),
            clientIdMasked: userByoAppsByBroker.get('FYERS')?.clientIdMasked ?? null,
            redirectUri: resolveBrokerRedirectUri('FYERS'),
            status: !brokerRuntime.enabledBrokers.includes('FYERS')
              ? 'COMING_SOON'
              : userConnectionsByBroker.get('FYERS') === 'ACTIVE'
                ? 'CONNECTED'
                : userConnectionsByBroker.get('FYERS') === 'EXPIRED'
                  ? 'EXPIRED'
                  : 'AVAILABLE',
          },
          {
            id: 'angelone',
            name: 'Angel One SmartAPI',
            enabled: brokerRuntime.enabledBrokers.includes('ANGELONE'),
            byoEnabled: (brokerRuntime.byoEnabledBrokers ?? brokerRuntime.enabledBrokers).includes('ANGELONE'),
            partnerEnabled: Boolean(
              brokerPartnerLoginEnabled &&
                brokerRuntime.enabledBrokers.includes('ANGELONE') &&
                config.broker.angelone?.appId &&
                !isPlaceholderCredential(config.broker.angelone.appId)
            ),
            hasByoApp: false,
            clientIdMasked: null,
            redirectUri: resolveBrokerRedirectUri('ANGELONE'),
            status: !brokerRuntime.enabledBrokers.includes('ANGELONE')
              ? 'COMING_SOON'
              : userConnectionsByBroker.get('ANGELONE') === 'ACTIVE'
                ? 'CONNECTED'
                : userConnectionsByBroker.get('ANGELONE') === 'EXPIRED'
                  ? 'EXPIRED'
                  : 'AVAILABLE',
          },
        ]
      : [];

    const referral = effectiveReferralLinks.map((item) => ({
      broker: item.broker.toLowerCase(),
      label: item.label,
      url: item.url,
    }));

    return {
      brokerConnectEnabled,
      brokerByoKeyEnabled,
      brokerPartnerLoginEnabled,
      brokers,
      referral,
      rewardedAdsEnabled: effectiveRewardedAdsEnabled,
      chartEngine: effectiveChartEngine,
      dataMode,
      connectedBroker,
    };
  });

  // Minimal referral click telemetry: (user_id, broker, ts), rate-limited, deleted on account deletion
  const VALID_REFERRAL_BROKERS = new Set(['upstox', 'fyers', 'angelone']);
  app.post('/api/v1/referral/click', async (req: any, reply) => {
    const userId = extractOptionalUserId(req);
    const rateKey = `referral:click:${userId || req.ip}`;
    const rl = checkRateLimit(rateKey, 20, 60000, 60000);
    if (!rl.allowed) {
      reply.header('Retry-After', rl.retryAfterSec);
      return reply.status(429).send({
        error: rl.error,
        code: 'ERR_RATE_LIMIT_EXCEEDED',
        retryAfter: rl.retryAfterSec,
      });
    }

    const body = (req.body || {}) as { broker?: string };
    const broker = String(body.broker || '').trim().toLowerCase();
    if (!VALID_REFERRAL_BROKERS.has(broker)) {
      return reply.status(400).send({
        error: 'Unknown broker. Supported: upstox, fyers, angelone.',
        code: 'ERR_INVALID_BROKER',
      });
    }

    const now = Date.now();
    await db.query(
      'INSERT INTO referral_clicks (id, user_id, broker, created_at) VALUES ($1, $2, $3, $4)',
      [randomUUID(), userId || 'anonymous', broker, now]
    );
    return { recorded: true, broker, ts: now };
  });

  // Polyglot Multi-Database Readiness Check (Redis, Postgres, Mongo, MySQL)
  app.get('/health/ready', async (_req, reply) => {
    const report = await multiDbHealth.checkHealth();
    const httpStatus = report.status === 'DOWN' ? 503 : 200;
    return reply.status(httpStatus).send(report);
  });

  // Admin User Directory (MySQL read-optimized lookup with PostgreSQL fallback)
  app.get('/api/v1/admin/users', async (req: any) => {
    const query = req.query as { q?: string; page?: string; limit?: string };
    const page = Math.max(1, parseInt(query.page || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(query.limit || '20', 10)));
    return mysqlService.searchUsers(query.q, page, limit);
  });

  // sikhotrading.in Web Content: Courses & Articles
  app.get('/api/v1/web/courses', async () => {
    return { courses: await mysqlService.listCourses() };
  });

  app.get('/api/v1/web/courses/:id', async (req: any, reply) => {
    const course = await mysqlService.getCourse(req.params.id);
    if (!course) return reply.status(404).send({ error: 'Course not found' });
    return { course };
  });

  app.get('/api/v1/web/articles', async (req: any) => {
    const category = (req.query as any)?.category;
    return { articles: await mysqlService.listArticles(category) };
  });

  // 1. Health & Feed Status
  app.get('/api/v1/feed-health', async () => {
    const upstoxValidation = validateUpstoxEnv(config.upstox);
    const smartApiValidation = validateSmartApiEnv(config.smartApi);
    return {
      activeProvider: activeProvider.getFeedHealth(),
      upstoxStatus: {
        ...upstoxAdapter.getFeedHealth(),
        hasTokenConfigured: upstoxValidation.isFullyValid,
      },
      smartApiStatus: {
        ...smartApiAdapter.getFeedHealth(),
        hasCredentialsConfigured: smartApiValidation.isFullyValid,
      },
      googleOAuthConfigured: Boolean(config.googleClientId && config.googleClientId.trim().length > 0),
      googleClientId: config.googleClientId?.trim() || null,
      databaseEmulated: db.isEmulated(),
      exchangeSessions: {
        NSE: getExchangeSessionStatus('NSE'),
        BSE: getExchangeSessionStatus('BSE'),
        MCX: getExchangeSessionStatus('MCX'),
      },
      serverTimestamp: Date.now(),
      telemetry: {
        ...upstoxAdapter.getTelemetry(),
        wsTicksEmitted,
        lastWsEmitTime,
        wsClientsCount: wsClients.size,
        ...formingTracker.getTelemetry(),
      },
      marketSession: {
        isMarketOpen: isIndianMarketOpen(),
        exchange: 'NSE',
        tradingHoursIST: '09:15 - 15:30',
        note: isIndianMarketOpen()
          ? 'Market is currently OPEN'
          : 'Market is currently CLOSED (09:15 - 15:30 IST). Showing latest available session data.',
      },
    };
  });

  // 2A. Safe Dev Login (Preserved for automated test suites; disabled in production)
  app.post('/api/v1/auth/dev-login', async (req, reply) => {
    if (process.env.NODE_ENV === 'production' || !config.enableDevAuth) {
      return reply.status(403).send({ error: 'Development authentication is disabled in production.' });
    }
    const body = req.body as { userId?: string; name?: string; tier?: 'FREE' | 'PRO' } | undefined;
    const rawUserId = body?.userId || 'dev-trader-01';
    const userId =
      activeProvider.providerId !== 'DEMO' && !rawUserId.includes(':')
        ? `${rawUserId}:${activeProvider.providerId.toLowerCase()}`
        : rawUserId;
    const userName = body?.name || 'Practicing Retail Trader';
    const tier = body?.tier || 'FREE';

    const account = await repo.provisionInitialAccount(
      userId,
      `${userName}'s Virtual Account (${activeProvider.providerId})`,
      tier
    );
    accountEngine.provisionInitialAccount(userId, `${userName}'s Virtual Account (${activeProvider.providerId})`);

    const token = app.jwt.sign({ userId, accountId: account.id, name: userName, isDevAccount: true });

    // Sync to MySQL users_directory
    mysqlService.upsertUser({
      userId,
      email: `${rawUserId}@dev.tradingzone.local`,
      name: userName,
      platformSource: 'android',
      authProvider: 'dev',
      lastLoginAt: Date.now(),
    }).catch(() => {});

    return {
      token,
      user: {
        userId,
        name: userName,
        email: `${rawUserId}@dev.tradingzone.local`,
        isDevAccount: true,
        providerMode: activeProvider.providerId,
      },
      account: formatAccountResponse(account),
    };
  });

  // 2B. Real User Sign-Up (Email + Password + Name)
  app.post('/api/v1/auth/register', async (req, reply) => {
    const rateKey = `register:${req.ip}`;
    const rl = checkRateLimit(rateKey, 10, 60000, 300000);
    if (!rl.allowed) {
      reply.header('Retry-After', rl.retryAfterSec);
      return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
    }

    const body = (req.body as { email?: string; password?: string; name?: string }) || {};
    const email = (body.email || '').trim().toLowerCase();
    const password = body.password || '';
    const name = (body.name || email.split('@')[0] || 'Tradingzone Trader').trim();

    if (!email || !email.includes('@')) {
      return reply.status(400).send({ error: 'Please enter a valid email address.', code: 'ERR_INVALID_EMAIL' });
    }
    if (password.length < 6) {
      return reply
        .status(400)
        .send({ error: 'Password must be at least 6 characters long.', code: 'ERR_WEAK_PASSWORD' });
    }

    try {
      const user = await repo.registerUser({ email, name, password });
      const account = await repo.provisionInitialAccount(user.id, `${user.name}'s Practice Account`, 'FREE');
      const entitlement = await billingService.resolveEntitlement(user.id);
      account.tier = entitlement.tier;
      accountEngine.provisionInitialAccount(user.id, `${user.name}'s Practice Account`);

      const token = app.jwt.sign({
        userId: user.id,
        accountId: account.id,
        name: user.name,
        email: user.email,
        isDevAccount: false,
      });

      // Sync to MySQL users_directory
      mysqlService.upsertUser({
        userId: user.id,
        email: user.email,
        name: user.name,
        platformSource: (req.headers['x-client-platform'] as any) === 'web' ? 'web' : 'android',
        authProvider: 'email',
        lastLoginAt: Date.now(),
      }).catch(() => {});

      return {
        token,
        user: {
          userId: user.id,
          name: user.name,
          email: user.email,
          hasPassword: user.hasPassword,
          tier: entitlement.tier,
          hasPin: false,
          biometricEnabled: false,
          isDevAccount: false,
          providerMode: activeProvider.providerId,
        },
        account: formatAccountResponse(account),
        entitlement,
      access: resolveAccessPolicy(entitlement.tier),
      };
    } catch (err: any) {
      return reply.status(400).send({
        error: err.message || 'Registration failed.',
        code: err.message?.split(':')[0] || 'ERR_REGISTER_FAILED',
      });
    }
  });

  // 2C. Real User Sign-In (Email + Password, with rate limiting protection)
  app.post('/api/v1/auth/login', async (req, reply) => {
    const body = (req.body as { email?: string; password?: string; name?: string }) || {};
    const email = (body.email || '').trim().toLowerCase();
    const password = body.password;

    if (!email || !email.includes('@')) {
      return reply.status(400).send({ error: 'Please enter a valid email address.', code: 'ERR_INVALID_EMAIL' });
    }

    const rateKey = `login:${req.ip}:${email}`;
    const rl = checkRateLimit(rateKey, 10, 60000, 300000);
    if (!rl.allowed) {
      reply.header('Retry-After', rl.retryAfterSec);
      return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
    }

    try {
      let user = await repo.getUserByEmail(email);

      // Password is mandatory. There is deliberately NO passwordless/implicit-registration path:
      // an unauthenticated caller must never be able to claim an email address or obtain a token
      // for an existing account. New users must use /api/v1/auth/register or Google Sign-In.
      if (!password || password.length === 0) {
        return reply.status(401).send({
          error: 'Password is required to sign in. Use "Create new account" to register.',
          code: 'ERR_PASSWORD_REQUIRED',
        });
      }
      if (!user) {
        return reply.status(401).send({
          error: 'No account found for this email. Please create an account first.',
          code: 'ERR_USER_NOT_FOUND',
        });
      }
      user = await repo.authenticateUser(email, password);

      resetRateLimit(rateKey);

      const account = await repo.provisionInitialAccount(user.id, `${user.name}'s Practice Account`, 'FREE');
      const entitlement = await billingService.resolveEntitlement(user.id);
      account.tier = entitlement.tier;
      accountEngine.provisionInitialAccount(user.id, `${user.name}'s Practice Account`);

      const token = app.jwt.sign({
        userId: user.id,
        accountId: account.id,
        name: user.name,
        email: user.email,
        isDevAccount: false,
      });

      // Sync to MySQL users_directory
      mysqlService.upsertUser({
        userId: user.id,
        email: user.email,
        name: user.name,
        platformSource: (req.headers['x-client-platform'] as any) === 'web' ? 'web' : 'android',
        authProvider: 'email',
        lastLoginAt: Date.now(),
      }).catch(() => {});

      return {
        token,
        user: {
          userId: user.id,
          name: user.name,
          email: user.email,
          hasPassword: user.hasPassword,
          tier: entitlement.tier,
          hasPin: false,
          biometricEnabled: false,
          isDevAccount: false,
          providerMode: activeProvider.providerId,
        },
        account: formatAccountResponse(account),
        entitlement,
      access: resolveAccessPolicy(entitlement.tier),
      };
    } catch (err: any) {
      return reply.status(401).send({
        error: err.message || 'Authentication failed.',
        code: err.message?.split(':')[0] || 'ERR_AUTH_FAILED',
      });
    }
  });

  // In-memory rate limiting map for login, PIN verify, and recovery: key -> { count: number, resetAt: number, lockedUntil?: number }
  const rateLimitStore = new Map<string, { count: number; resetAt: number; lockedUntil?: number }>();

  function checkRateLimit(key: string, maxAttempts: number = 5, windowMs: number = 60000, lockoutMs: number = 300000): { allowed: boolean; retryAfterSec?: number; error?: string } {
    const now = Date.now();
    const entry = rateLimitStore.get(key);

    if (entry && entry.lockedUntil && entry.lockedUntil > now) {
      const retryAfterSec = Math.ceil((entry.lockedUntil - now) / 1000);
      return {
        allowed: false,
        retryAfterSec,
        error: `ERR_TOO_MANY_ATTEMPTS: Too many failed attempts. Try again in ${retryAfterSec} seconds.`,
      };
    }

    if (!entry || entry.resetAt <= now) {
      rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true };
    }

    entry.count++;
    if (entry.count > maxAttempts) {
      entry.lockedUntil = now + lockoutMs;
      const retryAfterSec = Math.ceil(lockoutMs / 1000);
      return {
        allowed: false,
        retryAfterSec,
        error: `ERR_RATE_LIMIT_EXCEEDED: Maximum attempts exceeded. Action locked for ${retryAfterSec} seconds.`,
      };
    }

    return { allowed: true };
  }

  function resetRateLimit(key: string): void {
    rateLimitStore.delete(key);
  }

  // 2D. Google Sign-In ID Token Verification (fails closed if audience/client ID unconfigured)
  app.post('/api/v1/auth/google', async (req, reply) => {
    const rawTraceId = req.headers['x-auth-request-id'];
    const traceId = typeof rawTraceId === 'string' && /^g_[A-Za-z0-9_]{1,60}$/.test(rawTraceId) ? rawTraceId : req.id;
    const startedAt = Date.now();
    let authStage = 'VERIFY_TOKEN';
    reply.header('X-Auth-Request-Id', traceId);
    reply.raw.once('finish', () => {
      console.info('[GoogleAuthTrace]', JSON.stringify({ authRequestId: traceId, stage: authStage, timestamp: Date.now(), elapsedMs: Date.now() - startedAt, statusCode: reply.statusCode }));
    });
    console.info('[GoogleAuthTrace]', JSON.stringify({ authRequestId: traceId, stage: 'BACKEND_RECEIVED', timestamp: startedAt }));
    const body = (req.body as { idToken?: string }) || {};
    const configuredClientId = config.googleClientId?.trim();

    if (!configuredClientId || isPlaceholderCredential(configuredClientId)) {
      return reply.status(503).send({
        error:
          'ERR_GOOGLE_OAUTH_NOT_CONFIGURED: Google Sign-In requires a valid GOOGLE_CLIENT_ID configured in packages/backend/.env and matching Google Cloud OAuth 2.0 Client credentials. Request rejected (fails closed).',
        code: 'ERR_GOOGLE_OAUTH_NOT_CONFIGURED',
      });
    }

    if (!body.idToken) {
      return reply.status(400).send({ error: 'Missing Google ID token.', code: 'ERR_MISSING_ID_TOKEN' });
    }

    const rateKey = `google:${req.ip}`;
    const rl = checkRateLimit(rateKey, 15, 60000, 300000);
    if (!rl.allowed) {
      reply.header('Retry-After', rl.retryAfterSec);
      return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
    }

    try {
      // Use official maintained Google OAuth2Client library for cryptographic signature, issuer, audience, and expiry verification
      const googleClient = new OAuth2Client(configuredClientId);
      const ticket = await googleClient.verifyIdToken({
        idToken: body.idToken,
        audience: configuredClientId,
      });

      const payload = ticket.getPayload();
      if (!payload) {
        return reply.status(401).send({
          error: 'Google ID token payload could not be verified.',
          code: 'ERR_INVALID_GOOGLE_TOKEN',
        });
      }
      const payloadCheck = validateGoogleIdTokenPayload(payload, configuredClientId);
      if (!payloadCheck.ok) {
        return reply.status(401).send({ error: payloadCheck.error, code: payloadCheck.code });
      }

      resetRateLimit(rateKey);

      const googleEmail = String(payload.email);
      authStage = 'PERSIST_SESSION_ACCOUNT';
      const googleName = payload.name || googleEmail.split('@')[0];
      const user = await repo.upsertGoogleUser({
        email: googleEmail,
        name: googleName,
        googleSub: String(payload.sub),
        avatarUrl: payload.picture,
      });

      const account = await repo.provisionInitialAccount(user.id, `${user.name}'s Practice Account`, 'FREE');
      const entitlement = await billingService.resolveEntitlement(user.id);
      account.tier = entitlement.tier;
      accountEngine.provisionInitialAccount(user.id, `${user.name}'s Practice Account`);

      const token = app.jwt.sign({
        userId: user.id,
        accountId: account.id,
        name: user.name,
        email: user.email,
        isDevAccount: false,
      });

      // Sync to MySQL users_directory
      mysqlService.upsertUser({
        userId: user.id,
        email: user.email,
        name: user.name,
        googleSub: String(payload.sub),
        avatarUrl: user.avatarUrl,
        platformSource: (req.headers['x-client-platform'] as any) === 'web' ? 'web' : 'android',
        authProvider: 'google',
        lastLoginAt: Date.now(),
      }).catch(() => {});

      authStage = 'SESSION_ISSUED';
      return {
        token,
        user: {
          userId: user.id,
          name: user.name,
          email: user.email,
          avatarUrl: user.avatarUrl,
          hasPassword: user.hasPassword,
          tier: entitlement.tier,
          hasPin: false,
          biometricEnabled: false,
          isDevAccount: false,
          providerMode: activeProvider.providerId,
        },
        account: formatAccountResponse(account),
        entitlement,
      access: resolveAccessPolicy(entitlement.tier),
      };
    } catch (err: any) {
      // Google library exception messages can contain claims or token material. Log class only.
      console.warn('[GoogleAuthTrace]', JSON.stringify({ authRequestId: traceId, stage: authStage, exceptionClass: err?.constructor?.name || 'Error', timestamp: Date.now() }));
      const verifying = authStage === 'VERIFY_TOKEN';
      return reply.status(verifying ? 401 : 503).send({
        error: verifying ? 'Google token verification failed. Check the configured Web OAuth audience.' : 'Could not persist the authenticated session. Please retry later.',
        code: verifying ? 'ERR_GOOGLE_AUTH_ERROR' : 'ERR_GOOGLE_SESSION_UNAVAILABLE',
        requestId: traceId,
      });
    }
  });

  // 2E. Authenticated Password Change (with rate limiting protection)
  // SECURITY: a bare email is not proof of account ownership. No email-verification provider is
  // configured, so an unauthenticated "reset by email" flow would be a trivial account-takeover
  // vector. Proof of the current password is therefore mandatory (fail closed).
  app.post('/api/v1/auth/recover', async (req, reply) => {
    const body = (req.body as { email?: string; newPassword?: string; currentPassword?: string }) || {};
    const email = (body.email || '').trim().toLowerCase();
    const newPassword = body.newPassword || '';
    const currentPassword = body.currentPassword || '';

    if (!email || !email.includes('@')) {
      return reply.status(400).send({ error: 'Valid email is required.', code: 'ERR_INVALID_EMAIL' });
    }
    if (newPassword.length < 6) {
      return reply
        .status(400)
        .send({ error: 'New password must be at least 6 characters.', code: 'ERR_WEAK_PASSWORD' });
    }
    if (!currentPassword) {
      return reply.status(403).send({
        error:
          'ERR_RECOVERY_PROOF_REQUIRED: Email ownership verification is not configured, so a password change requires your current password. Sign in with Google if this account was created with Google, or contact the owner.',
        code: 'ERR_RECOVERY_PROOF_REQUIRED',
      });
    }

    const rateKey = `recover:${req.ip}:${email}`;
    const rl = checkRateLimit(rateKey, 5, 60000, 600000); // 5 attempts per min, 10 min lockout
    if (!rl.allowed) {
      reply.header('Retry-After', rl.retryAfterSec);
      return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
    }

    try {
      await repo.authenticateUser(email, currentPassword);
      const user = await repo.resetUserPassword(email, newPassword);
      resetRateLimit(rateKey);
      const account = await repo.provisionInitialAccount(user.id, `${user.name}'s Practice Account`, 'FREE');
      const entitlement = await billingService.resolveEntitlement(user.id);
      account.tier = entitlement.tier;
      const token = app.jwt.sign({
        userId: user.id,
        accountId: account.id,
        name: user.name,
        email: user.email,
        isDevAccount: false,
      });
      return {
        success: true,
        message: 'Account credentials updated. Your virtual portfolio and history have been preserved.',
        token,
        user: {
          userId: user.id,
          name: user.name,
          email: user.email,
          hasPassword: user.hasPassword,
          tier: entitlement.tier,
          hasPin: false,
          biometricEnabled: false,
          isDevAccount: false,
          providerMode: activeProvider.providerId,
        },
        account: formatAccountResponse(account),
        entitlement,
      access: resolveAccessPolicy(entitlement.tier),
      };
    } catch (err: any) {
      const isCredentialError = String(err?.message || '').startsWith('ERR_INVALID_CREDENTIALS');
      return reply.status(isCredentialError ? 401 : 404).send({
        error: err.message || 'Recovery failed.',
        code: isCredentialError ? 'ERR_INVALID_CREDENTIALS' : 'ERR_RECOVERY_FAILED',
      });
    }
  });

  // Authentication Hook for Protected Routes
  app.decorate('authenticate', async (request: any, reply: any) => {
    try {
      await request.jwtVerify();
      if (request.user?.userId && (await repo.isUserDeleted(request.user.userId))) {
        return reply.status(401).send({
          error: 'Account has been permanently deleted.',
          code: 'ERR_ACCOUNT_DELETED',
        });
      }
    } catch {
      reply.status(401).send({ error: 'Unauthorized: Valid JWT Bearer token required.', code: 'ERR_SESSION_EXPIRED' });
    }
  });

  // Register per-user broker routes AFTER app.decorate('authenticate') so preHandler is defined
  if (brokerRuntime) {
    registerBrokerRoutes(app, brokerRuntime, { checkRateLimit });
  }

  // 2F. Authenticated Session Profile
  app.get('/api/v1/auth/me', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const user = await repo.getUserById(req.user.userId);
    const account = await repo.getAccount(req.user.accountId);
    if (!account) {
      return reply.status(404).send({ error: 'Account not found', code: 'ERR_ACCOUNT_NOT_FOUND' });
    }
    const entitlement = await billingService.resolveEntitlement(req.user.userId);
    account.tier = entitlement.tier;
    return {
      user: user
        ? {
          userId: user.id,
          name: user.name,
          email: user.email,
          avatarUrl: user.avatarUrl,
          hasPassword: user.hasPassword,
          tier: entitlement.tier,
          hasPin: false,
          biometricEnabled: false,
          providerMode: activeProvider.providerId,
        }
        : {
          userId: req.user.userId,
          name: req.user.name,
          email: req.user.email,
          hasPassword: false,
          tier: entitlement.tier,
          hasPin: false,
          biometricEnabled: false,
          providerMode: activeProvider.providerId,
        },
      account: formatAccountResponse(account),
      entitlement,
      access: resolveAccessPolicy(entitlement.tier),
    };
  });

  // sikhotrading.in Referrals
  app.get('/api/v1/web/referrals', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    return mysqlService.getReferralSummary(req.user.userId);
  });

  app.post('/api/v1/web/referrals', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const body = (req.body as any) || {};
    if (!body.referralCode) return reply.status(400).send({ error: 'Missing referralCode' });
    const ref = await mysqlService.createReferral(body.referrerUserId || 'system', req.user.userId, body.referralCode);
    return { success: true, referral: ref };
  });

  // 3. Instruments Master with Search, Multi-Facet Filtering, and Pagination
  app.get('/api/v1/instruments', async (req) => {
    const query = req.query as {
      q?: string;
      exchange?: string;
      segment?: string;
      underlying?: string;
      expiry?: string;
      optionType?: string;
      strike?: string;
      page?: string;
      limit?: string;
    };

    const page = Math.max(1, parseInt(query.page || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(query.limit || '25', 10)));
    const strikeNum = query.strike ? parseFloat(query.strike) : undefined;

    if (activeProvider.searchInstruments) {
      const searchRes = await activeProvider.searchInstruments({
        q: query.q,
        exchange: query.exchange,
        segment: query.segment,
        underlying: query.underlying,
        expiry: query.expiry,
        optionType: query.optionType,
        strike: strikeNum,
        page,
        limit,
      });

      // Hydrate quotes for top 15 results so search remains snappy
      const enriched = await Promise.all(
        searchRes.instruments.map(async (inst, idx) => {
          const quote = idx < 15 ? await activeProvider.getQuote(inst.globalId) : null;
          return { ...inst, latestQuote: quote };
        })
      );

      return {
        instruments: enriched,
        totalCount: searchRes.totalCount,
        page: searchRes.page,
        limit: searchRes.limit,
        availableFilters: searchRes.availableFilters,
        feedHealth: activeProvider.getFeedHealth(),
      };
    }

    let list = await activeProvider.getInstruments();

    if (query.q) {
      const needle = query.q.toLowerCase();
      list = list.filter(
        (i) =>
          i.symbol.toLowerCase().includes(needle) ||
          i.name.toLowerCase().includes(needle) ||
          i.globalId.toLowerCase().includes(needle)
      );
    }

    const start = (page - 1) * limit;
    const paginated = list.slice(start, start + limit);
    const enriched = await Promise.all(
      paginated.map(async (inst) => {
        const quote = await activeProvider.getQuote(inst.globalId);
        return { ...inst, latestQuote: quote };
      })
    );

    return {
      instruments: enriched,
      totalCount: list.length,
      page,
      limit,
      feedHealth: activeProvider.getFeedHealth(),
    };
  });

  // 3B. All Indian Indices Endpoint
  app.get('/api/v1/indices', async (req) => {
    const query = req.query as { q?: string; limit?: string };
    const limit = Math.min(150, Math.max(1, parseInt(query.limit || '40', 10)));
    let list = activeProvider.getIndices
      ? await activeProvider.getIndices()
      : (await activeProvider.getInstruments()).filter((i) => i.instrumentType === 'INDEX_SPOT');

    if (query.q) {
      const needle = query.q.trim().toLowerCase();
      list = list.filter(
        (i) => i.symbol.toLowerCase().includes(needle) || i.name.toLowerCase().includes(needle)
      );
    }

    const sliced = list.slice(0, limit);
    const enriched = await Promise.all(
      sliced.map(async (inst, idx) => {
        const quote = idx < 16 ? await activeProvider.getQuote(inst.globalId) : null;
        return { ...inst, latestQuote: quote };
      })
    );

    return {
      indices: enriched,
      totalCount: list.length,
      feedHealth: activeProvider.getFeedHealth(),
    };
  });

  const resolveAccessFromReq = async (req: any) => {
    const rawAuth = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (!rawAuth) return resolveAccessPolicy('FREE', false);
    let decoded: any;
    try {
      decoded = (app as any).jwt.verify(rawAuth);
    } catch {
      return resolveAccessPolicy('FREE', false);
    }
    if (!decoded || !decoded.userId) return resolveAccessPolicy('FREE', false);
    try {
      const tier = await billingService.getAccountTier(decoded.userId);
      return resolveAccessPolicy(tier, true);
    } catch {
      // Transient billing DB error must NEVER downgrade an authenticated user's FREE_LAUNCH access.
      // Under STANDARD mode, tier fails closed to FREE (ads/pro protected).
      return resolveAccessPolicy('FREE', true);
    }
  };
  app.addHook('onSend',async(req,reply,payload)=>{
    if(!/^\/api\/v1\/(instruments|indices|commodities|watchlists|user\/preferences\/indices)/.test(req.url)||typeof payload!=='string')return payload;
    reply.header('Cache-Control','private, no-store');
    const policy=await resolveAccessFromReq(req);if(policy.fullFeatureAccess)return payload;
    try{const data=JSON.parse(payload);const scrub=(node:any):void=>{if(!node||typeof node!=='object')return;if(node.globalId&&node.instrumentType&&!isFreeTierAllowedInstrument(node))node.latestQuote=null;for(const val of Object.values(node))if(val&&typeof val==='object')Array.isArray(val)?val.forEach(scrub):scrub(val);};scrub(data);reply.header('Cache-Control','private, no-store');return JSON.stringify(data);}catch{return payload;}
  });
  app.get('/api/v1/access', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const rawAuth = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (!rawAuth) return { access: resolveAccessPolicy('FREE', false) };
    let decoded: any;
    try {
      decoded = (app as any).jwt.verify(rawAuth);
    } catch {
      return { access: resolveAccessPolicy('FREE', false) };
    }
    if (!decoded || !decoded.userId) return { access: resolveAccessPolicy('FREE', false) };
    try {
      const entitlement = await billingService.resolveEntitlement(decoded.userId);
      return { access: resolveAccessPolicy(entitlement.tier, true), entitlement, entitlementResolved: true };
    } catch {
      const launchPolicy = resolveAccessPolicy('FREE', true);
      if (launchPolicy.accessMode === 'FREE_LAUNCH') {
        return { access: launchPolicy, entitlementResolved: false };
      }
      return reply.status(503).send({
        code: 'ERR_ENTITLEMENT_UNAVAILABLE',
        error: 'Membership status is temporarily unavailable. Retrying.',
      });
    }
  });

  const canViewExposure = async (req: any, gid: string): Promise<boolean> => {
    try { const decoded = (app as any).jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''));
      const account = await repo.provisionInitialAccount(decoded.userId);
      return (await repo.getPositions(account.id)).some(p => p.globalInstrumentId === gid && p.quantity !== 0);
    } catch { return false; }
  };
  const parseFallbackInstrument = (globalId: string): { globalId: string; symbol: string; exchange: string; instrumentType: string } => {
    const parts = (globalId || '').split(':');
    const exch = parts[0] || 'NSE';
    const sym = parts[1] || globalId;
    let it = 'EQUITY_STOCK';
    if (globalId.includes('999') || globalId.endsWith('000') || sym.includes('INDEX') || sym.includes('SENSEX') || sym.includes('NIFTY')) {
      it = 'INDEX_SPOT';
    } else if (exch === 'NFO' || exch === 'BFO') {
      it = sym.includes('CE') || sym.includes('PE') ? 'OPTIDX' : 'FUTIDX';
    } else if (exch === 'MCX') {
      it = sym.includes('CE') || sym.includes('PE') ? 'OPTCOM' : 'FUTCOM';
    }
    return { globalId, exchange: exch, symbol: sym, instrumentType: it };
  };

  // 3B. Commodities Discovery Endpoint (Grouped into Metals, Energy, Agriculture)
  app.get('/api/v1/commodities', async () => {
    let allCom: InstrumentMetadata[] = [];
    if (activeProvider.searchInstruments) {
      const res = await activeProvider.searchInstruments({
        exchange: 'MCX',
        segment: 'COMMODITY',
        limit: 150,
      });
      allCom = res.instruments.filter((i) => i.instrumentType === 'FUTCOM');
    }

    const byCategory = {
      metals: [] as InstrumentMetadata[],
      energy: [] as InstrumentMetadata[],
      agriculture: [] as InstrumentMetadata[],
    };

    const seenUnderlyings = new Set<string>();
    const sorted = allCom.sort((a, b) => (a.expiry || '').localeCompare(b.expiry || ''));

    for (const inst of sorted) {
      const und = inst.underlying || inst.symbol.split(' ')[0];
      if (seenUnderlyings.has(und)) continue;
      seenUnderlyings.add(und);

      const cat = inst.commodityCategory || 'METALS';
      if (cat === 'METALS') byCategory.metals.push(inst);
      else if (cat === 'ENERGY') byCategory.energy.push(inst);
      else byCategory.agriculture.push(inst);
    }

    const enrichList = async (list: InstrumentMetadata[]) => {
      return Promise.all(
        list.map(async (inst) => {
          const quote = await activeProvider.getQuote(inst.globalId);
          return { ...inst, latestQuote: quote };
        })
      );
    };

    const [metals, energy, agriculture] = await Promise.all([
      enrichList(byCategory.metals),
      enrichList(byCategory.energy),
      enrichList(byCategory.agriculture),
    ]);

    return {
      metals,
      energy,
      agriculture,
      totalCount: metals.length + energy.length + agriculture.length,
      feedHealth: activeProvider.getFeedHealth(),
    };
  });

  app.get('/api/v1/commodities/specs', async () => {
    return {
      specs: COMMODITY_CONTRACT_SPECS,
      exchange: 'MCX',
      marketSession: getExchangeSessionStatus('MCX', new Date()),
    };
  });

  // 3C. Option Chain Endpoint
  app.get('/api/v1/option-chain', async (req, reply) => {
    const query = req.query as {
      underlying?: string;
      expiry?: string;
      offset?: string;
      limit?: string;
    };
    const underlying = (query.underlying || 'NIFTY').trim().toUpperCase();

    const access = await resolveAccessFromReq(req);
    if (!access.fullFeatureAccess) {
      // Canonical access matrix: only NIFTY 50 and BANKNIFTY chains are free.
      const canonicalUnderlying =
        underlying === 'NIFTY 50' || underlying === 'NIFTY' || underlying === 'NIFTY50'
          ? 'NIFTY'
          : underlying === 'NIFTY BANK' || underlying === 'BANKNIFTY' || underlying === 'NIFTYBANK'
            ? 'BANKNIFTY'
            : underlying;
      const isAllowed = canonicalUnderlying === 'NIFTY' || canonicalUnderlying === 'BANKNIFTY';
      if (!isAllowed) {
        return reply.status(403).send({
          error: 'UPGRADE_REQUIRED: Option chains for equities and other indices are exclusive to Premium subscribers.',
          code: 'UPGRADE_REQUIRED',
        });
      }
    }

    if (activeProvider.getOptionChain) {
      const offset = query.offset !== undefined ? parseInt(query.offset, 10) : undefined;
      const limit = query.limit !== undefined ? parseInt(query.limit, 10) : undefined;
      const chain = await activeProvider.getOptionChain(underlying, query.expiry, {
        offset: Number.isFinite(offset) ? offset : undefined,
        limit: Number.isFinite(limit) ? limit : undefined,
      });
      return chain;
    }
    return reply.status(400).send({
      error: `Option chain is not supported by active provider ${activeProvider.providerId}`,
    });
  });

  // 4. Market Data: Paginated & Range-Aware Historical Candles
  app.get('/api/v1/market-data/candles', async (req, reply) => {
    const query = req.query as {
      globalId?: string;
      timeframe?: Timeframe;
      count?: string;
      limit?: string;
      before?: string;
      from?: string;
      to?: string;
      range?: any;
    };
    const rateKey = `candles:${req.ip}`;
    const rl = checkRateLimit(rateKey, 120, 60000, 60000);
    if (!rl.allowed) {
      reply.header('Retry-After', rl.retryAfterSec);
      return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
    }

    if (!query.globalId || typeof query.globalId !== 'string' || query.globalId.length > 128) {
      return reply.status(400).send({ error: 'Missing or invalid globalId query parameter' });
    }

    const rawTf = String(query.timeframe || '5m').trim();
    const normalizedTf = (rawTf.toLowerCase() === '1d' ? '1D' : rawTf) as Timeframe;
    const ALLOWED_TIMEFRAMES = new Set<Timeframe>(['1m', '3m', '5m', '15m', '30m', '1h', '1D']);
    if (!ALLOWED_TIMEFRAMES.has(normalizedTf)) {
      return reply.status(400).send({
        error: `Unsupported timeframe "${rawTf}". Permitted: 1m, 3m, 5m, 15m, 30m, 1h, 1D`,
        code: 'ERR_INVALID_TIMEFRAME',
      });
    }
    const timeframe: Timeframe = normalizedTf;

    const resolvedInst = activeProvider.getInstrumentById
      ? await activeProvider.getInstrumentById(query.globalId)
      : (await activeProvider.getInstruments()).find((i) => i.globalId === query.globalId);
    const canonicalGlobalId = resolvedInst?.globalId || query.globalId;

    const access = await resolveAccessFromReq(req);
    if (!access.fullFeatureAccess) {
      const inst = resolvedInst || parseFallbackInstrument(query.globalId);
      if (!isFreeTierAllowedInstrument(inst) && !(await canViewExposure(req, inst.globalId))) {
        return reply.status(403).send({
          error: 'UPGRADE_REQUIRED: Historical charts for equities, commodities, and other indices are exclusive to Premium subscribers.',
          code: 'UPGRADE_REQUIRED',
        });
      }
    }

    const rawLimit = query.limit || query.count;
    const limit = rawLimit ? parseInt(rawLimit, 10) : undefined;
    const before = query.before ? parseInt(query.before, 10) : undefined;
    const from = query.from ? parseInt(query.from, 10) : undefined;
    const to = query.to ? parseInt(query.to, 10) : undefined;
    const requestId = (req.headers['x-request-id'] as string) || req.id || randomUUID();

    // If the authenticated user is currently in LIVE_BROKER mode, serve historical candles
    // directly from THAT user's connected broker account (never cached/shared across users).
    const authedUserId = extractOptionalUserId(req);
    if (brokerRuntime && authedUserId && brokerRuntime.feedManager.hasLiveSession(authedUserId)) {
      reply.header('Cache-Control', 'private, no-store');
      try {
        const activeConn = await brokerRuntime.repository.findAnyActive(authedUserId);
        const brokerProv = activeConn ? brokerRuntime.providers.get(activeConn.broker) : undefined;
        if (activeConn && brokerProv) {
          const accessToken = brokerRuntime.vault.decrypt({
            ciphertextB64: activeConn.encryptedAccessToken,
            ivB64: activeConn.iv,
            authTagB64: activeConn.authTag,
            keyVersion: activeConn.keyVersion,
          });
          const liveCandles = await brokerProv.fetchHistorical(
            {
              userId: authedUserId,
              broker: activeConn.broker,
              accessToken,
              brokerUserId: activeConn.brokerUserId ?? undefined,
              expiresAt: activeConn.expiresAt,
            },
            {
              globalId: canonicalGlobalId,
              timeframe,
              from,
              to: before ?? to,
              limit: limit || 300,
            }
          );
          const userQuote = brokerRuntime.feedManager.getQuote(authedUserId, canonicalGlobalId);
          return {
            globalId: query.globalId,
            timeframe,
            range: query.range || null,
            candles: liveCandles,
            hasMore: false,
            earliestTime: liveCandles.length > 0 ? liveCandles[0].time : null,
            latestTime: liveCandles.length > 0 ? liveCandles[liveCandles.length - 1].time : null,
            prevSessionClose: userQuote?.close || (liveCandles.length > 1 ? liveCandles[0].close : null),
            latestQuote: userQuote,
            dataSource: 'LIVE_BROKER',
            feedHealth: {
              ...activeProvider.getFeedHealth(),
              source: activeConn.broker,
              isSimulated: false,
            },
            diagnostics: {
              requestId,
              serverTimestamp: Date.now(),
              providerId: activeConn.broker,
              candleCount: liveCandles.length,
              dataSource: 'LIVE_BROKER',
            },
          };
        }
      } catch {
        // Fall through cleanly to activeProvider if broker historical fetch fails transiently
      }
    }

    const mergeFormingBar = (bars: any[]) => {
      if (before || to) return { candles: bars, formingMerged: false };
      const formingBar =
        formingTracker.snapshot(canonicalGlobalId)?.[timeframe] ||
        formingTracker.snapshot(query.globalId!)?.[timeframe];
      if (!formingBar || !(formingBar.close > 0) || !(formingBar.time > 0)) {
        return { candles: bars, formingMerged: false };
      }
      const out = bars.map((b) => ({ ...b }));
      if (out.length === 0) {
        return { candles: [{ ...formingBar }], formingMerged: true };
      }
      const last = out[out.length - 1];
      if (formingBar.time === last.time) {
        last.high = Math.max(last.high, formingBar.high);
        last.low = Math.min(last.low, formingBar.low);
        last.close = formingBar.close;
        last.volume = Math.max(Number(last.volume || 0), Number(formingBar.volume || 0));
        return { candles: out, formingMerged: true };
      }
      if (formingBar.time > last.time) {
        out.push({ ...formingBar });
        return { candles: out, formingMerged: true };
      }
      return { candles: out, formingMerged: false };
    };

    if (activeProvider.getCandlesPaginated) {
      const pageRes = await activeProvider.getCandlesPaginated(query.globalId, timeframe, {
        before,
        from,
        to,
        limit,
        range: query.range,
      });
      const quote = await activeProvider.getQuote(query.globalId);
      const merged = mergeFormingBar(pageRes.candles || []);
      const finalCandles = merged.candles;
      const effectiveError = finalCandles.length > 0 && !(pageRes as any).staleFallback ? null : pageRes.providerError;

      return {
        globalId: query.globalId,
        timeframe,
        range: query.range || null,
        candles: finalCandles,
        hasMore: pageRes.hasMore,
        earliestTime: finalCandles.length > 0 ? finalCandles[0].time : pageRes.earliestTime,
        latestTime: finalCandles.length > 0 ? finalCandles[finalCandles.length - 1].time : pageRes.latestTime,
        sessionDateIST: pageRes.sessionDateIST,
        prevSessionClose: pageRes.prevSessionClose || quote?.close || null,
        latestQuote: quote,
        providerError: effectiveError,
        staleFallback: Boolean((pageRes as any).staleFallback),
        lastCachedAt: (pageRes as any).lastCachedAt || null,
        feedHealth: activeProvider.getFeedHealth(),
        diagnostics: {
          requestId,
          serverTimestamp: Date.now(),
          providerId: activeProvider.providerId,
          candleCount: finalCandles.length,
          formingBarMerged: merged.formingMerged,
          staleFallback: Boolean((pageRes as any).staleFallback),
          lastCachedAt: (pageRes as any).lastCachedAt || null,
          instrumentTelemetry: (activeProvider as any).getInstrumentTelemetry?.(canonicalGlobalId) || null,
        },
      };
    }

    const rawCandles = await activeProvider.getCandles(query.globalId, timeframe, limit || 500);
    const merged = mergeFormingBar(rawCandles || []);
    const candles = merged.candles;
    const quote = await activeProvider.getQuote(query.globalId);
    const providerError =
      activeProvider.providerId === 'SMARTAPI' ? smartApiAdapter.getLastDataError() : null;
    const sessionDateIST =
      activeProvider.providerId === 'SMARTAPI' ? smartApiAdapter.getLastSessionDateIST() : null;

    return {
      globalId: query.globalId,
      timeframe,
      candles,
      hasMore: false,
      earliestTime: candles.length > 0 ? candles[0].time : null,
      latestTime: candles.length > 0 ? candles[candles.length - 1].time : null,
      latestQuote: quote,
      sessionDateIST,
      prevSessionClose: quote?.close || (candles.length > 1 ? candles[0].close : null),
      providerError,
      feedHealth: activeProvider.getFeedHealth(),
      diagnostics: {
        requestId,
        serverTimestamp: Date.now(),
        providerId: activeProvider.providerId,
        candleCount: candles.length,
        formingBarMerged: merged.formingMerged,
      },
    };
  });

  // 5. Market Data: Current Quote
  app.get('/api/v1/market-data/quote', async (req, reply) => {
    const query = req.query as { globalId?: string };
    const rateKey = `quote:${req.ip}`;
    const rl = checkRateLimit(rateKey, 240, 60000, 60000);
    if (!rl.allowed) {
      reply.header('Retry-After', rl.retryAfterSec);
      return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
    }

    if (!query.globalId || typeof query.globalId !== 'string' || query.globalId.length > 128) {
      return reply.status(400).send({ error: 'Missing or invalid globalId query parameter' });
    }

    const access = await resolveAccessFromReq(req);
    if (!access.fullFeatureAccess) {
      const inst =
        (activeProvider.getInstrumentById
          ? await activeProvider.getInstrumentById(query.globalId)
          : (await activeProvider.getInstruments()).find((i) => i.globalId === query.globalId)) ||
        parseFallbackInstrument(query.globalId);
      if (!isFreeTierAllowedInstrument(inst) && !(await canViewExposure(req, inst.globalId))) {
        return reply.status(403).send({
          error: 'UPGRADE_REQUIRED: Live quotes for equities, commodities, and other indices are exclusive to Premium subscribers.',
          code: 'UPGRADE_REQUIRED',
        });
      }
    }

    const quoteUserId = extractOptionalUserId(req);
    if (brokerRuntime && quoteUserId && brokerRuntime.feedManager.hasLiveSession(quoteUserId)) {
      const userQuote = brokerRuntime.feedManager.getQuote(quoteUserId, query.globalId);
      if (userQuote) {
        reply.header('Cache-Control', 'private, no-store');
        return {
          quote: userQuote,
          dataSource: 'LIVE_BROKER',
          feedHealth: {
            ...activeProvider.getFeedHealth(),
            source: userQuote.source || 'UPSTOX',
            isSimulated: false,
          },
          requestId: req.id,
          serverTimestamp: Date.now(),
        };
      }
    }

    const quote = await activeProvider.getQuote(query.globalId);
    if (!quote) {
      return reply.status(404).send({ error: 'Quote not found' });
    }
    return { quote, feedHealth: activeProvider.getFeedHealth(),requestId:req.id,serverTimestamp:Date.now(),diagnostics:(activeProvider as any).getInstrumentTelemetry?.(query.globalId)||null };
  });

  // 5B. Per-User Chart Drawings Persistence
  app.get('/api/v1/drawings', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const query = req.query as { instrumentId?: string };
    if (!query.instrumentId) {
      return reply.status(400).send({ error: 'Missing instrumentId query parameter' });
    }
    let drawings = await mongoService.getDrawings(req.user.userId, query.instrumentId);
    if (!drawings || drawings.length === 0) {
      drawings = await repo.getDrawings(req.user.userId, query.instrumentId);
    }
    return { instrumentId: query.instrumentId, drawings };
  });

  app.post('/api/v1/drawings', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const body = (req.body as { instrumentId?: string; drawings?: any[] }) || {};
    if (!body.instrumentId) {
      return reply.status(400).send({ error: 'Missing instrumentId' });
    }
    await mongoService.saveDrawings(req.user.userId, body.instrumentId, body.drawings || []);
    await repo.saveDrawings(req.user.userId, body.instrumentId, body.drawings || []);
    return { success: true, instrumentId: body.instrumentId, count: (body.drawings || []).length };
  });

  // 5C. User Selected Benchmark Indices Preferences (Exactly 3 unique benchmark indices)
  const DEFAULT_INDEX_GLOBAL_IDS = [
    'NSE:NIFTY 50:99926000',
    'NSE:BANKNIFTY:99926009',
    'BSE:SENSEX:99919000',
  ];

  app.get('/api/v1/user/preferences/indices', async (req: any) => {
    let selectedIndices = [...DEFAULT_INDEX_GLOBAL_IDS];
    try {
      const authHeader = req.headers?.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const decoded = (app as any).jwt?.verify(authHeader.slice(7));
        if (decoded && decoded.userId) {
          const saved = await repo.getUserIndexPreferences(decoded.userId);
          if (saved && saved.length === 3) {
            selectedIndices = saved;
          }
        }
      }
    } catch { }

    const allIndices = activeProvider.getIndices
      ? await activeProvider.getIndices()
      : (await activeProvider.getInstruments()).filter((i) => i.instrumentType === 'INDEX_SPOT');

    const enrichedIndices = await Promise.all(
      selectedIndices.map(async (gid) => {
        const match = allIndices.find((i) => i.globalId === gid);
        const quote = await activeProvider.getQuote(gid);
        return match
          ? { ...match, latestQuote: quote }
          : { globalId: gid, symbol: gid.split(':')[1] || gid, name: gid.split(':')[1] || gid, instrumentType: 'INDEX_SPOT', latestQuote: quote };
      })
    );

    return {
      selectedIndices,
      indices: enrichedIndices,
    };
  });

  app.put('/api/v1/user/preferences/indices', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const body = req.body as { selectedIndices?: string[] };
    if (!body || !Array.isArray(body.selectedIndices) || body.selectedIndices.length !== 3) {
      return reply.status(400).send({
        error: 'Exactly three unique benchmark index global IDs must be selected.',
        code: 'ERR_INVALID_INDICES_COUNT',
      });
    }

    const uniqueSet = new Set(body.selectedIndices);
    if (uniqueSet.size !== 3) {
      return reply.status(400).send({
        error: 'All three selected indices must be distinct and unique.',
        code: 'ERR_DUPLICATE_INDICES',
      });
    }

    const allIndices = activeProvider.getIndices
      ? await activeProvider.getIndices()
      : (await activeProvider.getInstruments()).filter((i) => i.instrumentType === 'INDEX_SPOT');

    const validGlobalIds = new Set(allIndices.map((i) => i.globalId));
    DEFAULT_INDEX_GLOBAL_IDS.forEach((id) => validGlobalIds.add(id));

    for (const gid of body.selectedIndices) {
      if (!validGlobalIds.has(gid)) {
        return reply.status(400).send({
          error: `Invalid benchmark index ID: ${gid}`,
          code: 'ERR_UNKNOWN_INDEX',
        });
      }
    }

    await repo.setUserIndexPreferences(req.user.userId, body.selectedIndices);

    return {
      success: true,
      selectedIndices: body.selectedIndices,
    };
  });

  // 6. Virtual Account
  app.get('/api/v1/account', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const account = await repo.getAccount(req.user.accountId);
    if (!account) return { error: 'Account not found' };
    const entitlement = await billingService.resolveEntitlement(req.user.userId);
    account.tier = entitlement.tier;
    return {
      ...formatAccountResponse(account),
      entitlement,
      access: resolveAccessPolicy(entitlement.tier),
    };
  });

  // 7. Virtual Account Reset & Performance
  app.get('/api/v1/account/performance', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const accountId = req.user.accountId;
    const session = await repo.getActiveSession(accountId);
    const lifetime = await repo.getLifetimePerformance(req.user.userId, accountId);
    return { session, lifetime };
  });

  app.post('/api/v1/account/reset', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const accountId = req.user.accountId;
    const rateKey = `reset:${accountId}`;
    const rl = checkRateLimit(rateKey, 5, 3600000, 3600000);
    if (!rl.allowed) {
      reply.header('Retry-After', rl.retryAfterSec);
      return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
    }
    const body = (req.body as { startingCapitalINR?: number }) || {};
    const requestedCapitalINR = Math.round(Number(body.startingCapitalINR ?? 100000));
    if (!Number.isFinite(requestedCapitalINR) || requestedCapitalINR <= 0) {
      return reply.status(400).send({
        error: 'Starting practice capital must be a positive integer amount.',
        code: 'ERR_INVALID_CAPITAL',
      });
    }
    const accessPolicy = resolveAccessPolicy(await billingService.getAccountTier(req.user.userId));
    const tier = accessPolicy.capitalTier;
    if (tier === 'FREE' && requestedCapitalINR !== 100000) {
      return reply.status(403).send({
        error: 'Custom capital amounts above ₹100,000 require Pro tier or active launch access.',
        code: 'ERR_PRO_TIER_REQUIRED',
      });
    }
    const validation = validateResetCapitalAmount(requestedCapitalINR, tier);
    if (!validation.valid) {
      return reply.status(400).send({
        error: validation.error || 'Invalid capital amount requested.',
        code: 'ERR_INVALID_CAPITAL_AMOUNT',
      });
    }

    const positions = await repo.getPositions(accountId);
    const quotes = new Map<string, number>();
    for (const p of positions) {
      if (p.quantity !== 0) {
        const q = await activeProvider.getQuote(p.globalInstrumentId);
        if (q) quotes.set(p.globalInstrumentId, q.ltp);
        else if (p.currentPrice > 0) quotes.set(p.globalInstrumentId, p.currentPrice);
      }
    }

    const resetResult = await repo.resetAccount(
      accountId,
      positions,
      quotes,
      requestedCapitalINR,
      tier
    );
    if (!resetResult.success) {
      const isPositionErr = resetResult.error?.includes('positions');
      const isTierErr = resetResult.error?.includes('Premium') || resetResult.error?.includes('20,00,000') || resetResult.error?.includes('preset');
      const code = isPositionErr
        ? 'ERR_OPEN_POSITIONS_EXIST'
        : isTierErr
          ? 'ERR_PRO_TIER_REQUIRED'
          : 'ERR_RESET_FAILED';
      return reply.status(isTierErr ? 403 : 400).send({
        error: resetResult.error,
        code,
      });
    }

    accountEngine.resetAccount(accountId, positions, quotes, requestedCapitalINR);

    const updated = await repo.getAccount(accountId);
    const session = await repo.getActiveSession(accountId);
    const lifetime = await repo.getLifetimePerformance(req.user.userId);

    return {
      success: true,
      message: `Account reset successfully to ₹${requestedCapitalINR.toLocaleString('en-IN')}`,
      account: updated ? formatAccountResponse(updated) : null,
      session,
      lifetime,
      newSessionId: resetResult.newSessionId,
    };
  });

  // 8. Account Audit Ledger
  app.get('/api/v1/account/ledger', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const entries = await repo.getLedger(req.user.accountId);
    return {
      ledger: entries.map((e) => ({
        ...e,
        amountINR: Money.toRupees(e.amountPaise),
        balanceAfterINR: Money.toRupees(e.balanceAfterPaise),
      })),
    };
  });

  // Version-gate middleware for mutating trading actions
  const requireSupportedAppVersion = async (req: any, reply: any) => {
    const rawVersion = req.headers['x-app-version-code'];
    if (!rawVersion) return;
    const check = await checkClientVersionSupported(db, rawVersion);
    if (!check.supported) {
      return reply.status(426).send({
        error: 'ERR_UPDATE_REQUIRED',
        message: check.policy.updateMessage || 'Your app version is no longer supported. Please update to continue.',
        minimumSupportedVersionCode: check.policy.minimumSupportedVersionCode,
        latestVersionCode: check.policy.latestVersionCode,
        latestVersionName: check.policy.latestVersionName,
        playStoreUrl: check.policy.playStoreUrl,
      });
    }
  };

  // 9. Place Simulated Order (with Free vs Pro tier & Discipline checks)
  app.post('/api/v1/orders/place', { preHandler: [(app as any).authenticate, requireSupportedAppVersion] }, async (req: any, reply) => {
    const accountId = req.user.accountId;
    const userId = req.user.userId;
    if (accountId && userId) accountToUserId.set(accountId, userId);

    const rateKey = `order:${accountId}`;
    const rl = checkRateLimit(rateKey, 20, 10000, 10000);
    if (!rl.allowed) {
      reply.header('Retry-After', rl.retryAfterSec);
      return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
    }

    const body = req.body as PlaceOrderRequest;
    if (!body || typeof body !== 'object') {
      return reply.status(400).send({ error: 'Invalid order request payload.', code: 'ERR_INVALID_PAYLOAD' });
    }
    const { globalInstrumentId, side, orderType, quantity, requestedPrice, triggerPrice, idempotencyKey } = body;
    if (!globalInstrumentId || typeof globalInstrumentId !== 'string' || globalInstrumentId.length > 128) {
      return reply.status(400).send({ error: 'Valid globalInstrumentId is required.', code: 'ERR_INVALID_INSTRUMENT' });
    }
    if (!['BUY', 'SELL'].includes(side)) {
      return reply.status(400).send({ error: 'Side must be BUY or SELL.', code: 'ERR_INVALID_SIDE' });
    }
    if (!['MARKET', 'LIMIT', 'STOP_MARKET', 'STOP_LIMIT'].includes(orderType)) {
      return reply.status(400).send({ error: 'Order type must be MARKET, LIMIT, STOP_MARKET, or STOP_LIMIT.', code: 'ERR_INVALID_ORDER_TYPE' });
    }
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 10000000) {
      return reply.status(400).send({ error: 'Quantity must be a positive integer.', code: 'ERR_INVALID_QUANTITY' });
    }
    if (['LIMIT', 'STOP_LIMIT'].includes(orderType)) {
      if (!Number.isFinite(requestedPrice) || requestedPrice! <= 0) {
        return reply.status(400).send({ error: 'Limit orders require a positive requestedPrice.', code: 'ERR_INVALID_PRICE' });
      }
    }
    if (['STOP_MARKET', 'STOP_LIMIT'].includes(orderType)) {
      if (!Number.isFinite(triggerPrice) || triggerPrice! <= 0) {
        return reply.status(400).send({ error: 'Stop orders require a positive triggerPrice.', code: 'ERR_INVALID_TRIGGER_PRICE' });
      }
    }
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.length > 128) {
      return reply.status(400).send({ error: 'Valid idempotencyKey string is required.', code: 'ERR_INVALID_IDEMPOTENCY_KEY' });
    }

    const account = await repo.getAccount(accountId);
    if (!account) return reply.status(404).send({ error: 'Account not found' });

    const instrument = activeProvider.getInstrumentById
      ? await activeProvider.getInstrumentById(body.globalInstrumentId)
      : (await activeProvider.getInstruments()).find((i) => i.globalId === body.globalInstrumentId);
    if (!instrument) {
      return reply.status(404).send({ error: `Instrument ${body.globalInstrumentId} not found` });
    }
    await repo.syncInstruments([instrument]);

    // 1. Spot Index Check: Spot is reference only and cannot be traded by anyone
    if (instrument.instrumentType === 'INDEX_SPOT') {
      return reply.status(400).send({
        error: 'Spot indices are reference only and cannot be traded. Please trade NIFTY or BANKNIFTY Futures or Options contracts.',
        code: 'ERR_SPOT_NOT_TRADABLE',
      });
    }

    // Check existing position to determine if this order is a risk-reducing exit
    const existingPositions = await repo.getPositions(accountId);
    const existingPos = existingPositions.find((p) => p.globalInstrumentId === instrument.globalId);
    const existingPosQty = existingPos?.quantity ?? 0;
    const isRiskReducingExit =
      (existingPosQty > 0 && body.side === 'SELL' && body.quantity <= existingPosQty) ||
      (existingPosQty < 0 && body.side === 'BUY' && body.quantity <= Math.abs(existingPosQty));

    // 2. Server-Enforced Tier Gate: Free users can ONLY trade NIFTY and BANKNIFTY derivatives.
    // If a user's Premium subscription expired, they are permitted to view and square off / reduce existing
    // restricted positions, but are strictly prohibited from opening new exposure or adding to existing positions.
    const userTier = await billingService.getAccountTier(userId);
    if (!resolveAccessPolicy(userTier).fullFeatureAccess && !isFreeTierAllowedInstrument(instrument) && !isRiskReducingExit) {
      return reply.status(403).send({
        error: `ERR_PRO_TIER_REQUIRED: Free tier users can only trade NIFTY and BANKNIFTY futures and options. Upgrade to Premium to trade ${instrument.symbol}.`,
        code: 'ERR_PRO_TIER_REQUIRED',
      });
    }

    // Subscribe the executable contract before preflight, independently of any spot chart.
    ensureEngineSubscription(instrument.globalId);
    const cleanup=setTimeout(()=>{releaseUnusedEngineSubscriptions().catch(()=>{});},10000);cleanup.unref?.();
    const liveUserQuote =
      brokerRuntime && brokerRuntime.feedManager.hasLiveSession(userId)
        ? brokerRuntime.feedManager.getQuote(userId, instrument.globalId)
        : null;
    const quote = liveUserQuote || (await activeProvider.getQuote(instrument.globalId));
    if (!quote) {
      return reply.status(400).send({ error: 'No live quote available for instrument.' });
    }

    const existingDeliveryHoldingQty =
      existingPos && existingPos.productType === 'DELIVERY' && existingPos.quantity > 0
        ? existingPos.quantity
        : 0;

    // Discipline Guard: Check daily loss & trade limits after last baseline reset (never blocks risk-reducing exits)
    const baselineResetAt = account.baselineResetAt || 0;
    const windowStart = Math.max(baselineResetAt, Date.now() - 86400000);
    const existingOrders = await repo.getOrders(accountId);
    const todayOrdersCount = existingOrders.filter(
      (o) => o.createdAt >= windowStart && o.status === 'EXECUTED'
    ).length;

    const isOpening = !isRiskReducingExit;
    const maxTrades = userTier === 'PRO' ? 1000 : 50;
    const discipline = DisciplineGuard.evaluateOrder(isOpening, 0, todayOrdersCount, {
      maxDailyLossRupees: 25000,
      maxDailyTrades: maxTrades,
    });

    if (!discipline.isAllowed) {
      return reply.status(400).send({
        error: discipline.reason,
        code: 'ERR_DISCIPLINE_LIMIT',
      });
    }

    // Server-side strict order validation
    const validation = OrderValidator.validate(
      { ...body, accountId, globalInstrumentId: instrument.globalId },
      instrument,
      account.availableBalancePaise,
      quote.ltp,
      {
        existingPositionQuantity: existingPosQty,
        existingDeliveryHoldingQuantity: existingDeliveryHoldingQty,
        underlyingPrice: instrument.strikePrice || quote.ltp,
      }
    );

    if (!validation.isValid) {
      return reply.status(400).send({
        error: validation.errorMessage,
        code: validation.errorCode,
      });
    }

    try {
      activeOrderSubscriptions.set(instrument.globalId, (activeOrderSubscriptions.get(instrument.globalId) || 0) + 1);
      ensureEngineSubscription(instrument.globalId);
      const result = await simEngine.submitOrder(
        { ...body, accountId, globalInstrumentId: instrument.globalId },
        instrument,
        quote,
        validation.requiredMarginPaise,
        validation.estimatedChargesPaise
      );

      if (result.order.status === 'REJECTED') {
        return reply.status(400).send({
          success: false,
          error: result.order.rejectionReason || 'Order rejected by simulation engine.',
          code: result.order.rejectionReason?.split(':')[0] || 'ERR_ORDER_REJECTED',
          order: {
            ...result.order,
            estimatedChargesINR: Money.toRupees(result.order.estimatedChargesPaise),
          },
        });
      }

      return {
        success: true,
        order: {
          ...result.order,
          estimatedChargesINR: Money.toRupees(result.order.estimatedChargesPaise),
          requiredMarginINR: Money.toRupees(validation.requiredMarginPaise),
        },
        attachedOrders: result.attachedOrders?.map((ao) => ({
          ...ao,
          estimatedChargesINR: Money.toRupees(ao.estimatedChargesPaise),
        })),
        position: result.position
          ? {
            ...result.position,
            realizedPnlINR: Money.toRupees(result.position.realizedPnlPaise),
            unrealizedPnlINR: Money.toRupees(result.position.unrealizedPnlPaise),
          }
          : undefined,
      };
    } catch (err: any) {
      return reply.status(400).send({ error: err.message });
    } finally {
      const remaining = (activeOrderSubscriptions.get(instrument.globalId) || 1) - 1;
      if (remaining > 0) activeOrderSubscriptions.set(instrument.globalId, remaining);
      else activeOrderSubscriptions.delete(instrument.globalId);
      releaseUnusedEngineSubscriptions().catch(() => {});
    }
  });

  // 9B. Cancel Pending Order
  app.post('/api/v1/orders/:orderId/cancel', { preHandler: [(app as any).authenticate, requireSupportedAppVersion] }, async (req: any, reply) => {
    const { orderId } = req.params as { orderId: string };
    try {
      const cancelled = await simEngine.cancelOrder(req.user.accountId, orderId);
      return {
        success: true,
        order: {
          ...cancelled,
          estimatedChargesINR: Money.toRupees(cancelled.estimatedChargesPaise),
        },
      };
    } catch (err: any) {
      return reply.status(400).send({ error: err.message });
    }
  });

  app.post('/api/v1/orders/cancel', { preHandler: [(app as any).authenticate, requireSupportedAppVersion] }, async (req: any, reply) => {
    const body = (req.body as { orderId?: string }) || {};
    if (!body.orderId) return reply.status(400).send({ error: 'Missing orderId' });
    try {
      const cancelled = await simEngine.cancelOrder(req.user.accountId, body.orderId);
      return {
        success: true,
        order: {
          ...cancelled,
          estimatedChargesINR: Money.toRupees(cancelled.estimatedChargesPaise),
        },
      };
    } catch (err: any) {
      return reply.status(400).send({ error: err.message });
    }
  });

  // 10. Square-off Position
  app.post('/api/v1/positions/square-off', { preHandler: [(app as any).authenticate, requireSupportedAppVersion] }, async (req: any, reply) => {
    const body = req.body as { globalInstrumentId: string };
    const accountId = req.user.accountId;

    const instrument = activeProvider.getInstrumentById
      ? await activeProvider.getInstrumentById(body.globalInstrumentId)
      : (await activeProvider.getInstruments()).find((i) => i.globalId === body.globalInstrumentId);

    const targetId = instrument?.globalId || body.globalInstrumentId;
    if (accountId && req.user?.userId) accountToUserId.set(accountId, req.user.userId);
    const liveSquareOffQuote =
      brokerRuntime && req.user?.userId && brokerRuntime.feedManager.hasLiveSession(req.user.userId)
        ? brokerRuntime.feedManager.getQuote(req.user.userId, targetId)
        : null;
    const quote = liveSquareOffQuote || (await activeProvider.getQuote(targetId));
    if (!quote) {
      return reply.status(400).send({ error: 'No quote available to square off position.' });
    }

    try {
      const result = await simEngine.squareOffPosition(accountId, targetId, quote, instrument);
      return {
        success: true,
        order: result.order,
        position: result.position,
      };
    } catch (err: any) {
      return reply.status(400).send({ error: err.message });
    }
  });

  // 11. Orders & Positions Retrieval (with Holdings vs Positions separation)
  app.get('/api/v1/orders', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const orders = await repo.getOrders(req.user.accountId,100);
    const enriched = await Promise.all(
      orders.map(async (o) => {
        const inst = activeProvider.getInstrumentById
          ? await activeProvider.getInstrumentById(o.globalInstrumentId)
          : undefined;
        return {
          ...o,
          symbol: inst?.symbol || o.globalInstrumentId.split(':')[1] || o.globalInstrumentId,
          instrumentName: inst?.name || o.globalInstrumentId,
          instrumentType: inst?.instrumentType || 'EQUITY_STOCK',
          exchange: inst?.exchange || o.globalInstrumentId.split(':')[0] || 'NSE',
          estimatedChargesINR: Money.toRupees(o.estimatedChargesPaise),
        };
      })
    );
    const pending=await db.query("SELECT COUNT(*) as count FROM orders WHERE account_id=$1 AND status IN ('PENDING','TRIGGERED')",[req.user.accountId]);
    return { orders: enriched,hasPendingOrders:Number(pending.rows[0].count)>0 };
  });

  // 11B. Account-Scoped Idempotency Status Lookup (State 18: Safe Timeout Resolution without duplicate submission)
  app.get('/api/v1/orders/by-idempotency/:key', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const key = String((req.params as any)?.key || '').trim();
    if (!key || key.length > 128) {
      return reply.status(400).send({ error: 'Valid idempotency key is required.', code: 'ERR_INVALID_IDEMPOTENCY_KEY' });
    }
    const order = await repo.getOrderByAccountAndIdempotency(req.user.accountId, key);
    if (!order) {
      return { found: false, order: null };
    }
    const inst = activeProvider.getInstrumentById
      ? await activeProvider.getInstrumentById(order.globalInstrumentId)
      : undefined;
    return {
      found: true,
      order: {
        ...order,
        symbol: inst?.symbol || order.globalInstrumentId.split(':')[1] || order.globalInstrumentId,
        estimatedChargesINR: Money.toRupees(order.estimatedChargesPaise),
      },
    };
  });

  app.get('/api/v1/positions', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const positions = await repo.getPositions(req.user.accountId);
    const now = Date.now();
    const enriched = await Promise.all(
      positions.map(async (p) => {
        const inst = activeProvider.getInstrumentById
          ? await activeProvider.getInstrumentById(p.globalInstrumentId)
          : undefined;
        const quote = p.quantity !== 0 ? await activeProvider.getQuote(p.globalInstrumentId) : null;

        // Server-authoritative P&L: provider quote when available, otherwise the honest last
        // persisted price - never a fabricated one and never silently erased.
        const hasLiveQuote = Boolean(quote && Number(quote.ltp) > 0);
        const ltp = hasLiveQuote
          ? Number(quote!.ltp)
          : Number(p.currentPrice) > 0
            ? Number(p.currentPrice)
            : Number(p.averageEntryPrice);

        // Commodity contracts quote per unit but settle per contract multiplier. Mirror the
        // simulation engine's math exactly so the REST view and realized P&L never disagree.
        const pnlMultiplier =
          inst?.exchange === 'MCX' && inst?.priceQuoteMultiplier
            ? Number(inst.priceQuoteMultiplier) / (Number(inst.lotSize) || 1)
            : 1;

        const diff = p.quantity > 0 ? ltp - p.averageEntryPrice : p.averageEntryPrice - ltp;
        const unrealizedINR =
          p.quantity !== 0 ? Number((diff * pnlMultiplier * Math.abs(p.quantity)).toFixed(2)) : 0;

        const priceTimestamp = hasLiveQuote
          ? Number(quote!.providerTimestamp || quote!.receiveTimestamp) || null
          : null;
        const priceAgeMs = priceTimestamp ? Math.max(0, now - priceTimestamp) : null;
        const marketOpen = isIndianMarketOpen();
        const priceStale = priceTimestamp
          ? marketOpen
            ? priceAgeMs! > 15000
            : false
          : true;

        return {
          ...p,
          currentPrice: ltp,
          pnlMultiplier,
          symbol: inst?.symbol || p.globalInstrumentId.split(':')[1] || p.globalInstrumentId,
          instrumentName: inst?.name || p.globalInstrumentId,
          instrumentType: inst?.instrumentType || 'EQUITY_STOCK',
          exchange: inst?.exchange || p.globalInstrumentId.split(':')[0] || 'NSE',
          expiry: inst?.expiry,
          strikePrice: inst?.strikePrice,
          optionType: inst?.optionType,
          underlying: inst?.underlying,
          segment: inst?.segment,
          commodityCategory: inst?.commodityCategory,
          tradingUnit: inst?.tradingUnit,
          quotationUnit: inst?.quotationUnit,
          lotSize: inst?.lotSize || 1,
          tickSize: inst?.tickSize || 0.05,
          protectionVersion: p.protectionVersion || 1,
          realizedPnlINR: Money.toRupees(p.realizedPnlPaise),
          unrealizedPnlINR: unrealizedINR,
          priceSource: hasLiveQuote ? 'LIVE_PROVIDER' : 'LAST_KNOWN_PERSISTED',
          priceTimestamp,
          priceAgeMs,
          priceStale,
          pnlTimestamp: now,
        };
      })
    );

    const holdings = enriched.filter((p) => p.productType === 'DELIVERY' && p.quantity > 0);
    const activePositions = enriched.filter((p) => p.productType !== 'DELIVERY' && p.quantity !== 0);
    const closedPositions = enriched.filter((p) => p.quantity === 0);

    return {
      positions: enriched,
      holdings,
      activePositions,
      closedPositions,
    };
  });

  // 11C. Post-Execution Position TP/SL Add, Edit & Explicit Removal (Atomic, Idempotent, Race-Safe)
  const handleUpdatePositionProtection = async (req: any, reply: any) => {
    const positionId = String((req.params as any)?.positionId || '').trim();
    const accountId = req.user.accountId;
    const body = (req.body as {
      stopLossPrice?: number | null;
      targetPrice?: number | null;
      removeStopLoss?: boolean;
      removeTarget?: boolean;
      expectedVersion?: number;
      idempotencyKey?: string;
      source?: 'MANUAL_EDIT' | 'CHART_DRAG';
    }) || {};

    if (!positionId) {
      return reply.status(400).send({
        success: false,
        code: 'ERR_MISSING_POSITION_ID',
        error: 'Position ID is required to modify TP/SL protection.',
      });
    }

    const position = await repo.getPositionById(accountId, positionId);
    if (!position) {
      return reply.status(404).send({
        success: false,
        code: 'ERR_POSITION_NOT_FOUND',
        error: 'Position not found or does not belong to your account.',
      });
    }

    const resolvedInst = activeProvider.getInstrumentById
      ? await activeProvider.getInstrumentById(position.globalInstrumentId)
      : (await activeProvider.getInstruments()).find((i) => i.globalId === position.globalInstrumentId);
    const fb = parseFallbackInstrument(position.globalInstrumentId);
    const instrument: InstrumentMetadata = resolvedInst || {
      globalId: fb.globalId,
      provider: activeProvider.providerId as any,
      exchange: fb.exchange as any,
      token: position.globalInstrumentId.split(':')[2] || '0',
      symbol: fb.symbol,
      name: fb.symbol,
      instrumentType: fb.instrumentType as any,
      isTradable: true,
      lotSize: 1,
      tickSize: 0.05,
      isSimulatedFixture: false,
    };

    ensureEngineSubscription(instrument.globalId);
    const quote = await activeProvider.getQuote(instrument.globalId);
    if (!quote) {
      return reply.status(400).send({
        success: false,
        code: 'ERR_UNSUITABLE_MARKET_DATA',
        error: 'Live market quote is currently unavailable for this contract. Cannot verify TP/SL placement.',
      });
    }

    try {
      const result = await simEngine.updatePositionProtection(
        {
          accountId,
          positionId,
          stopLossPrice: body.stopLossPrice,
          targetPrice: body.targetPrice,
          removeStopLoss: body.removeStopLoss,
          removeTarget: body.removeTarget,
          expectedVersion: body.expectedVersion,
          idempotencyKey: body.idempotencyKey || `prot_${Date.now()}_${randomUUID().slice(0, 8)}`,
          source: body.source || 'MANUAL_EDIT',
        },
        instrument,
        quote
      );

      const pnlMultiplier =
        instrument.exchange === 'MCX' && instrument.priceQuoteMultiplier
          ? Number(instrument.priceQuoteMultiplier) / (Number(instrument.lotSize) || 1)
          : 1;
      const diff =
        result.position.quantity > 0
          ? quote.ltp - result.position.averageEntryPrice
          : result.position.averageEntryPrice - quote.ltp;
      const unrealizedINR =
        result.position.quantity !== 0
          ? Number((diff * pnlMultiplier * Math.abs(result.position.quantity)).toFixed(2))
          : 0;

      const enrichedPosition = {
        ...result.position,
        currentPrice: quote.ltp,
        pnlMultiplier,
        symbol: instrument.symbol,
        instrumentName: instrument.name,
        instrumentType: instrument.instrumentType,
        exchange: instrument.exchange,
        lotSize: instrument.lotSize || 1,
        tickSize: instrument.tickSize || 0.05,
        protectionVersion: result.position.protectionVersion || 1,
        realizedPnlINR: Money.toRupees(result.position.realizedPnlPaise),
        unrealizedPnlINR: unrealizedINR,
      };

      for (const client of wsClients) {
        if (client.accountId === accountId && client.ws.readyState === WebSocket.OPEN) {
          client.ws.send(
            JSON.stringify({
              type: 'POSITION_PROTECTION_UPDATED',
              accountId,
              positionId: result.position.id,
              position: enrichedPosition,
              audit: result.audit,
              serverTimestamp: Date.now(),
            })
          );
        }
      }

      return {
        success: true,
        position: enrichedPosition,
        attachedOrders: result.attachedOrders.map((o) => ({
          ...o,
          symbol: instrument.symbol,
          estimatedChargesINR: Money.toRupees(o.estimatedChargesPaise),
        })),
        audit: result.audit,
      };
    } catch (err: any) {
      const msg = String(err?.message || 'Failed to update position protection.');
      const code = msg.includes(':') ? msg.split(':')[0].trim() : 'ERR_PROTECTION_UPDATE_FAILED';
      const status =
        code === 'ERR_POSITION_NOT_FOUND'
          ? 404
          : code === 'ERR_POSITION_CLOSED' || code === 'ERR_PROTECTION_VERSION_CONFLICT'
            ? 409
            : 400;
      const latestPos = await repo.getPositionById(accountId, positionId);
      return reply.status(status).send({
        success: false,
        code,
        error: msg,
        currentPosition: latestPos
          ? {
              ...latestPos,
              protectionVersion: latestPos.protectionVersion || 1,
              realizedPnlINR: Money.toRupees(latestPos.realizedPnlPaise),
            }
          : null,
      });
    }
  };

  app.put('/api/v1/positions/:positionId/protection', { preHandler: [(app as any).authenticate, requireSupportedAppVersion] }, handleUpdatePositionProtection);
  app.post('/api/v1/positions/:positionId/protection', { preHandler: [(app as any).authenticate, requireSupportedAppVersion] }, handleUpdatePositionProtection);

  // 11D. Idempotency Status Lookup for Timed-Out Protection Modifications
  app.get('/api/v1/positions/protection-by-idempotency/:key', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const key = String((req.params as any)?.key || '').trim();
    if (!key || key.length > 128) {
      return reply.status(400).send({ error: 'Valid idempotency key is required.', code: 'ERR_INVALID_IDEMPOTENCY_KEY' });
    }
    const record = await repo.getProtectionRequestByIdempotency(req.user.accountId, key);
    if (!record) {
      return { found: false, result: null };
    }
    const currentPosition = await repo.getPositionById(req.user.accountId, record.positionId);
    return {
      found: true,
      result: record.response,
      currentPosition: currentPosition
        ? {
            ...currentPosition,
            protectionVersion: currentPosition.protectionVersion || 1,
            realizedPnlINR: Money.toRupees(currentPosition.realizedPnlPaise),
          }
        : null,
    };
  });

  // 11E. Position Protection Audit History
  app.get('/api/v1/positions/:positionId/protection-audit', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const positionId = String((req.params as any)?.positionId || '').trim();
    const pos = await repo.getPositionById(req.user.accountId, positionId);
    if (!pos) {
      return reply.status(404).send({ error: 'Position not found.', code: 'ERR_POSITION_NOT_FOUND' });
    }
    const audits = await repo.getProtectionAudit(req.user.accountId, positionId, 50);
    return {
      positionId,
      audits,
    };
  });

  // 12. Journal Endpoints: Notes, Tags, Analytics, and CSV Export
  app.post('/api/v1/journal/notes', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const body = req.body as { referenceId?: string; strategyTag?: string; notes?: string; screenshotUrl?: string };
    const accountId = req.user.accountId;

    const entryId = randomUUID();
    const now = Date.now();
    await db.query(
      `INSERT INTO journal_entries (id, account_id, reference_id, strategy_tag, notes, screenshot_url, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        entryId,
        accountId,
        body.referenceId ?? null,
        body.strategyTag ?? 'Untagged',
        body.notes ?? '',
        body.screenshotUrl ?? null,
        now,
      ]
    );

    return { success: true, journalEntryId: entryId };
  });

  app.get('/api/v1/journal/entries', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const accountId = req.user.accountId;
    const res = await db.query(
      `SELECT id, account_id as "accountId", reference_id as "referenceId", strategy_tag as "strategyTag", notes, screenshot_url as "screenshotUrl", created_at as "createdAt"
       FROM journal_entries WHERE account_id = $1 ORDER BY created_at DESC`,
      [accountId]
    );
    return { entries: res.rows };
  });

  app.get('/api/v1/journal/analytics', {preHandler:[(app as any).authenticate]}, async (req:any) => {
    const history=await readTradeHistory(db,req.user.accountId,{...req.query,from:Date.now()-3650*86400000,to:Date.now()+1});
    return {metrics:history.summary,methodology:history.methodology,legacyNote:history.legacyNote};
  });
  app.get('/api/v1/journal/export.csv', {preHandler:[(app as any).authenticate]}, async (req:any,reply) => {
    const rateKey = `export:${req.user.accountId}`;
    const rl = checkRateLimit(rateKey, 5, 60000, 300000);
    if (!rl.allowed) {
      reply.header('Retry-After', rl.retryAfterSec);
      return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
    }
    const q={...req.query,limit:100};const initial=await readTradeHistory(db,req.user.accountId,q);
    const cell=(x:any)=>'"'+String(x??'').replace(/"/g,'""')+'"';
    async function* rows(){
      yield 'SIMULATED PAPER-TRADING EDUCATIONAL PERFORMANCE EXPORT\n';
      yield 'IST period '+new Date(initial.from+19800000).toISOString().slice(0,10)+' through '+new Date(initial.to-1+19800000).toISOString().slice(0,10)+'; monetary values in integer paise; unavailable legacy fields are blank.\n';
      yield 'coverage,contract,side,quantity,entry_price,exit_price,entry_time_IST,exit_time_IST,gross_paise,charges_paise,net_paise,exit_order_id\n';
      const when=(t:any)=>t?new Date(Number(t)+19800000).toISOString().replace('T',' ').replace('Z',' IST'):'';
      let page=initial;
      while(true){for(const t of page.trades)yield [t.coverage,t.globalInstrumentId,t.side,t.quantity,t.entryPrice,t.exitPrice,when(t.entryTimestamp),when(t.exitTimestamp),t.grossPaise,t.chargesPaise,t.netPaise,t.exitOrderId].map(cell).join(',')+'\n';if(page.nextOffset===null)break;page=await readTradeHistory(db,req.user.accountId,{...q,offset:page.nextOffset});}
      page=initial;
      while(true){for(const t of page.legacyRealizations)yield [t.coverage,'','','','','','',when(t.exitTimestamp),t.grossPaise,'','',t.exitOrderId].map(cell).join(',')+'\n';if(page.nextLegacyOffset===null)break;page=await readTradeHistory(db,req.user.accountId,{...q,legacyOffset:page.nextLegacyOffset});}
    }
    reply.header('Content-Type','text/csv; charset=utf-8').header('Content-Disposition','attachment; filename="sikho-trade-history.csv"');return Readable.from(rows());
  });

  app.get('/api/v1/history', {preHandler:[(app as any).authenticate]}, async (req: any,reply) => {
    try { return await readTradeHistory(db,req.user.accountId,req.query); } catch(e:any){return reply.status(400).send({error:e.message});}
  });
  app.get('/api/v1/history/sessions', {preHandler:[(app as any).authenticate]}, async (req:any) => {
    const r=await db.query('SELECT id,started_at,ended_at,is_active FROM practice_sessions WHERE account_id=$1 ORDER BY started_at DESC',[req.user.accountId]);
    return {sessions:r.rows.map(x=>({id:x.id,startedAt:Number(x.started_at),endedAt:x.ended_at?Number(x.ended_at):null,isActive:x.is_active}))};
  });
  app.get('/api/v1/admin/retention/dry-run', {preHandler:[(app as any).authenticate]}, async (req:any) => {
    return await previewRetentionCleanup(db, { accountId: req.user.accountId });
  });
  app.post('/api/v1/admin/retention/cleanup', {preHandler:[(app as any).authenticate]}, async (req:any) => {
    return await executeRetentionCleanup(db, { accountId: req.user.accountId });
  });
  app.get('/api/v1/orders/page', {preHandler:[(app as any).authenticate]}, async (req:any,reply) => {
    try{
      const {from,to}=historyBounds(req.query);
      const limit=40;
      const offset=Math.max(0,Math.min(1000000,Math.floor(Number(req.query.offset)||0)));
      const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
      const params:any[]=[req.user.accountId,from,to];
      let filter = '';
      if (rawStatus === 'CANCELLED_REJECTED' || rawStatus === 'CANCELLED,REJECTED') {
        filter = " AND status IN ('CANCELLED', 'REJECTED')";
      } else if (['EXECUTED','PENDING','CANCELLED','REJECTED','TRIGGERED'].includes(rawStatus)) {
        params.push(rawStatus);
        filter = ` AND status=$${params.length}`;
      }
      const count=await db.query('SELECT COUNT(*) as count FROM orders WHERE account_id=$1 AND created_at >= $2 AND created_at < $3'+filter,params);
      const queryParams = [...params, limit, offset];
      const rows = await db.query(
        `SELECT * FROM orders WHERE account_id = $1 AND created_at >= $2 AND created_at < $3${filter} ORDER BY created_at DESC, id DESC LIMIT $${queryParams.length - 1} OFFSET $${queryParams.length}`,
        queryParams
      );
      const statuses=await db.query('SELECT status,COUNT(*) as count FROM orders WHERE account_id=$1 AND created_at >= $2 AND created_at < $3 GROUP BY status',[req.user.accountId,from,to]);
      return {
        counts: Object.fromEntries(statuses.rows.map(r=>[r.status,Number(r.count)])),
        orders: rows.rows.map((o:any)=>({
          id: o.id,
          globalInstrumentId: o.global_instrument_id,
          side: o.side,
          quantity: o.quantity,
          orderType: o.order_type,
          price: o.requested_price !== null && o.requested_price !== undefined ? Number(o.requested_price) : null,
          triggerPrice: o.trigger_price !== null && o.trigger_price !== undefined ? Number(o.trigger_price) : null,
          executedPrice: o.executed_price !== null && o.executed_price !== undefined ? Number(o.executed_price) : null,
          status: o.status,
          filledQuantity: o.status==='EXECUTED'?o.quantity:0,
          pendingQuantity: ['PENDING','TRIGGERED'].includes(o.status)?o.quantity:0,
          createdAt: Number(o.created_at),
          updatedAt: Number(o.updated_at),
          executedAt: o.executed_at?Number(o.executed_at):null,
          rejectionReason: o.rejection_reason,
          estimatedChargesPaise: o.estimated_charges_paise ? Number(o.estimated_charges_paise) : 0,
        })),
        nextOffset: offset+limit<Number(count.rows[0].count)?offset+limit:null,
        partialFillsSupported: false
      };
    }catch(e:any){return reply.status(400).send({error:e.message});}
  });
  app.get('/api/v1/history/orders/:id', {preHandler:[(app as any).authenticate]}, async (req:any,reply) => {
    const result=await db.query('SELECT * FROM orders WHERE account_id=$1 AND id=$2',[req.user.accountId,req.params.id]);
    const fill=await db.query('SELECT payload_json FROM execution_history WHERE account_id=$1 AND order_id=$2',[req.user.accountId,req.params.id]);
    if(!result.rows.length)return reply.status(404).send({error:'Order not found'});
    return {order:result.rows[0],fills:fill.rows.map(r=>JSON.parse(r.payload_json))};
  });
  // 13. Multi-Watchlists (with add/remove item support)
  app.get('/api/v1/watchlists', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const res = await db.query(
      'SELECT * FROM watchlists WHERE user_id = $1 ORDER BY created_at ASC',
      [req.user.userId]
    );
    const watchlists = await Promise.all(
      res.rows.map(async (r) => {
        const ids: string[] = JSON.parse(r.instruments_json || '[]');
        const hydrated = await Promise.all(
          ids.map(async (gid) => {
            const inst = activeProvider.getInstrumentById
              ? await activeProvider.getInstrumentById(gid)
              : undefined;
            const quote = await activeProvider.getQuote(gid);
            return inst ? { ...inst, latestQuote: quote } : { globalId: gid, symbol: gid, latestQuote: quote };
          })
        );
        return {
          id: r.id,
          name: r.name,
          instruments: ids,
          hydratedInstruments: hydrated,
          isDefault: r.is_default,
        };
      })
    );
    return { watchlists };
  });

  app.post('/api/v1/watchlists', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const body = req.body as { id?: string; name: string; instruments?: string[] };
    const userId = req.user.userId;

    if (body.id) {
      const updated=await db.query(
        'UPDATE watchlists SET name = $1, instruments_json = $2 WHERE id = $3 AND user_id = $4',
        [body.name, JSON.stringify(body.instruments || []), body.id, userId]
      );
      if(!updated.rowCount)return reply.status(404).send({error:'Watchlist not found'});
      return { success: true, watchlistId: body.id };
    }

    const tier = await billingService.getAccountTier(userId);
    const existing = await db.query('SELECT COUNT(*) as count FROM watchlists WHERE user_id = $1', [userId]);
    const count = parseInt(existing.rows[0].count, 10);

    const maxWatchlists = resolveAccessPolicy(tier).fullFeatureAccess ? 10 : 1;
    if (count >= maxWatchlists) {
      return reply.status(403).send({
        error: `Watchlist limit reached (${maxWatchlists} allowed for ${tier} tier). Upgrade to Pro for additional watchlists.`,
      });
    }

    const id = randomUUID();
    await db.query(
      `INSERT INTO watchlists (id, user_id, name, instruments_json, is_default, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, userId, body.name, JSON.stringify(body.instruments || []), count === 0, Date.now()]
    );

    return { success: true, watchlistId: id };
  });

  // 14. Monetization & Ads Endpoints
  app.get('/api/v1/billing/plans', async () => {
    return { plans: billingService.getPlans() };
  });

  app.post('/api/v1/billing/verify-purchase', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const body = req.body as { productId?: string; planId?: string; purchaseToken: string };
    const productId = body.productId || body.planId || 'plan_month_100';
    const res = await billingService.verifyPurchaseToken(req.user.userId, productId, body.purchaseToken);
    if (!res.success) {
      const statusCode = res.code === 'CONFIGURATION_REQUIRED' ? 503 : 400;
      return reply.status(statusCode).send(res);
    }
    await notifyActiveUserWebSocketsTierChanged(req.user.userId);
    return res;
  });

  // 14B. Narrowly Scoped Owner-Admin Complimentary Grant Endpoints (Protected by ADMIN_GRANT_SECRET)
  const verifyAdminSecret = (req: any, reply: any): boolean => {
    const configuredSecret = (process.env.ADMIN_GRANT_SECRET || '').trim();
    const headerSecret = String(req.headers['x-admin-secret'] || '').trim();
    if (!configuredSecret || configuredSecret.length < 16) {
      reply.status(403).send({
        error: 'Admin entitlement endpoints are disabled because ADMIN_GRANT_SECRET is not configured.',
        code: 'ERR_ADMIN_NOT_CONFIGURED',
      });
      return false;
    }
    const bufA = Buffer.from(configuredSecret, 'utf8');
    const bufB = Buffer.from(headerSecret, 'utf8');
    if (bufA.length !== bufB.length || !timingSafeEqual(bufA, bufB)) {
      reply.status(403).send({
        error: 'Forbidden: Invalid administrative credentials.',
        code: 'ERR_ADMIN_UNAUTHORIZED',
      });
      return false;
    }
    return true;
  };

  app.post('/api/v1/admin/entitlements/grant', async (req: any, reply) => {
    if (!verifyAdminSecret(req, reply)) return;
    const body = (req.body as {
      userId?: string;
      email?: string;
      reason?: string;
      grantedBy?: string;
      expiresAt?: number | null;
    }) || {};
    const res = await billingService.grantComplimentaryPro({
      userId: body.userId,
      email: body.email || '',
      reason: body.reason || '',
      grantedBy: body.grantedBy || 'OWNER_ADMIN',
      expiresAt: body.expiresAt ?? null,
    });
    if (!res.success) {
      const code = res.code === 'ERR_USER_NOT_FOUND' ? 404 : 400;
      return reply.status(code).send(res);
    }
    if (res.grant?.userId) {
      await notifyActiveUserWebSocketsTierChanged(res.grant.userId);
    }
    return res;
  });

  app.post('/api/v1/admin/entitlements/revoke', async (req: any, reply) => {
    if (!verifyAdminSecret(req, reply)) return;
    const body = (req.body as {
      userId?: string;
      email?: string;
      reason?: string;
      revokedBy?: string;
    }) || {};
    const res = await billingService.revokeComplimentaryPro({
      userId: body.userId,
      email: body.email,
      reason: body.reason || 'Revoked by owner administrator',
      revokedBy: body.revokedBy || 'OWNER_ADMIN',
    });
    if (!res.success) {
      return reply.status(404).send(res);
    }
    if (res.userId) {
      await notifyActiveUserWebSocketsTierChanged(res.userId);
    }
    return res;
  });

  app.get('/api/v1/admin/entitlements', async (req: any, reply) => {
    if (!verifyAdminSecret(req, reply)) return;
    const grants = await billingService.listComplimentaryGrants();
    return { grants };
  });

  app.get('/api/v1/billing/status', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const status = await billingService.getSubscriptionStatus(req.user.userId);
    return status;
  });

  app.post('/api/v1/billing/restore-purchases', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const status = await billingService.getSubscriptionStatus(req.user.userId);
    return {
      success: true,
      restored: status.tier === 'PRO',
      status,
    };
  });

  app.post('/api/v1/ads/app-open/opportunity', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const tier = await billingService.getAccountTier(req.user.userId);
    const opp = adsCoordinator.reserveAppOpenOpportunity(req.user.userId, tier);
    return opp;
  });

  app.post('/api/v1/ads/app-open/impression', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const body = req.body as { opportunityToken: string };
    const recorded = adsCoordinator.confirmImpression(body.opportunityToken);
    return { recorded };
  });

  // 14B2. Version Policy & Push Notification Release Management
  app.get('/api/v1/app/version-policy', async (_req, reply) => {
    reply.header('Cache-Control', 'public, max-age=15');
    const policy = await getVersionPolicy(db);
    return policy;
  });

  app.put('/api/v1/admin/app/version-policy', async (req: any, reply) => {
    if (!verifyAdminSecret(req, reply)) return reply;
    const body = req.body || {};
    const updated = await updateVersionPolicy(db, body);
    return { success: true, policy: updated };
  });

  app.post('/api/v1/devices/register', async (req: any, reply) => {
    const body = (req.body as { token?: string; platform?: string; appVersionCode?: number }) || {};
    if (!body.token || typeof body.token !== 'string') {
      return reply.status(400).send({ error: 'Device token is required', code: 'ERR_INVALID_TOKEN' });
    }
    let userId: string | null = null;
    const rawAuth = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (rawAuth) {
      try {
        const decoded: any = (app as any).jwt.verify(rawAuth);
        if (decoded?.userId) userId = decoded.userId;
      } catch {}
    }
    try {
      const reg = await registerDeviceInstallation(db, {
        token: body.token,
        userId,
        platform: body.platform,
        appVersionCode: body.appVersionCode,
      });
      return { success: true, installationId: reg.id };
    } catch (err: any) {
      return reply.status(400).send({ error: err.message, code: 'ERR_REGISTRATION_FAILED' });
    }
  });

  app.post('/api/v1/admin/notifications/release-announcement', async (req: any, reply) => {
    if (!verifyAdminSecret(req, reply)) return reply;
    const body = (req.body as {
      title?: string;
      message?: string;
      targetVersionCode?: number;
      dryRun?: boolean;
      testToken?: string;
    }) || {};
    const res = await dispatchReleaseAnnouncement(db, body);
    return res;
  });

  // 14C. Ownership-Verified Permanent Account & Associated-Data Deletion
  const disconnectDeletedUserWebSockets = async (userId: string) => {
    for (const client of Array.from(wsClients)) {
      if (client.userId === userId) {
        try {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(
              JSON.stringify({
                type: 'ACCOUNT_DELETED',
                code: 'ERR_ACCOUNT_DELETED',
                error: 'Your Sikho Trading account has been permanently deleted.',
              })
            );
            client.ws.close(4401, 'Account deleted');
          }
        } catch {}
        wsClients.delete(client);
      }
    }
    await releaseUnusedEngineSubscriptions().catch(() => {});
  };

  const handleSelfServiceAccountDelete = async (req: any, reply: any) => {
    const userId = req.user?.userId;
    if (!userId) {
      return reply.status(401).send({ error: 'Unauthorized', code: 'ERR_SESSION_EXPIRED' });
    }
    const rateKey = `delete-account:${userId}`;
    const rl = checkRateLimit(rateKey, 5, 60000, 300000);
    if (!rl.allowed) {
      reply.header('Retry-After', rl.retryAfterSec);
      return reply.status(429).send({
        error: rl.error,
        code: 'ERR_RATE_LIMIT_EXCEEDED',
        retryAfter: rl.retryAfterSec,
      });
    }

    const body = (req.body as {
      password?: string;
      confirmEmail?: string;
      confirmPhrase?: string;
    }) || {};

    try {
      await repo.verifyUserOwnershipForDeletion(userId, {
        password: body.password,
        confirmEmail: body.confirmEmail,
        confirmPhrase: body.confirmPhrase,
      });
      // Broker credentials must be withdrawn BEFORE the rows are deleted: the row is the only
      // handle we have on the user's access token, so revoking afterwards would be impossible.
      // Both steps are best-effort; a broker outage must not block a legally-required deletion.
      if (brokerRuntime) {
        await brokerRuntime.feedManager.closeSession(userId, 'CLOSED').catch(() => {
          /* in-memory only */
        });
        try {
          const active = await brokerRuntime.repository.revokeAllForUser(userId);
          for (const row of active) {
            try {
              const token = brokerRuntime.vault.decrypt({
                ciphertextB64: row.encryptedAccessToken,
                ivB64: row.iv,
                authTagB64: row.authTag,
                keyVersion: row.keyVersion,
              });
              const provider = brokerRuntime.providers.get(row.broker);
              if (provider) await provider.revoke(token).catch(() => false);
            } catch {
              // Undecryptable or already-invalid token: nothing to revoke at the broker.
            }
          }
        } catch {
          // Continue with deletion regardless.
        }
      }

      const result = await repo.deleteUserAndAssociatedData(
        userId,
        'IN_APP_SELF_SERVICE',
        'In-app ownership-verified user account deletion'
      );
      simEngine.purgeAccountState(result.deletedAccountIds);
      if (brokerRuntime) {
        await brokerRuntime.repository.deleteAllForUser(userId).catch(() => 0);
      }
      await disconnectDeletedUserWebSockets(userId);
      resetRateLimit(rateKey);
      return {
        success: true,
        deletedUserId: result.deletedUserId,
        deletedAt: result.deletedAt,
        message: 'Your Sikho Trading account and all associated paper-trading records have been permanently deleted.',
      };
    } catch (err: any) {
      const msg = String(err?.message || 'Account deletion failed.');
      const code = msg.includes(':') ? msg.split(':')[0] : 'ERR_ACCOUNT_DELETE_FAILED';
      const status =
        code === 'ERR_INVALID_CREDENTIALS'
          ? 401
          : code === 'ERR_USER_NOT_FOUND'
          ? 404
          : 400;
      return reply.status(status).send({
        success: false,
        code,
        error: msg,
      });
    }
  };

  app.post('/api/v1/account/delete', { preHandler: [(app as any).authenticate] }, handleSelfServiceAccountDelete);
  app.delete('/api/v1/account', { preHandler: [(app as any).authenticate] }, handleSelfServiceAccountDelete);

  // Authorized owner-admin account deletion endpoint for verified external email deletion requests
  app.post('/api/v1/admin/users/delete', async (req: any, reply) => {
    if (!verifyAdminSecret(req, reply)) return;
    const body = (req.body as {
      userId?: string;
      email?: string;
      reason?: string;
      confirmPhrase?: string;
    }) || {};
    if (String(body.confirmPhrase || '').trim().toUpperCase() !== 'DELETE') {
      return reply.status(400).send({
        success: false,
        code: 'ERR_CONFIRMATION_REQUIRED',
        error: 'confirmPhrase must be "DELETE".',
      });
    }
    let targetUser = body.userId ? await repo.getUserById(body.userId) : null;
    if (!targetUser && body.email) {
      targetUser = await repo.getUserByEmail(body.email);
    }
    if (!targetUser) {
      return reply.status(404).send({
        success: false,
        code: 'ERR_USER_NOT_FOUND',
        error: 'Target user not found.',
      });
    }
    try {
      const result = await repo.deleteUserAndAssociatedData(
        targetUser.id,
        'OWNER_ADMIN_VERIFIED',
        body.reason || 'Verified external deletion request via support@sikhotrading.in'
      );
      simEngine.purgeAccountState(result.deletedAccountIds);
      await disconnectDeletedUserWebSockets(targetUser.id);
      return {
        success: true,
        deletedUserId: result.deletedUserId,
        deletedAt: result.deletedAt,
      };
    } catch (err: any) {
      return reply.status(400).send({
        success: false,
        code: 'ERR_ACCOUNT_DELETE_FAILED',
        error: err?.message || 'Account deletion failed.',
      });
    }
  });

  // 15. WebSocket Real-time Channel (with token-based client ownership, origin & entitlement gating)
  app.get(
    '/ws',
    {
      websocket: true,
      preValidation: async (req: any, reply: any) => {
        const origin = typeof req.headers?.origin === 'string' ? req.headers.origin : undefined;
        if (!isAllowedRequestOrigin(origin, effectiveCorsNodeEnv, process.env.CORS_ORIGIN)) {
          return reply.status(403).send({
            error: 'Origin not allowed for WebSocket connection.',
            code: 'ERR_ORIGIN_NOT_ALLOWED',
          });
        }
      },
    },
    (connection: any) => {
    const ws = (connection.socket || connection) as WebSocket;
    const clientState: {
      ws: WebSocket;
      userId?: string;
      tier: UserTier;
      subscriptions: Set<string>;
      msgCount: number;
      msgWindowResetAt: number;
      authTimer: NodeJS.Timeout | null;
    } = {
      ws,
      tier: 'FREE',
      subscriptions: new Set<string>(),
      msgCount: 0,
      msgWindowResetAt: Date.now() + 1000,
      authTimer: null,
    };
    wsClients.add(clientState as any);

    // Auth timeout: unauthenticated connections are disconnected after 30 seconds
    clientState.authTimer = setTimeout(() => {
      if (!clientState.userId && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'AUTH_TIMEOUT', error: 'Authentication timeout. Please authenticate within 30 seconds.' }));
          ws.close(4401, 'Authentication timeout');
        } catch {}
      }
    }, 30000);
    if (typeof clientState.authTimer.unref === 'function') clientState.authTimer.unref();

    for (const inst of instruments) {
      if (isFreeTierAllowedInstrument(inst)) {
        clientState.subscriptions.add(inst.globalId);
      }
    }

    // Serialize messages per socket so AUTH always finishes before subsequent SUBSCRIBE messages
    let messageQueue: Promise<void> = Promise.resolve();

    const processClientMessage = async (raw: any) => {
      try {
        const rawBuf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (rawBuf.length > 65536) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ERROR', code: 'ERR_PAYLOAD_TOO_LARGE', error: 'Message payload too large (max 64KB).' }));
          }
          return;
        }

        const now = Date.now();
        if (now > clientState.msgWindowResetAt) {
          clientState.msgCount = 1;
          clientState.msgWindowResetAt = now + 1000;
        } else {
          clientState.msgCount++;
          if (clientState.msgCount > 50) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'ERROR', code: 'ERR_WS_RATE_LIMIT', error: 'Message rate limit exceeded. Max 50 messages per second.' }));
            }
            return;
          }
        }

        const msg = JSON.parse(raw.toString());
        const actionType = (msg.action || msg.type || '').toUpperCase();

        if (actionType === 'AUTH' && msg.token) {
          if (clientState.authTimer) {
            clearTimeout(clientState.authTimer);
            clientState.authTimer = null;
          }
          const runAuth = async () => {
            try {
              const decoded = (app as any).jwt?.verify(msg.token);
              if (decoded && decoded.userId) {
                if (await repo.isUserDeleted(decoded.userId)) {
                  if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'AUTH_ERROR', code: 'ERR_ACCOUNT_DELETED', error: 'Account has been permanently deleted.' }));
                  }
                  return;
                }
                clientState.userId = decoded.userId;
                clientTokens.set(ws, msg.token);
                try {
                  clientState.tier = await billingService.getAccountTier(decoded.userId);
                } catch {
                  clientState.tier = 'FREE';
                }
                // Auto-subscribe client to their open positions & pending orders so live P&L and fills stream even when chart is closed
                let accountId = decoded.accountId;
                try {
                  if (!accountId) accountId = (await repo.provisionInitialAccount(decoded.userId))?.id;
                } catch { }
                (clientState as any).accountId = accountId;
                if (accountId) {
                  try {
                    const userPositions = await repo.getPositions(accountId);
                    for (const pos of userPositions) {
                      if (pos.quantity !== 0) {
                        clientState.subscriptions.add(pos.globalInstrumentId);
                        ensureEngineSubscription(pos.globalInstrumentId);
                        activeProvider
                          .getQuote(pos.globalInstrumentId)
                          .then((snap) => {
                            if (snap && ws.readyState === WebSocket.OPEN && clientState.subscriptions.has(pos.globalInstrumentId)) {
                              ws.send(JSON.stringify({ type: 'QUOTE_TICK', data: snap, isSnapshot: true }));
                              wsTicksEmitted += 1;
                              lastWsEmitTime = Date.now();
                            }
                          })
                          .catch(() => {});
                      }
                    }
                  } catch { }
                }
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(
                    JSON.stringify({
                      type: 'AUTH_SUCCESS',
                      access: resolveAccessPolicy(clientState.tier, true),
                      tier: clientState.tier,
                      serverTimestamp: Date.now(),
                    })
                  );
                }
              }
            } catch {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'AUTH_ERROR', error: 'Invalid token' }));
              }
            }
          };
          (clientState as any).authPromise = runAuth();
          await (clientState as any).authPromise;
        } else if (actionType === 'SUBSCRIBE' && Array.isArray(msg.symbols)) {
          if ((clientState as any).authPromise) {
            try { await (clientState as any).authPromise; } catch { }
          }
          if (clientState.subscriptions.size + msg.symbols.length > 150) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'ERROR', code: 'ERR_SUBSCRIPTION_CAP', error: 'Subscription cap exceeded (maximum 150 symbols per connection).' }));
            }
            return;
          }
          if (clientState.userId) {
            try {
              clientState.tier = await billingService.getAccountTier(clientState.userId);
            } catch { }
          }
          for (const s of msg.symbols) {
            if (!s || typeof s !== 'string') continue;
            const resolvedInst = activeProvider.getInstrumentById
              ? await activeProvider.getInstrumentById(s)
              : undefined;
            const inst =
              resolvedInst ||
              instruments.find((i) => i.globalId === s || i.symbol === s) ||
              parseFallbackInstrument(s);

            if (!resolveAccessPolicy(clientState.tier,Boolean(clientState.userId)).fullFeatureAccess && !isFreeTierAllowedInstrument(inst) && !(clientState.userId && await canViewExposure({headers:{authorization:'Bearer '+(msg.token || clientTokens.get(ws))}},inst.globalId))) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'RESTRICTED_ACCESS', symbol: s, error: 'UPGRADE_REQUIRED' }));
              }
              continue;
            }
            const canonicalId = inst.globalId || s;
            // Reserve capacity for engine feeds needed by newly placed orders/open exposure.
            if (activeProvider.providerId === 'UPSTOX' && !engineSubscribedIds.has(canonicalId) && engineSubscribedIds.size >= 1950) {
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'QUOTE_SUBSCRIPTION_LIMIT', symbol: canonicalId, code: 'ERR_MARKET_DATA_CAPACITY' }));
              continue;
            }
            clientState.subscriptions.add(s);
            clientState.subscriptions.add(canonicalId);
            ensureEngineSubscription(canonicalId);
            if(Array.isArray(msg.prioritySymbols)&&msg.prioritySymbols.includes(s))(activeProvider as any).prioritize?.(canonicalId);

            if (clientState.userId && brokerRuntime?.feedManager.hasLiveSession(clientState.userId)) {
              brokerRuntime.feedManager.subscribe(clientState.userId, [canonicalId]).catch(() => {});
              const userSnap = brokerRuntime.feedManager.getQuote(clientState.userId, canonicalId);
              if (userSnap && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'QUOTE_TICK', data: userSnap, isSnapshot: true, dataSource: 'LIVE_BROKER' }));
                wsTicksEmitted += 1;
                lastWsEmitTime = Date.now();
              }
              continue;
            }

            // Immediately emit initial quote snapshot + forming candle snapshot so active charts & watchlists reconcile after reconnect
            const cachedForming = formingTracker.snapshot(canonicalId);
            if (cachedForming && ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'FORMING_CANDLE_SNAPSHOT',
                  globalId: canonicalId,
                  candles: cachedForming,
                  priceEventTimestamp:formingTracker.lastPriceEventTimestamp(canonicalId),
                  serverTimestamp: Date.now(),
                })
              );
            }
            activeProvider
              .getQuote(canonicalId)
              .then((snap) => {
                if (snap && ws.readyState === WebSocket.OPEN && clientState.subscriptions.has(canonicalId)) {
                  ws.send(JSON.stringify({ type: 'QUOTE_TICK', data: snap, isSnapshot:true }));
                  wsTicksEmitted += 1;
                  lastWsEmitTime = Date.now();
                }
              })
              .catch(() => { });
          }
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'SUBSCRIBED', symbols: Array.from(clientState.subscriptions) }));
          }
        } else if (actionType === 'UNSUBSCRIBE' && Array.isArray(msg.symbols)) {
          const unsubCanonical: string[] = [];
          for (const s of msg.symbols) {
            if (!s || typeof s !== 'string') continue;
            clientState.subscriptions.delete(s);
            const inst = activeProvider.getInstrumentById ? await activeProvider.getInstrumentById(s) : undefined;
            if (inst) {
              clientState.subscriptions.delete(inst.globalId);
              unsubCanonical.push(inst.globalId);
            } else {
              unsubCanonical.push(s);
            }
          }
          if (clientState.userId && brokerRuntime?.feedManager.hasLiveSession(clientState.userId) && unsubCanonical.length > 0) {
            brokerRuntime.feedManager.unsubscribe(clientState.userId, unsubCanonical).catch(() => {});
          }
          await releaseUnusedEngineSubscriptions();
        }
      } catch {
        // ignore malformed message
      }
    };

    ws.on('message', (raw: any) => {
      messageQueue = messageQueue.then(() => processClientMessage(raw)).catch(() => { });
    });

    // Heartbeat: mobile networks silently drop idle sockets. Without a keepalive the client only
    // notices a dead feed when it next tries to send, which surfaces as "quotes only appear after
    // tapping/reopening". Pinging also lets the server reap half-open sockets.
    let lastPongAt = Date.now();
    ws.on('pong', () => {
      lastPongAt = Date.now();
    });
    const heartbeat = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastPongAt > WS_HEARTBEAT_INTERVAL_MS * 3) {
        try {
          ws.terminate();
        } catch { }
        return;
      }
      try {
        ws.ping();
      } catch { }
    }, WS_HEARTBEAT_INTERVAL_MS);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    ws.on('close', () => {
      clearInterval(heartbeat);
      if (clientState.authTimer) {
        clearTimeout(clientState.authTimer);
        clientState.authTimer = null;
      }
      wsClients.delete(clientState as any);
      releaseUnusedEngineSubscriptions().catch(() => {});
    });
  });

  return { app, provider: activeProvider, accountEngine, simEngine, repo, db, billingService, brokerRuntime };
}

// Start standalone server if invoked directly
if (process.argv[1]?.endsWith('server.js') || process.argv[1]?.endsWith('server.ts')) {
  buildServer().then(({ app, db }) => {
    startRetentionCron(db);
    app.listen({ port: config.port, host: config.host }, (err, address) => {
      if (err) {
        console.error(err);
        process.exit(1);
      }
      console.log(`[Backend] Paper-Trading Gateway running on ${address}`);
      console.log(`[Backend] Security Air-Gap Active: Broker trading endpoints locked.`);
    });
  });
}
