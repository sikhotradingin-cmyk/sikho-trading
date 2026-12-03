import { QuoteSnapshot } from '@trading/shared';
import { IRedisService, IMongoService } from '@trading/shared-db';

export const MAX_SYMBOLS_PER_SOCKET = 150;

export interface SocketShard {
  id: number;
  symbols: Set<string>;
}

export class MultiSocketManager {
  private shards: SocketShard[] = [];
  private symbolToShardMap = new Map<string, number>();

  public getShardsCount(): number {
    return this.shards.length;
  }

  public getShardForSymbol(symbol: string): number | undefined {
    return this.symbolToShardMap.get(symbol);
  }

  public allocateSymbol(symbol: string): number {
    if (this.symbolToShardMap.has(symbol)) {
      return this.symbolToShardMap.get(symbol)!;
    }

    // Find shard with available capacity
    let targetShard = this.shards.find((s) => s.symbols.size < MAX_SYMBOLS_PER_SOCKET);
    if (!targetShard) {
      targetShard = { id: this.shards.length, symbols: new Set() };
      this.shards.push(targetShard);
    }

    targetShard.symbols.add(symbol);
    this.symbolToShardMap.set(symbol, targetShard.id);
    return targetShard.id;
  }

  public removeSymbol(symbol: string): void {
    const shardId = this.symbolToShardMap.get(symbol);
    if (shardId === undefined) return;
    this.symbolToShardMap.delete(symbol);
    const shard = this.shards[shardId];
    if (shard) {
      shard.symbols.delete(symbol);
    }
  }

  public getAllAllocatedSymbols(): string[] {
    return Array.from(this.symbolToShardMap.keys());
  }
}

export interface FeedWorkerOptions {
  redis: IRedisService;
  mongo: IMongoService;
  defaultSymbols?: string[];
  pollIntervalMs?: number;
}

export class FeedWorker {
  private redis: IRedisService;
  private mongo: IMongoService;
  public readonly socketManager: MultiSocketManager;
  private syncTimer: NodeJS.Timeout | null = null;
  private isRunning: boolean = false;
  private timeframes = ['1m', '3m', '5m', '15m', '30m', '1h', '1D'];

  constructor(options: FeedWorkerOptions) {
    this.redis = options.redis;
    this.mongo = options.mongo;
    this.socketManager = new MultiSocketManager();

    if (options.defaultSymbols) {
      for (const s of options.defaultSymbols) {
        this.socketManager.allocateSymbol(s);
      }
    }
  }

  public async start(pollIntervalMs: number = 5000): Promise<void> {
    this.isRunning = true;
    this.syncTimer = setInterval(() => {
      this.syncActiveSubscriptions().catch((err) => {
        console.error('[FeedWorker] Sync Error:', err.message);
      });
    }, pollIntervalMs);
    if (typeof this.syncTimer.unref === 'function') {
      this.syncTimer.unref();
    }
    await this.syncActiveSubscriptions();
  }

  public async stop(): Promise<void> {
    this.isRunning = false;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  public async syncActiveSubscriptions(): Promise<string[]> {
    if (!this.isRunning) return [];
    try {
      const activeSubs = await this.redis.getActiveSubscriptions();
      for (const sym of activeSubs) {
        this.socketManager.allocateSymbol(sym);
      }
      return this.socketManager.getAllAllocatedSymbols();
    } catch {
      return this.socketManager.getAllAllocatedSymbols();
    }
  }

  public async processTick(quote: QuoteSnapshot): Promise<{
    published: number;
    alertsTriggered: number;
  }> {
    const symbol = quote.globalId;
    const ltp = quote.ltp;
    const ts = quote.providerTimestamp || quote.receiveTimestamp || Date.now();
    const vol = quote.volume || 0;

    // 1. Update quote in Redis hash
    await this.redis.setQuote(symbol, quote);

    // 2. Update forming candles in Redis for all supported timeframes
    const interval1m = Math.floor(ts / 60000) * 60;
    for (const tf of this.timeframes) {
      let intervalSec = interval1m;
      if (tf === '3m') intervalSec = Math.floor(ts / 180000) * 180;
      else if (tf === '5m') intervalSec = Math.floor(ts / 300000) * 300;
      else if (tf === '15m') intervalSec = Math.floor(ts / 900000) * 900;
      else if (tf === '30m') intervalSec = Math.floor(ts / 1800000) * 1800;
      else if (tf === '1h') intervalSec = Math.floor(ts / 3600000) * 3600;
      else if (tf === '1D') intervalSec = Math.floor(ts / 86400000) * 86400;

      await this.redis.updateFormingCandle(symbol, tf, {
        ltp,
        volume: vol,
        ts,
        intervalStartSec: intervalSec,
      });
    }

    // 3. Publish to Redis Pub/Sub
    const published = await this.redis.publishTick(symbol, quote);
    const isIndex =
      symbol.includes('NIFTY') ||
      symbol.includes('SENSEX') ||
      symbol.includes('BANKNIFTY');
    if (isIndex) {
      await this.redis.publishIndices(quote);
    }

    // 4. Check active price alerts in MongoDB
    let alertsTriggered = 0;
    try {
      const activeAlerts = await this.mongo.getActivePriceAlerts(symbol);
      for (const a of activeAlerts) {
        let match = false;
        if (a.condition === 'ABOVE' && ltp >= a.targetPrice) match = true;
        if (a.condition === 'BELOW' && ltp <= a.targetPrice) match = true;
        if (match) {
          await this.mongo.triggerPriceAlert(a.id);
          alertsTriggered++;
        }
      }
    } catch {}

    return { published, alertsTriggered };
  }
}
