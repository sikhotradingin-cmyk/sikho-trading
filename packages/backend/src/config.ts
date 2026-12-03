import dotenv from 'dotenv';
import path from 'node:path';

// Load from standard locations (packages/backend/.env takes precedence for local backend config)
const isTestEnv =
  Boolean(process.env.NODE_TEST_CONTEXT) ||
  process.env.NODE_ENV === 'test' ||
  process.env.SIKHO_TEST_MODE === 'true';

if (!isTestEnv) {
  dotenv.config();
  dotenv.config({ path: path.resolve(process.cwd(), 'packages/backend/.env') });
  dotenv.config({ path: path.resolve(__dirname, '../.env') });
  dotenv.config({ path: path.resolve(__dirname, '../../.env') });
}

export function isPlaceholderCredential(value?: string): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const upper = trimmed.toUpperCase();
  if (
    upper.startsWith('PASTE_') ||
    upper.startsWith('REPLACE_') ||
    upper.startsWith('ENTER_') ||
    upper.startsWith('YOUR_') ||
    upper.startsWith('<') ||
    upper.endsWith('>') ||
    upper.includes('API_KEY') ||
    upper.includes('CLIENT_CODE') ||
    upper.includes('TOTP_SECRET') ||
    upper.includes('CHANGEME') ||
    upper.includes('PLACEHOLDER')
  ) {
    return true;
  }
  return false;
}

export interface SmartApiEnvValidation {
  hasAnyCredential: boolean;
  isFullyValid: boolean;
  missingVars: string[];
  placeholderVars: string[];
}

export function validateSmartApiEnv(smartApi: {
  apiKey?: string;
  clientCode?: string;
  password?: string;
  totpSecret?: string;
}): SmartApiEnvValidation {
  const entries: Array<[string, string | undefined]> = [
    ['SMARTAPI_API_KEY', smartApi.apiKey],
    ['SMARTAPI_CLIENT_CODE', smartApi.clientCode],
    ['SMARTAPI_PASSWORD', smartApi.password],
    ['SMARTAPI_TOTP_SECRET', smartApi.totpSecret],
  ];

  const missingVars: string[] = [];
  const placeholderVars: string[] = [];
  let presentCount = 0;

  for (const [envName, rawVal] of entries) {
    const val = rawVal?.trim();
    if (!val) {
      missingVars.push(envName);
    } else {
      presentCount++;
      if (isPlaceholderCredential(val)) {
        placeholderVars.push(envName);
      }
    }
  }

  return {
    hasAnyCredential: presentCount > 0,
    isFullyValid: missingVars.length === 0 && placeholderVars.length === 0,
    missingVars,
    placeholderVars,
  };
}

export interface UpstoxEnvValidation {
  hasToken: boolean;
  isFullyValid: boolean;
  tokenSource: 'ANALYTICS_TOKEN' | 'ACCESS_TOKEN' | 'NONE';
  missingVars: string[];
  placeholderVars: string[];
}

export function validateUpstoxEnv(upstox: {
  analyticsToken?: string;
  accessToken?: string;
}): UpstoxEnvValidation {
  const analytics = upstox.analyticsToken?.trim();
  const access = upstox.accessToken?.trim();
  const hasValidAnalytics = Boolean(analytics && !isPlaceholderCredential(analytics));
  const hasValidAccess = Boolean(access && !isPlaceholderCredential(access));
  const missingVars: string[] = [];
  const placeholderVars: string[] = [];

  if (!analytics && !access) {
    missingVars.push('UPSTOX_ANALYTICS_TOKEN');
  } else if (!hasValidAnalytics && !hasValidAccess) {
    if (analytics && isPlaceholderCredential(analytics)) {
      placeholderVars.push('UPSTOX_ANALYTICS_TOKEN');
    }
    if (access && isPlaceholderCredential(access)) {
      placeholderVars.push('UPSTOX_ACCESS_TOKEN');
    }
  }

  return {
    hasToken: Boolean(analytics || access),
    isFullyValid: hasValidAnalytics || hasValidAccess,
    tokenSource: hasValidAnalytics ? 'ANALYTICS_TOKEN' : hasValidAccess ? 'ACCESS_TOKEN' : 'NONE',
    missingVars,
    placeholderVars,
  };
}

export type MarketDataProviderMode = 'UPSTOX' | 'SMARTAPI' | 'DEMO';

export type BrokerId = 'FYERS' | 'UPSTOX' | 'ANGELONE';

export interface BrokerCredentials {
  appId?: string;
  secret?: string;
  redirectUri?: string;
}

export interface ReferralLinkItem {
  broker: BrokerId;
  label: string;
  url: string;
}

export interface BrokerConfig {
  /** Master switch. When false every /api/v1/broker route is not registered at all. */
  enabled: boolean;
  /** Per-broker switches, only meaningful when `enabled` is true. */
  fyersEnabled: boolean;
  upstoxEnabled: boolean;
  angeloneEnabled: boolean;
  /** Allows users to register their own developer API key/secret (default true when broker connect is enabled). */
  byoKeyEnabled: boolean;
  /** Allows platform-wide partner OAuth using operator credentials (default false until broker approval). */
  partnerLoginEnabled: boolean;
  /** Allowlisted user emails permitted to use partner OAuth in production for owner testing. */
  partnerAllowlistEmails: string[];
  /** Base64-encoded 32-byte AES-256-GCM key material for the token vault. */
  tokenEncKey?: string;
  /** Deep link the OAuth callback redirects the user back to. */
  appDeeplinkBase?: string;
  fyers: BrokerCredentials;
  upstox: BrokerCredentials;
  angelone: BrokerCredentials & { clientPublicIp?: string };
  maxSessions: number;
  idleTimeoutMs: number;
}

export interface AppConfig {
  port: number;
  host: string;
  jwtSecret: string;
  nodeEnv: string;
  enableDevAuth: boolean;
  providerMode: MarketDataProviderMode;
  /**
   * Explicit opt-in for shared-token live feeds (Upstox analytics token / SmartAPI account).
   *
   * These adapters consume a single operator-owned broker credential for every app user, so they
   * must never activate implicitly in production. When false (the default), a configured
   * `MARKET_DATA_PROVIDER=UPSTOX|SMARTAPI` is ignored and the deterministic DEMO provider serves
   * simulated prices instead.
   */
  allowSharedLiveFeed: boolean;
  rewardedAdsEnabled: boolean;
  referralLinks: ReferralLinkItem[];
  chartEngine: 'TV';
  googleClientId?: string;
  databaseUrl?: string;
  upstox: {
    analyticsToken?: string;
    accessToken?: string;
  };
  smartApi: {
    apiKey?: string;
    clientCode?: string;
    password?: string;
    totpSecret?: string;
    clientPublicIp?: string;
  };
  /** Per-user broker connections (LIVE market data). Entirely absent when disabled. */
  broker: BrokerConfig;
}

if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET?.trim()) {
  console.error('[FATAL] JWT_SECRET environment variable is missing in production. Exiting.');
  process.exit(1);
}

/**
 * Parses MARKET_DATA_PROVIDER. Anything unrecognised (including an empty value) resolves to
 * DEMO: a typo must never silently switch the deployment onto a live broker feed.
 */
export function resolveMarketDataProviderMode(raw?: string): MarketDataProviderMode {
  const value = (raw || '').trim().toUpperCase();
  if (value === 'UPSTOX') return 'UPSTOX';
  if (value === 'SMARTAPI') return 'SMARTAPI';
  return 'DEMO';
}

/** Only the literal string "true" (case-insensitive) opts into a shared-token live feed. */
export function parseAllowSharedLiveFeed(raw?: string): boolean {
  return (raw || '').trim().toLowerCase() === 'true';
}

/** Same literal-"true" semantics as ALLOW_SHARED_LIVE_FEED: no ambiguous opt-ins. */
export function parseBooleanFlag(raw?: string): boolean {
  return (raw || '').trim().toLowerCase() === 'true';
}

/** Default-true boolean flag: only explicit "false" disables it. */
export function parseBooleanFlagDefaultTrue(raw?: string): boolean {
  const trimmed = (raw || '').trim().toLowerCase();
  if (!trimmed) return true;
  return trimmed !== 'false';
}

export function parseAllowlistEmails(raw?: string): string[] {
  return (raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.includes('@'));
}

export function isPartnerLoginAllowedForUser(
  brokerCfg: Pick<BrokerConfig, 'partnerLoginEnabled' | 'partnerAllowlistEmails'>,
  email?: string | null
): boolean {
  if (brokerCfg.partnerLoginEnabled) return true;
  const normalized = (email || '').trim().toLowerCase();
  return Boolean(normalized && brokerCfg.partnerAllowlistEmails.includes(normalized));
}

const ALLOWED_REFERRAL_BROKERS = new Set<BrokerId>(['UPSTOX', 'FYERS', 'ANGELONE']);
const ALLOWED_REFERRAL_HOSTS = new Set<string>([
  'upstox.com',
  'www.upstox.com',
  'link.upstox.com',
  'fyers.in',
  'www.fyers.in',
  'open-account.fyers.in',
  'angelone.in',
  'www.angelone.in',
  'angel-one.onelink.me',
  'sikhotrading.in',
  'www.sikhotrading.in',
]);

/**
 * Parses REFERRAL_LINKS_JSON safely. Invalid JSON, non-HTTPS URLs, unknown brokers, or unapproved
 * hosts are discarded rather than crashing startup or exposing arbitrary redirect links.
 */
export function parseReferralLinksJson(raw?: string): ReferralLinkItem[] {
  const trimmed = (raw || '').trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return [];
    const out: ReferralLinkItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const broker = String(item.broker || '').trim().toUpperCase() as BrokerId;
      const label = String(item.label || '').trim().slice(0, 120);
      const urlRaw = String(item.url || '').trim();
      if (!ALLOWED_REFERRAL_BROKERS.has(broker) || !label || !urlRaw) continue;
      try {
        const u = new URL(urlRaw);
        if (u.protocol !== 'https:' || u.username || u.password) continue;
        if (!ALLOWED_REFERRAL_HOSTS.has(u.hostname.toLowerCase())) continue;
        out.push({ broker, label, url: u.toString() });
      } catch {
        continue;
      }
    }
    return out;
  } catch {
    return [];
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt((raw || '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveChartEngine(_raw?: string): 'TV' {
  return 'TV';
}

export const config: AppConfig = {
  port: parseInt(process.env.PORT || '4000', 10),
  host: process.env.HOST || '0.0.0.0',
  jwtSecret: process.env.JWT_SECRET?.trim() || 'development-insecure-secret-key-change-in-prod',
  nodeEnv: process.env.NODE_ENV || 'development',
  enableDevAuth: process.env.NODE_ENV !== 'production',
  providerMode: resolveMarketDataProviderMode(process.env.MARKET_DATA_PROVIDER),
  allowSharedLiveFeed: parseAllowSharedLiveFeed(process.env.ALLOW_SHARED_LIVE_FEED),
  rewardedAdsEnabled: parseBooleanFlag(process.env.REWARDED_ADS_ENABLED),
  referralLinks: parseReferralLinksJson(process.env.REFERRAL_LINKS_JSON),
  chartEngine: resolveChartEngine(process.env.CHART_ENGINE),
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
  databaseUrl: isTestEnv ? process.env.TEST_DATABASE_URL : process.env.DATABASE_URL,
  upstox: {
    analyticsToken: process.env.UPSTOX_ANALYTICS_TOKEN,
    accessToken: process.env.UPSTOX_ACCESS_TOKEN,
  },
  smartApi: {
    apiKey: process.env.SMARTAPI_API_KEY,
    clientCode: process.env.SMARTAPI_CLIENT_CODE,
    password: process.env.SMARTAPI_PASSWORD,
    totpSecret: process.env.SMARTAPI_TOTP_SECRET,
    clientPublicIp: process.env.SMARTAPI_CLIENT_PUBLIC_IP || '45.115.52.180',
  },
  broker: {
    enabled: parseBooleanFlag(process.env.BROKER_CONNECT_ENABLED),
    fyersEnabled: parseBooleanFlag(process.env.BROKER_FYERS_ENABLED),
    upstoxEnabled: parseBooleanFlag(process.env.BROKER_UPSTOX_ENABLED),
    angeloneEnabled: parseBooleanFlag(process.env.BROKER_ANGELONE_ENABLED),
    byoKeyEnabled: parseBooleanFlagDefaultTrue(process.env.BROKER_BYO_KEY_ENABLED),
    partnerLoginEnabled: parseBooleanFlag(process.env.BROKER_PARTNER_LOGIN_ENABLED),
    partnerAllowlistEmails: parseAllowlistEmails(process.env.BROKER_PARTNER_ALLOWLIST_EMAILS),
    tokenEncKey: process.env.BROKER_TOKEN_ENC_KEY,
    appDeeplinkBase: process.env.APP_DEEPLINK_BASE,
    fyers: {
      appId: process.env.FYERS_APP_ID,
      secret: process.env.FYERS_SECRET,
      redirectUri: process.env.FYERS_REDIRECT_URI,
    },
    upstox: {
      appId: process.env.UPSTOX_CLIENT_ID,
      secret: process.env.UPSTOX_CLIENT_SECRET,
      redirectUri: process.env.UPSTOX_REDIRECT_URI,
    },
    angelone: {
      appId: process.env.ANGELONE_API_KEY || process.env.SMARTAPI_API_KEY,
      redirectUri: process.env.ANGELONE_REDIRECT_URI,
      clientPublicIp: process.env.SMARTAPI_CLIENT_PUBLIC_IP || '45.115.52.180',
    },
    maxSessions: parsePositiveInt(process.env.MAX_BROKER_SESSIONS, 100),
    idleTimeoutMs: parsePositiveInt(process.env.BROKER_FEED_IDLE_TIMEOUT_MS, 5 * 60 * 1000),
  },
};
