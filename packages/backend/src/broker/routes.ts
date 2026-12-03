import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  config,
  isPartnerLoginAllowedForUser,
  isPlaceholderCredential,
  type BrokerCredentials,
  type BrokerId,
} from '../config.js';
import { AngelOneProvider, NotImplementedError } from './angelone-provider.js';
import { CALLBACK_PAGE_HEADERS, renderBrokerCallbackPage } from './callback-page.js';
import type { BrokerRuntime } from './index.js';
import { brokerIdToSource, normalizeCandleToMarketRecord, normalizeTickToMarketRecord } from './normalized-market-data.js';
import { redactBrokerError } from './redact.js';
import type { BrokerSession } from './types.js';
import { computeNextUpstoxExpiryMs } from './upstox-provider.js';

/**
 * Broker connection routes. Registered ONLY when BROKER_CONNECT_ENABLED=true; when the flag is
 * false the paths do not exist at all rather than existing and returning 404-with-a-message.
 *
 * Every route is authenticated. No client secret, token, authorization code or PKCE verifier is
 * ever included in a response body or a redirect URL.
 */

type AuthedRequest = { user: { userId: string; email?: string }; ip: string; headers: Record<string, any> };

const BROKER_IDS: BrokerId[] = ['FYERS', 'UPSTOX', 'ANGELONE'];

export interface RateLimiter {
  (key: string, limit: number, windowMs: number, blockMs?: number): {
    allowed: boolean;
    retryAfterSec?: number;
    error?: string;
  };
}

function parseBroker(raw: unknown): BrokerId | null {
  const value = String(raw || '').toUpperCase();
  return (BROKER_IDS as string[]).includes(value) ? (value as BrokerId) : null;
}

/**
 * Only http/https/known app schemes may be redirected to. `new URL()` alone is not enough: it
 * happily parses `javascript:alert(1)`, and an open redirect to an arbitrary host would turn the
 * OAuth callback into a phishing vector.
 */
const ALLOWED_REDIRECT_PROTOCOLS = new Set([
  'https:',
  'http:',
  'sikhotrading:',
  'com.indianpapertrading:',
]);

export function isSafeDeeplink(base: string | undefined): boolean {
  if (!base) return false;
  try {
    const url = new URL(base);
    return ALLOWED_REDIRECT_PROTOCOLS.has(url.protocol.toLowerCase());
  } catch {
    return false;
  }
}

const FALLBACK_DEEPLINK = 'sikhotrading://broker-callback';
const DEFAULT_PUBLIC_API_BASE = 'https://sikho-trading-api.onrender.com';

export function resolveBrokerRedirectUri(broker: BrokerId): string {
  const key = broker === 'FYERS' ? 'fyers' : broker === 'ANGELONE' ? 'angelone' : 'upstox';
  const configured = config.broker[key]?.redirectUri?.trim();
  if (configured) return configured;
  return `${DEFAULT_PUBLIC_API_BASE}/api/v1/broker/${broker.toLowerCase()}/callback`;
}

export function maskClientId(clientId: string): string {
  const s = (clientId || '').trim();
  if (s.length <= 6) return '****';
  return `${s.slice(0, 4)}****${s.slice(-3)}`;
}

function validateByoCredentials(rawId: unknown, rawSecret: unknown): { clientId: string; clientSecret: string } | { error: string } {
  const clientId = typeof rawId === 'string' ? rawId.trim() : '';
  const clientSecret = typeof rawSecret === 'string' ? rawSecret.trim() : '';
  if (!clientId || clientId.length < 6 || clientId.length > 128 || /\s/.test(clientId)) {
    return { error: 'Invalid API Key (clientId). Must be 6–128 non-whitespace characters.' };
  }
  if (!clientSecret || clientSecret.length < 6 || clientSecret.length > 256 || /\s/.test(clientSecret)) {
    return { error: 'Invalid API Secret (clientSecret). Must be 6–256 non-whitespace characters.' };
  }
  return { clientId, clientSecret };
}

function buildAppRedirect(status: 'success' | 'error', broker: BrokerId, reason?: string): string {
  const configured = (config.broker.appDeeplinkBase || '').trim();
  // Anything that is not a known-safe scheme is discarded rather than used, so a misconfigured
  // APP_DEEPLINK_BASE cannot become an open redirect.
  const base = isSafeDeeplink(configured) ? configured : FALLBACK_DEEPLINK;
  try {
    const url = new URL(base);
    url.searchParams.set('broker', broker.toLowerCase());
    url.searchParams.set('status', status);
    if (reason) url.searchParams.set('reason', reason);
    // Strip any credentials an operator might have pasted into the base URL.
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return `${FALLBACK_DEEPLINK}?broker=${broker.toLowerCase()}&status=${status}${
      reason ? `&reason=${encodeURIComponent(reason)}` : ''
    }`;
  }
}

export interface RegisterBrokerRoutesOptions {
  checkRateLimit: RateLimiter;
}

export function registerBrokerRoutes(
  app: FastifyInstance,
  runtime: BrokerRuntime,
  options: RegisterBrokerRoutesOptions
): void {
  const { repository, vault, feedManager, providers, enabledBrokers } = runtime;
  const byoEnabledBrokers = runtime.byoEnabledBrokers ?? enabledBrokers;
  const partnerEnabledBrokers = runtime.partnerEnabledBrokers ?? enabledBrokers;

  /** Rejects brokers that are not flag-enabled AND usable. */
  const resolveProvider = (reply: any, rawBroker: unknown): BrokerId | null => {
    const broker = parseBroker(rawBroker);
    if (!broker) {
      reply.status(400).send({ error: 'Unknown broker. Supported: fyers, upstox, angelone.', code: 'ERR_UNKNOWN_BROKER' });
      return null;
    }
    if (!enabledBrokers.includes(broker)) {
      reply.status(503).send({
        error: `${broker} is not enabled on this deployment.`,
        code: 'ERR_BROKER_DISABLED',
        enabledBrokers,
      });
      return null;
    }
    return broker;
  };

  // ----- 1A. BYO (Own API Key) Registration, Auth URL & Removal --------------------------------
  app.post(
    '/api/v1/broker/:broker/byo/register',
    { preHandler: [(app as any).authenticate] },
    async (req: any, reply) => {
      const authed = req as AuthedRequest;
      const rl = options.checkRateLimit(`broker:byo-register:${authed.user.userId}`, 10, 60000, 60000);
      if (!rl.allowed) {
        reply.header('Retry-After', rl.retryAfterSec);
        return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
      }

      if (!config.broker.byoKeyEnabled) {
        return reply.status(403).send({ error: 'Own API key mode is disabled on this deployment.', code: 'ERR_BYO_DISABLED' });
      }

      const broker = parseBroker(req.params?.broker);
      if (!broker) {
        return reply.status(400).send({ error: 'Unknown broker. Supported: fyers, upstox, angelone.', code: 'ERR_UNKNOWN_BROKER' });
      }
      if (!byoEnabledBrokers.includes(broker)) {
        return reply.status(503).send({ error: `${broker} is not enabled for Own API key mode.`, code: 'ERR_BROKER_DISABLED' });
      }

      const body = (req.body || {}) as { clientId?: unknown; clientSecret?: unknown };
      const validated = validateByoCredentials(body.clientId, body.clientSecret);
      if ('error' in validated) {
        return reply.status(400).send({ error: validated.error, code: 'ERR_INVALID_BYO_CREDENTIALS' });
      }

      const sealedId = vault.encrypt(validated.clientId);
      const sealedSecret = vault.encrypt(validated.clientSecret);
      await repository.upsertUserApp({
        userId: authed.user.userId,
        broker,
        encryptedClientId: sealedId.ciphertextB64,
        clientIdIv: sealedId.ivB64,
        clientIdTag: sealedId.authTagB64,
        encryptedClientSecret: sealedSecret.ciphertextB64,
        clientSecretIv: sealedSecret.ivB64,
        clientSecretTag: sealedSecret.authTagB64,
        keyVersion: sealedSecret.keyVersion,
      });

      return {
        registered: true,
        broker,
        clientIdMasked: maskClientId(validated.clientId),
        redirectUri: resolveBrokerRedirectUri(broker),
        readOnly: true,
      };
    }
  );

  app.post(
    '/api/v1/broker/:broker/byo/connect-url',
    { preHandler: [(app as any).authenticate] },
    async (req: any, reply) => {
      const authed = req as AuthedRequest;
      const rl = options.checkRateLimit(`broker:byo-connect:${authed.user.userId}`, 10, 60000, 60000);
      if (!rl.allowed) {
        reply.header('Retry-After', rl.retryAfterSec);
        return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
      }

      if (!config.broker.byoKeyEnabled) {
        return reply.status(403).send({ error: 'Own API key mode is disabled on this deployment.', code: 'ERR_BYO_DISABLED' });
      }

      const broker = parseBroker(req.params?.broker);
      if (!broker) {
        return reply.status(400).send({ error: 'Unknown broker. Supported: fyers, upstox, angelone.', code: 'ERR_UNKNOWN_BROKER' });
      }
      if (!byoEnabledBrokers.includes(broker)) {
        return reply.status(503).send({ error: `${broker} is not enabled for Own API key mode.`, code: 'ERR_BROKER_DISABLED' });
      }

      const userApp = await repository.findActiveUserApp(authed.user.userId, broker);
      if (!userApp) {
        return reply.status(404).send({
          error: 'No saved API key for this broker. Register your API key and secret first.',
          code: 'ERR_BYO_APP_NOT_FOUND',
        });
      }

      let clientId: string;
      try {
        clientId = vault.decrypt({
          ciphertextB64: userApp.encryptedClientId,
          ivB64: userApp.clientIdIv,
          authTagB64: userApp.clientIdTag,
          keyVersion: userApp.keyVersion,
        });
      } catch (err) {
        const safe = redactBrokerError(err);
        req.log?.error?.(`[broker] byo client_id decrypt failed ${JSON.stringify(safe)}`);
        return reply.status(409).send({ error: 'Saved API key could not be read. Re-enter your API key.', code: 'ERR_BYO_UNREADABLE' });
      }

      const provider = providers.get(broker)!;
      const state = randomBytes(32).toString('base64url');
      const redirectUri = resolveBrokerRedirectUri(broker);

      try {
        const authUrl = provider.buildAuthUrl(authed.user.userId, state, undefined, {
          appId: clientId,
          secret: '',
          redirectUri,
        });
        await repository.createOAuthState({
          state,
          userId: authed.user.userId,
          broker,
          codeVerifier: authUrl.codeVerifier,
          redirectUri,
          authMode: 'BYO',
          ttlMs: 10 * 60 * 1000,
        });
        return {
          broker,
          state,
          authUrl: authUrl.url,
          expiresInSec: 600,
          scopes: broker === 'UPSTOX' ? ['market_data'] : ['data'],
          readOnly: true,
          authMode: 'BYO',
        };
      } catch (err) {
        const safe = redactBrokerError(err);
        req.log?.error?.(`[broker] byo connect-url failed ${JSON.stringify(safe)}`);
        return reply.status(502).send({ error: 'Could not build the broker authorization URL.', code: 'ERR_AUTH_URL_FAILED' });
      }
    }
  );

  app.delete(
    '/api/v1/broker/:broker/byo',
    { preHandler: [(app as any).authenticate] },
    async (req: any, reply) => {
      const authed = req as AuthedRequest;
      const rl = options.checkRateLimit(`broker:byo-delete:${authed.user.userId}`, 10, 60000, 60000);
      if (!rl.allowed) {
        reply.header('Retry-After', rl.retryAfterSec);
        return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
      }

      const broker = parseBroker(req.params?.broker);
      if (!broker) {
        return reply.status(400).send({ error: 'Unknown broker.', code: 'ERR_UNKNOWN_BROKER' });
      }

      const userId = authed.user.userId;
      const active = await repository.findActive(userId, broker);
      if (active) {
        await feedManager.closeSession(userId).catch(() => {});
        try {
          const token = vault.decrypt({
            ciphertextB64: active.encryptedAccessToken,
            ivB64: active.iv,
            authTagB64: active.authTag,
            keyVersion: active.keyVersion,
          });
          const provider = providers.get(broker);
          if (provider) await provider.revoke(token).catch(() => false);
        } catch (err) {
          redactBrokerError(err);
        }
        await repository.markStatus(active.id, 'REVOKED', true);
      }

      const deletedApps = await repository.deleteUserApp(userId, broker);
      return { deleted: true, broker, deletedApps };
    }
  );

  // ----- 1C. Angel One SmartAPI Direct Session Login -------------------------------------------
  app.post(
    '/api/v1/broker/angelone/smartapi/login',
    { preHandler: [(app as any).authenticate] },
    async (req: any, reply) => {
      const authed = req as AuthedRequest;
      const rl = options.checkRateLimit(`broker:angelone-login:${authed.user.userId}`, 10, 60000, 60000);
      if (!rl.allowed) {
        reply.header('Retry-After', rl.retryAfterSec);
        return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
      }

      if (!enabledBrokers.includes('ANGELONE')) {
        return reply.status(503).send({
          error: 'ANGELONE is not enabled on this deployment.',
          code: 'ERR_BROKER_DISABLED',
          enabledBrokers,
        });
      }

      const body = (req.body || {}) as { apiKey?: unknown; clientCode?: unknown; mpin?: unknown; totp?: unknown };
      const rawApiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const userEmail =
        authed.user.email ||
        (config.broker.partnerAllowlistEmails.length > 0 && !config.broker.partnerLoginEnabled
          ? await repository.findUserEmail(authed.user.userId).catch(() => null)
          : null);
      const partnerDefaultKey =
        isPartnerLoginAllowedForUser(config.broker, userEmail) &&
        config.broker.angelone?.appId &&
        !isPlaceholderCredential(config.broker.angelone.appId)
          ? config.broker.angelone.appId.trim()
          : '';
      const apiKey = rawApiKey || partnerDefaultKey;
      const clientCode = typeof body.clientCode === 'string' ? body.clientCode.trim() : '';
      const mpin = typeof body.mpin === 'string' ? body.mpin.trim() : '';
      const totp = typeof body.totp === 'string' ? body.totp.trim() : '';

      if (!apiKey || !clientCode || !mpin || !/^\d{6}$/.test(totp)) {
        return reply.status(400).send({
          error: 'Valid API Key, Client Code, MPIN, and 6-digit TOTP are required.',
          code: 'ERR_INVALID_SMARTAPI_INPUT',
        });
      }

      const provider = providers.get('ANGELONE') as AngelOneProvider | undefined;
      if (!provider || typeof provider.loginWithCredentials !== 'function') {
        return reply.status(503).send({ error: 'Angel One provider unavailable.', code: 'ERR_BROKER_DISABLED' });
      }

      try {
        const exchanged = await provider.loginWithCredentials({ apiKey, clientCode, mpin, totp });
        await feedManager.closeSession(authed.user.userId).catch(() => {});
        const sealed = vault.encrypt(exchanged.accessToken);
        const conn = await repository.upsertActiveConnection({
          userId: authed.user.userId,
          broker: 'ANGELONE',
          encryptedAccessToken: sealed.ciphertextB64,
          iv: sealed.ivB64,
          authTag: sealed.authTagB64,
          keyVersion: sealed.keyVersion,
          expiresAt: exchanged.expiresAt ?? null,
          brokerUserId: exchanged.brokerUserId ?? clientCode,
          grantedScopes: exchanged.grantedScopes ?? ['market_data'],
        });
        return { connected: true, broker: 'ANGELONE', connection: conn, readOnly: true };
      } catch (err) {
        const safe = redactBrokerError(err);
        if (safe.brokerCode === 'UNAUTHORIZED') {
          return reply.status(401).send({ error: safe.message, code: 'ERR_SMARTAPI_UNAUTHORIZED' });
        }
        req.log?.error?.(`[broker] angelone smartapi login failed ${JSON.stringify(safe)}`);
        return reply.status(502).send({ error: 'Could not sign in to Angel One SmartAPI.', code: 'ERR_SMARTAPI_LOGIN_FAILED' });
      }
    }
  );

  // ----- 1D. Per-user Direct Access Token Connect (Upstox / FYERS personal token) --------------
  app.post(
    '/api/v1/broker/:broker/token-connect',
    { preHandler: [(app as any).authenticate] },
    async (req: any, reply) => {
      const authed = req as AuthedRequest;
      const rl = options.checkRateLimit(`broker:token-connect:${authed.user.userId}`, 10, 60000, 60000);
      if (!rl.allowed) {
        reply.header('Retry-After', rl.retryAfterSec);
        return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
      }

      const broker = resolveProvider(reply, req.params?.broker);
      if (!broker) return;

      const body = (req.body || {}) as { accessToken?: unknown };
      const accessToken = typeof body.accessToken === 'string' ? body.accessToken.trim() : '';
      if (!accessToken || accessToken.length < 16 || accessToken.length > 4096 || /\s/.test(accessToken)) {
        return reply.status(400).send({
          error: 'Valid personal broker access token is required.',
          code: 'ERR_INVALID_ACCESS_TOKEN',
        });
      }

      const provider = providers.get(broker);
      if (!provider) {
        return reply.status(503).send({ error: `${broker} provider unavailable.`, code: 'ERR_BROKER_DISABLED' });
      }

      try {
        const validation = await provider.validateToken(accessToken);
        if (!validation.valid) {
          return reply.status(401).send({
            error: 'Broker rejected the provided access token or it has expired.',
            code: 'ERR_BROKER_TOKEN_INVALID',
            reason: validation.reason || 'UNAUTHORIZED',
          });
        }

        await feedManager.closeSession(authed.user.userId).catch(() => {});
        const sealed = vault.encrypt(accessToken);
        const expiresAt =
          validation.expiresAt ?? (broker === 'UPSTOX' ? computeNextUpstoxExpiryMs() : null);
        const conn = await repository.upsertActiveConnection({
          userId: authed.user.userId,
          broker,
          encryptedAccessToken: sealed.ciphertextB64,
          iv: sealed.ivB64,
          authTag: sealed.authTagB64,
          keyVersion: sealed.keyVersion,
          expiresAt,
          brokerUserId: validation.brokerUserId ?? null,
          grantedScopes: ['market_data'],
        });
        return { connected: true, broker, connection: conn, readOnly: true };
      } catch (err) {
        const safe = redactBrokerError(err);
        if (safe.name === 'NotImplementedError') {
          return reply.status(503).send({ error: safe.message, code: 'ERR_NOT_IMPLEMENTED' });
        }
        req.log?.error?.(`[broker] token-connect failed ${JSON.stringify(safe)}`);
        return reply.status(502).send({ error: 'Could not verify broker access token.', code: 'ERR_TOKEN_VERIFY_FAILED' });
      }
    }
  );

  // ----- 1B. Start the Partner OAuth flow ------------------------------------------------------
  app.post(
    '/api/v1/broker/:broker/connect-url',
    { preHandler: [(app as any).authenticate] },
    async (req: any, reply) => {
      const authed = req as AuthedRequest;
      const rl = options.checkRateLimit(`broker:connect:${authed.user.userId}`, 10, 60000, 60000);
      if (!rl.allowed) {
        reply.header('Retry-After', rl.retryAfterSec);
        return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED', retryAfter: rl.retryAfterSec });
      }

      const userEmail =
        authed.user.email ||
        (config.broker.partnerAllowlistEmails.length > 0 && !config.broker.partnerLoginEnabled
          ? await repository.findUserEmail(authed.user.userId).catch(() => null)
          : null);
      if (!isPartnerLoginAllowedForUser(config.broker, userEmail)) {
        return reply.status(403).send({
          error: 'Quick connect is not enabled yet. Use Own API key mode to connect your broker.',
          code: 'ERR_PARTNER_LOGIN_DISABLED',
        });
      }

      const broker = resolveProvider(reply, req.params?.broker);
      if (!broker) return;
      if (!partnerEnabledBrokers.includes(broker)) {
        return reply.status(503).send({
          error: `${broker} partner OAuth is not configured on this deployment.`,
          code: 'ERR_BROKER_DISABLED',
        });
      }

      const provider = providers.get(broker)!;
      // 32 bytes of entropy; the server stores only its hash.
      const state = randomBytes(32).toString('base64url');

      try {
        const authUrl = provider.buildAuthUrl(authed.user.userId, state);
        await repository.createOAuthState({
          state,
          userId: authed.user.userId,
          broker,
          codeVerifier: authUrl.codeVerifier,
          redirectUri: config.broker[broker === 'FYERS' ? 'fyers' : 'upstox']?.redirectUri,
          authMode: 'PARTNER',
          ttlMs: 10 * 60 * 1000,
        });
        return {
          broker,
          // The state is echoed to the client so it can correlate, but the callback validates the
          // server-side hash, not the client's copy.
          state,
          authUrl: authUrl.url,
          expiresInSec: 600,
          scopes: broker === 'UPSTOX' ? ['market_data'] : ['data'],
          readOnly: true,
          authMode: 'PARTNER',
        };
      } catch (err) {
        const safe = redactBrokerError(err);
        if (safe.name === 'NotImplementedError') {
          return reply.status(503).send({ error: safe.message, code: 'ERR_NOT_IMPLEMENTED' });
        }
        req.log?.error?.(`[broker] connect-url failed ${JSON.stringify(safe)}`);
        return reply.status(502).send({ error: 'Could not build the broker authorization URL.', code: 'ERR_AUTH_URL_FAILED' });
      }
    }
  );

  // ----- 2. OAuth callback ---------------------------------------------------------------------
  // Unauthenticated by design (the broker redirects the browser here), so the state itself is the
  // credential and it is single-use, user-bound and 10-minute lived.
  /**
   * Renders the completion page instead of issuing a bare 302.
   *
   * A server-side redirect straight to `sikhotrading://...` is unreliable on Android: several
   * browsers refuse to launch an app intent that was not user-initiated, so the user is left on a
   * blank page. This page always renders a real "Open Sikho Trading" link plus a best-effort
   * auto-attempt, and shows the outcome.
   *
   * It carries only `broker`, `status` and a validated `reason` — never a token or auth code.
   */
  const sendCallbackPage = (reply: any, ok: boolean, broker: BrokerId, reason?: string) => {
    const html = renderBrokerCallbackPage({
      ok,
      broker,
      reason,
      deepLink: buildAppRedirect(ok ? 'success' : 'error', broker, reason),
    });
    for (const [name, value] of Object.entries(CALLBACK_PAGE_HEADERS)) reply.header(name, value);
    return reply.status(ok ? 200 : 400).type('text/html; charset=utf-8').send(html);
  };

  app.get('/api/v1/broker/:broker/callback', async (req: any, reply) => {
    const broker = parseBroker(req.params?.broker);
    const query = (req.query || {}) as { code?: string; state?: string; error?: string };

    if (!broker) {
      return reply.status(400).send({ error: 'Unknown broker in callback.', code: 'ERR_UNKNOWN_BROKER' });
    }

    const rl = options.checkRateLimit(`broker:callback:${req.ip}`, 30, 60000, 60000);
    if (!rl.allowed) {
      reply.header('Retry-After', rl.retryAfterSec);
      return reply.status(429).send({ error: rl.error, code: 'ERR_RATE_LIMIT_EXCEEDED' });
    }

    if (!enabledBrokers.includes(broker)) {
      return sendCallbackPage(reply, false, broker, 'broker_disabled');
    }

    if (query.error) {
      return sendCallbackPage(reply, false, broker, 'user_cancelled');
    }

    if (!query.code || !query.state) {
      return sendCallbackPage(reply, false, broker, 'missing_code_or_state');
    }

    // Atomic consume. Replay, expiry and cross-user attempts all collapse to null here.
    let stateRow: Awaited<ReturnType<typeof repository.consumeOAuthState>> = null;
    try {
      stateRow = await repository.consumeOAuthState(query.state, null, broker);
    } catch (err) {
      const safe = redactBrokerError(err);
      req.log?.warn?.(`[broker] callback state read failed ${JSON.stringify(safe)}`);
    }
    if (!stateRow) {
      return sendCallbackPage(reply, false, broker, 'invalid_or_expired_state');
    }

    const provider = providers.get(broker)!;
    try {
      let credentialsOverride: BrokerCredentials | undefined;
      if (stateRow.authMode === 'BYO') {
        const userApp = await repository.findActiveUserApp(stateRow.userId, broker);
        if (!userApp) {
          return sendCallbackPage(reply, false, broker, 'byo_app_missing');
        }
        const clientId = vault.decrypt({
          ciphertextB64: userApp.encryptedClientId,
          ivB64: userApp.clientIdIv,
          authTagB64: userApp.clientIdTag,
          keyVersion: userApp.keyVersion,
        });
        const clientSecret = vault.decrypt({
          ciphertextB64: userApp.encryptedClientSecret,
          ivB64: userApp.clientSecretIv,
          authTagB64: userApp.clientSecretTag,
          keyVersion: userApp.keyVersion,
        });
        credentialsOverride = {
          appId: clientId,
          secret: clientSecret,
          redirectUri: stateRow.redirectUri || resolveBrokerRedirectUri(broker),
        };
      }

      const exchanged = await provider.exchangeCode(query.code, stateRow.codeVerifier, credentialsOverride);

      // Confirm the token actually works before storing it, and learn the broker-side identity.
      const validation = await provider.validateToken(exchanged.accessToken);
      if (!validation.valid) {
        return sendCallbackPage(reply, false, broker, validation.reason || 'token_invalid');
      }

      // Close any prior live socket for this user so reconnecting or switching brokers never leaves a stale feed running.
      await feedManager.closeSession(stateRow.userId).catch(() => {});

      const sealed = vault.encrypt(exchanged.accessToken);
      await repository.upsertActiveConnection({
        userId: stateRow.userId,
        broker,
        encryptedAccessToken: sealed.ciphertextB64,
        iv: sealed.ivB64,
        authTag: sealed.authTagB64,
        keyVersion: sealed.keyVersion,
        expiresAt: exchanged.expiresAt ?? validation.expiresAt ?? null,
        brokerUserId: exchanged.brokerUserId ?? validation.brokerUserId ?? null,
        grantedScopes: exchanged.grantedScopes ?? null,
      });

      return sendCallbackPage(reply, true, broker);
    } catch (err) {
      const safe = redactBrokerError(err);
      if (safe.name === 'NotImplementedError') {
        return sendCallbackPage(reply, false, broker, 'not_implemented');
      }
      req.log?.error?.(`[broker] callback exchange failed ${JSON.stringify(safe)}`);
      return sendCallbackPage(reply, false, broker, 'exchange_failed');
    }
  });

  // ----- 3. Status -----------------------------------------------------------------------------
  app.get('/api/v1/broker/status', { preHandler: [(app as any).authenticate] }, async (req: any) => {
    const authed = req as AuthedRequest;
    const connections = await repository.listForUser(authed.user.userId);
    const userApps = await repository.listActiveUserApps(authed.user.userId);
    const byoApps = userApps.map((appRow) => {
      let masked = '****';
      try {
        const cid = vault.decrypt({
          ciphertextB64: appRow.encryptedClientId,
          ivB64: appRow.clientIdIv,
          authTagB64: appRow.clientIdTag,
          keyVersion: appRow.keyVersion,
        });
        masked = maskClientId(cid);
      } catch {
        masked = '****';
      }
      return {
        broker: appRow.broker,
        clientIdMasked: masked,
        redirectUri: resolveBrokerRedirectUri(appRow.broker),
        createdAt: appRow.createdAt,
        updatedAt: appRow.updatedAt,
      };
    });
    const userEmail =
      authed.user.email ||
      (config.broker.partnerAllowlistEmails.length > 0 && !config.broker.partnerLoginEnabled
        ? await repository.findUserEmail(authed.user.userId).catch(() => null)
        : null);
    const session = feedManager.getStatus(authed.user.userId);
    return {
      brokerConnectEnabled: true,
      byoKeyEnabled: config.broker.byoKeyEnabled,
      partnerLoginAllowed: isPartnerLoginAllowedForUser(config.broker, userEmail),
      enabledBrokers,
      byoEnabledBrokers,
      partnerEnabledBrokers,
      byoApps,
      connections,
      session,
      sessionMetrics: feedManager.getMetrics(),
      // Deliberately no token, no client secret, no expiry-less identifier.
      tokenStorage: 'AES-256-GCM (per-user, key-versioned)',
      readOnly: true,
    };
  });

  // ----- 4. Disconnect -------------------------------------------------------------------------
  app.post('/api/v1/broker/disconnect', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const authed = req as AuthedRequest;
    const body = (req.body || {}) as { broker?: string };
    const broker = body.broker ? parseBroker(body.broker) : null;
    if (body.broker && !broker) {
      return reply.status(400).send({ error: 'Unknown broker.', code: 'ERR_UNKNOWN_BROKER' });
    }

    const userId = authed.user.userId;
    const active = broker
      ? await repository.findActive(userId, broker)
      : await repository.findAnyActive(userId);

    if (!active) {
      return reply.status(404).send({ error: 'No active connection for this broker.', code: 'ERR_NO_ACTIVE_CONNECTION' });
    }

    // Stop serving before revoking: a revoked token must not keep a live socket pumping ticks.
    await feedManager.closeSession(userId);

    // Best-effort revoke at the broker. Failure must not block local removal.
    try {
      const token = vault.decrypt({
        ciphertextB64: active.encryptedAccessToken,
        ivB64: active.iv,
        authTagB64: active.authTag,
        keyVersion: active.keyVersion,
      });
      const provider = providers.get(active.broker);
      if (provider) await provider.revoke(token).catch(() => false);
    } catch (err) {
      redactBrokerError(err); // swallow: the row is removed regardless
    }

    await repository.markStatus(active.id, 'REVOKED', true);
    return { disconnected: true, broker: active.broker };
  });

  // ----- 5. Data mode -------------------------------------------------------------------------
  app.post('/api/v1/data-mode', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const authed = req as AuthedRequest;
    const body = (req.body || {}) as { mode?: string; broker?: string };
    const mode = String(body.mode || '').toUpperCase();
    if (mode !== 'PRACTICE' && mode !== 'LIVE_BROKER') {
      return reply.status(400).send({ error: 'mode must be PRACTICE or LIVE_BROKER.', code: 'ERR_INVALID_MODE' });
    }
    const requestedBroker = body.broker ? parseBroker(body.broker) : null;
    if (body.broker && !requestedBroker) {
      return reply.status(400).send({ error: 'Unknown broker.', code: 'ERR_UNKNOWN_BROKER' });
    }

    const userId = authed.user.userId;

    if (mode === 'PRACTICE') {
      await feedManager.closeSession(userId);
      return { mode: 'PRACTICE', session: feedManager.getStatus(userId) };
    }

    const active = requestedBroker
      ? await repository.findActive(userId, requestedBroker)
      : await repository.findAnyActive(userId);
    if (!active) {
      return reply.status(409).send({
        error: 'A LIVE_BROKER data mode requires an ACTIVE broker connection. Connect a broker first.',
        code: 'ERR_NO_ACTIVE_CONNECTION',
      });
    }
    const currentStatus = feedManager.getStatus(userId);
    if (currentStatus.broker && currentStatus.broker !== active.broker) {
      await feedManager.closeSession(userId);
    }

    try {
      const session = await feedManager.ensureSession(userId, [], active.broker);
      return { mode: 'LIVE_BROKER', broker: active.broker, session };
    } catch (err) {
      const safe = redactBrokerError(err);
      if (safe.name === 'SessionCapExceededError') {
        return reply.status(503).send({ error: safe.message, code: 'ERR_SESSION_CAP_EXCEEDED' });
      }
      if (safe.name === 'NoActiveConnectionError') {
        return reply.status(409).send({ error: safe.message, code: 'ERR_NO_ACTIVE_CONNECTION' });
      }
      req.log?.error?.(`[broker] data-mode switch failed ${JSON.stringify(safe)}`);
      return reply.status(502).send({ error: 'Could not open the broker feed.', code: 'ERR_FEED_OPEN_FAILED' });
    }
  });

  // ----- 6. Per-user live quote (the isolation boundary in HTTP form) ---------------------------
  app.get('/api/v1/broker/quote', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const authed = req as AuthedRequest;
    const query = (req.query || {}) as { globalId?: string };
    if (!query.globalId || typeof query.globalId !== 'string' || query.globalId.length > 128) {
      return reply.status(400).send({ error: 'Missing or invalid globalId.', code: 'ERR_INVALID_GLOBAL_ID' });
    }

    // The userId argument is what scopes this read. There is no unauthenticated variant.
    const quote = feedManager.getQuote(authed.user.userId, query.globalId);
    if (!quote) {
      return reply.status(404).send({
        error: 'No live quote for this user. Subscribe to the instrument or switch to LIVE_BROKER.',
        code: 'ERR_NO_USER_QUOTE',
      });
    }
    return {
      quote,
      normalized: normalizeTickToMarketRecord(quote),
      source: 'USER_BROKER',
      readOnly: true,
    };
  });

  // ----- 7. Per-user historical candles ---------------------------------------------------------
  app.get('/api/v1/broker/candles', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const authed = req as AuthedRequest;
    const query = (req.query || {}) as {
      globalId?: string;
      timeframe?: string;
      from?: string;
      to?: string;
      limit?: string;
      broker?: string;
    };
    if (!query.globalId) {
      return reply.status(400).send({ error: 'Missing globalId.', code: 'ERR_INVALID_GLOBAL_ID' });
    }
    if (query.broker && !parseBroker(query.broker)) {
      return reply.status(400).send({ error: 'Unknown broker.', code: 'ERR_UNKNOWN_BROKER' });
    }

    const preferredBroker =
      (query.broker ? parseBroker(query.broker) : null) ||
      feedManager.getStatus(authed.user.userId).broker;
    const active = preferredBroker
      ? await repository.findActive(authed.user.userId, preferredBroker)
      : await repository.findAnyActive(authed.user.userId);
    if (!active) {
      return reply.status(409).send({ error: 'No ACTIVE broker connection.', code: 'ERR_NO_ACTIVE_CONNECTION' });
    }
    const provider = providers.get(active.broker);
    if (!provider) {
      return reply.status(503).send({ error: 'Broker provider unavailable.', code: 'ERR_BROKER_DISABLED' });
    }

    let session: BrokerSession;
    try {
      session = {
        userId: authed.user.userId,
        broker: active.broker,
        accessToken: vault.decrypt({
          ciphertextB64: active.encryptedAccessToken,
          ivB64: active.iv,
          authTagB64: active.authTag,
          keyVersion: active.keyVersion,
        }),
        brokerUserId: active.brokerUserId ?? undefined,
        expiresAt: active.expiresAt,
      };
    } catch (err) {
      const safe = redactBrokerError(err);
      req.log?.error?.(`[broker] candle decrypt failed ${JSON.stringify(safe)}`);
      return reply.status(409).send({ error: 'Broker token could not be read. Reconnect the broker.', code: 'ERR_TOKEN_UNREADABLE' });
    }

    try {
      const candles = await provider.fetchHistorical(session, {
        globalId: query.globalId,
        timeframe: (query.timeframe || '5m') as any,
        from: query.from ? Number(query.from) : undefined,
        to: query.to ? Number(query.to) : undefined,
        limit: query.limit ? Number(query.limit) : 300,
      });
      // Response is per-user and must not be cached by any shared layer.
      reply.header('Cache-Control', 'private, no-store');
      const tf = String(query.timeframe || '5m');
      const src = brokerIdToSource(active.broker);
      return {
        candles,
        normalized: candles.map((c) => normalizeCandleToMarketRecord(query.globalId!, tf, c, src)),
        source: 'USER_BROKER',
        readOnly: true,
      };
    } catch (err) {
      const safe = redactBrokerError(err);
      if (safe.brokerCode === 'UNAUTHORIZED') {
        await repository.markStatus(active.id, 'EXPIRED');
        if (feedManager.getStatus(authed.user.userId).broker === active.broker) {
          await feedManager.closeSession(authed.user.userId, 'EXPIRED').catch(() => {});
        }
        return reply.status(401).send({ error: 'Broker token expired. Reconnect the broker.', code: 'ERR_BROKER_EXPIRED' });
      }
      req.log?.error?.(`[broker] candle fetch failed ${JSON.stringify(safe)}`);
      return reply.status(502).send({ error: 'Broker historical request failed.', code: 'ERR_BROKER_HISTORY_FAILED' });
    }
  });

  // ----- 8. Subscription control ---------------------------------------------------------------
  app.post('/api/v1/broker/subscribe', { preHandler: [(app as any).authenticate] }, async (req: any, reply) => {
    const authed = req as AuthedRequest;
    const body = (req.body || {}) as { globalIds?: string[]; unsubscribe?: boolean };
    const ids = Array.isArray(body.globalIds) ? body.globalIds.filter((x) => typeof x === 'string').slice(0, 200) : [];
    if (ids.length === 0) {
      return reply.status(400).send({ error: 'globalIds must be a non-empty array of strings.', code: 'ERR_INVALID_SUBSCRIPTION' });
    }
    try {
      const session = body.unsubscribe
        ? await feedManager.unsubscribe(authed.user.userId, ids)
        : await feedManager.subscribe(authed.user.userId, ids);
      return { session, readOnly: true };
    } catch (err) {
      const safe = redactBrokerError(err);
      return reply.status(409).send({ error: safe.message || 'No live session.', code: 'ERR_NO_ACTIVE_SESSION' });
    }
  });
}

// Referenced so the import is not dropped when ANGELONE-only builds compile.
void NotImplementedError;
