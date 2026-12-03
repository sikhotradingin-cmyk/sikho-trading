import { config, type BrokerId } from '../config.js';
import type { IDatabase } from '../db/database.js';
import { AngelOneProvider } from './angelone-provider.js';
import { BrokerRepository } from './broker-repository.js';
import { FyersProvider } from './fyers-provider.js';
import { UpstoxProvider } from './upstox-provider.js';
import type { BrokerDataProvider } from './types.js';
import { UserFeedManager } from './user-feed-manager.js';
import { BrokerTokenVault, TokenVaultKeyError } from './token-vault.js';

export * from './types.js';
export * from './token-vault.js';
export * from './redact.js';
export * from './normalized-market-data.js';
export { BrokerRepository } from './broker-repository.js';
export { UserFeedManager } from './user-feed-manager.js';
export { FyersProvider } from './fyers-provider.js';
export { UpstoxProvider } from './upstox-provider.js';
export { AngelOneProvider, NotImplementedError } from './angelone-provider.js';

export interface BrokerRuntime {
  enabled: boolean;
  repository: BrokerRepository;
  vault: BrokerTokenVault;
  feedManager: UserFeedManager;
  providers: Map<BrokerId, BrokerDataProvider>;
  /** Brokers that are both flag-enabled and usable (via BYO or partner credentials). */
  enabledBrokers: BrokerId[];
  /** Brokers usable via user-supplied BYO developer credentials. */
  byoEnabledBrokers?: BrokerId[];
  /** Brokers configured with platform partner OAuth credentials. */
  partnerEnabledBrokers?: BrokerId[];
}

export interface CreateBrokerRuntimeOptions {
  db: IDatabase;
  /** Injected in tests so no real socket/fetch is ever used. */
  providers?: Map<BrokerId, BrokerDataProvider>;
  fetchImpl?: typeof fetch;
  webSocketImpl?: any;
  vault?: BrokerTokenVault;
}

/**
 * Builds the broker subsystem, or returns null when BROKER_CONNECT_ENABLED is false.
 *
 * Returning null (rather than a disabled instance) is what makes "flag off => routes not
 * registered" structurally true: the route module is never imported with a runtime to attach to.
 *
 * When the flag IS on, a missing/invalid BROKER_TOKEN_ENC_KEY throws here, which surfaces as a
 * startup failure. Storing user broker tokens without a key must never degrade to plaintext.
 */
export function createBrokerRuntime(options: CreateBrokerRuntimeOptions): BrokerRuntime | null {
  if (!config.broker.enabled) return null;

  const vault = options.vault ?? BrokerTokenVault.fromEnv();

  const providers =
    options.providers ??
    new Map<BrokerId, BrokerDataProvider>([
      [
        'FYERS',
        new FyersProvider({
          credentials: config.broker.fyers,
          fetchImpl: options.fetchImpl,
          webSocketImpl: options.webSocketImpl,
        }),
      ],
      [
        'UPSTOX',
        new UpstoxProvider({
          credentials: config.broker.upstox,
          fetchImpl: options.fetchImpl,
          webSocketImpl: options.webSocketImpl,
        }),
      ],
      [
        'ANGELONE',
        new AngelOneProvider({
          fetchImpl: options.fetchImpl,
          webSocketImpl: options.webSocketImpl,
          clientPublicIp: config.broker.angelone?.clientPublicIp,
        }),
      ],
    ]);

  const repository = new BrokerRepository(options.db);
  const feedManager = new UserFeedManager({
    repository,
    vault,
    providers,
    maxSessions: config.broker.maxSessions,
    idleTimeoutMs: config.broker.idleTimeoutMs,
  });

  const partnerEnabledBrokers: BrokerId[] = [];
  if (config.broker.fyersEnabled && (providers.get('FYERS') as FyersProvider)?.isConfigured?.()) {
    partnerEnabledBrokers.push('FYERS');
  }
  if (config.broker.upstoxEnabled && (providers.get('UPSTOX') as UpstoxProvider)?.isConfigured?.()) {
    partnerEnabledBrokers.push('UPSTOX');
  }

  const byoEnabledBrokers: BrokerId[] = [];
  if (config.broker.byoKeyEnabled) {
    if (config.broker.fyersEnabled) byoEnabledBrokers.push('FYERS');
    if (config.broker.upstoxEnabled) byoEnabledBrokers.push('UPSTOX');
  }
  if (config.broker.angeloneEnabled) {
    byoEnabledBrokers.push('ANGELONE');
  }

  const enabledBrokers: BrokerId[] = Array.from(new Set([...byoEnabledBrokers, ...partnerEnabledBrokers]));

  if (enabledBrokers.length === 0) {
    console.warn(
      '[broker] BROKER_CONNECT_ENABLED=true but no broker is enabled. ' +
        'Set BROKER_UPSTOX_ENABLED=true (with BROKER_BYO_KEY_ENABLED=true or partner credentials).'
    );
  }

  return {
    enabled: true,
    repository,
    vault,
    feedManager,
    providers,
    enabledBrokers,
    byoEnabledBrokers,
    partnerEnabledBrokers,
  };
}

export { TokenVaultKeyError };
