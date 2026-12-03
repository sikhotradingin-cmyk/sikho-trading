import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createRedisService, createMongoService } from '@trading/shared-db';
import { FeedWorker, MultiSocketManager } from './worker.js';

describe('Feed Worker Service (@trading/feed-worker)', () => {
  it('MultiSocketManager: Safely shards subscriptions when symbols exceed 150 per connection', () => {
    const manager = new MultiSocketManager();

    // Allocate 150 symbols -> 1 shard
    for (let i = 0; i < 150; i++) {
      const shard = manager.allocateSymbol(`SYM_${i}`);
      assert.strictEqual(shard, 0);
    }
    assert.strictEqual(manager.getShardsCount(), 1);

    // 151st symbol allocates to Shard 1
    const shard151 = manager.allocateSymbol('SYM_150');
    assert.strictEqual(shard151, 1);
    assert.strictEqual(manager.getShardsCount(), 2);

    // Idempotent allocation returns existing shard
    assert.strictEqual(manager.allocateSymbol('SYM_0'), 0);
    assert.strictEqual(manager.allocateSymbol('SYM_150'), 1);

    // Remove symbol
    manager.removeSymbol('SYM_0');
    assert.strictEqual(manager.getShardForSymbol('SYM_0'), undefined);
  });

  it('FeedWorker: Ingestion pipeline updates quote hash, forming candles, checks alerts and publishes tick', async () => {
    const redis = createRedisService();
    const mongo = createMongoService();

    // Create an active price alert in Mongo
    const alert = await mongo.createPriceAlert({
      userId: 'trader_1',
      symbol: 'NSE_INDEX:NIFTY 50',
      condition: 'ABOVE',
      targetPrice: 24500,
    });
    assert.strictEqual(alert.status, 'ACTIVE');

    const worker = new FeedWorker({ redis, mongo });
    await worker.start();

    let receivedPubSub: any = null;
    const unsub = await redis.subscribeTicks(['NSE_INDEX:NIFTY 50'], (k: string, d: any) => {
      receivedPubSub = { k, d };
    });

    // Ingest tick with LTP 24550 (> targetPrice 24500)
    const result = await worker.processTick({
      globalId: 'NSE_INDEX:NIFTY 50',
      token: '26000',
      ltp: 24550,
      open: 24400,
      high: 24600,
      low: 24350,
      close: 24550,
      volume: 150000,
      providerTimestamp: Date.now(),
      receiveTimestamp: Date.now(),
      source: 'UPSTOX',
      isSimulated: false,
    });

    // Verify tick was published and alert was triggered
    assert.ok(receivedPubSub);
    assert.strictEqual(receivedPubSub.k, 'NSE_INDEX:NIFTY 50');
    assert.strictEqual(receivedPubSub.d.ltp, 24550);
    assert.strictEqual(result.alertsTriggered, 1);

    // Verify quote hash in Redis
    const savedQuote = await redis.getQuote('NSE_INDEX:NIFTY 50');
    assert.ok(savedQuote);
    assert.strictEqual(savedQuote.ltp, 24550);

    // Verify forming candle updated in Redis
    const forming = await redis.getFormingCandle('NSE_INDEX:NIFTY 50', '1m');
    assert.ok(forming);
    assert.strictEqual(forming.close, 24550);

    // Verify alert is now triggered in Mongo
    const activeAlerts = await mongo.getActivePriceAlerts('NSE_INDEX:NIFTY 50');
    assert.strictEqual(activeAlerts.length, 0);

    await unsub();
    await worker.stop();
    await redis.close();
    await mongo.close();
  });
});
