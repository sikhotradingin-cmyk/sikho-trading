import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  createRedisService,
  createMongoService,
  createMysqlService,
  MultiDatabaseHealthService,
} from './index.js';

describe('Polyglot Database Architecture (@trading/shared-db)', () => {
  it('Redis Service: Quote hash, forming candles, recent ring cache, pub/sub & rate limiting', async () => {
    const redis = createRedisService();
    assert.strictEqual(redis.isEmulated(), true);

    // 1. Quote hash
    await redis.setQuote('NSE_EQ:RELIANCE', {
      globalId: 'NSE_EQ:RELIANCE',
      token: 'RELIANCE',
      ltp: 2950.5,
      open: 2940.0,
      high: 2965.0,
      low: 2930.0,
      close: 2950.5,
      volume: 125000,
      providerTimestamp: 1700000000000,
      receiveTimestamp: 1700000000000,
      source: 'UPSTOX',
      isSimulated: false,
    });

    const quote = await redis.getQuote('NSE_EQ:RELIANCE');
    assert.ok(quote);
    assert.strictEqual(quote.ltp, 2950.5);
    assert.strictEqual(quote.high, 2965.0);

    // 2. Forming candle atomic update
    const c1 = await redis.updateFormingCandle('NSE_EQ:RELIANCE', '1m', {
      ltp: 2952.0,
      volume: 50,
      ts: 1700000005000,
      intervalStartSec: 1700000000,
    });
    assert.strictEqual(c1.open, 2952.0);
    assert.strictEqual(c1.high, 2952.0);

    const c2 = await redis.updateFormingCandle('NSE_EQ:RELIANCE', '1m', {
      ltp: 2958.0,
      volume: 100,
      ts: 1700000010000,
      intervalStartSec: 1700000000,
    });
    assert.strictEqual(c2.high, 2958.0);
    assert.strictEqual(c2.close, 2958.0);
    assert.strictEqual(c2.volume, 150);

    // 3. Recent candle ring cache
    await redis.pushRecentCandle('NSE_EQ:RELIANCE', '1m', { time: 1700000000, close: 2958 });
    const recents = await redis.getRecentCandles('NSE_EQ:RELIANCE', '1m');
    assert.strictEqual(recents.length, 1);
    assert.strictEqual(recents[0].close, 2958);

    // 4. Pub/Sub
    let receivedPayload: any = null;
    const unsub = await redis.subscribeTicks(['NSE_EQ:RELIANCE'], (key, data) => {
      receivedPayload = { key, data };
    });
    await redis.publishTick('NSE_EQ:RELIANCE', { ltp: 2960.0 });
    assert.ok(receivedPayload);
    assert.strictEqual(receivedPayload.key, 'NSE_EQ:RELIANCE');
    assert.strictEqual(receivedPayload.data.ltp, 2960.0);
    await unsub();

    // 5. Rate limiting
    const r1 = await redis.checkRateLimit('test_user_ip', 2, 60);
    assert.strictEqual(r1.allowed, true);
    const r2 = await redis.checkRateLimit('test_user_ip', 2, 60);
    assert.strictEqual(r2.allowed, true);
    const r3 = await redis.checkRateLimit('test_user_ip', 2, 60);
    assert.strictEqual(r3.allowed, false);
    assert.ok((r3.retryAfter || 0) > 0);

    await redis.close();
  });

  it('MongoDB Service: Drawings, Watchlists, Price Alerts & Audit Logs', async () => {
    const mongo = createMongoService();
    assert.strictEqual(mongo.isEmulated(), true);

    // 1. Drawings
    await mongo.saveDrawings('user_123', 'NIFTY', [{ type: 'LINE', points: [100, 200] }], '5m');
    const drawings = await mongo.getDrawings('user_123', 'NIFTY');
    assert.strictEqual(drawings.length, 1);
    assert.strictEqual(drawings[0].type, 'LINE');

    // 2. Watchlists
    await mongo.saveWatchlists('user_123', [{ id: 'w1', name: 'Favourites', symbols: ['NIFTY', 'BANKNIFTY'] }]);
    const watchlists = await mongo.getWatchlists('user_123');
    assert.strictEqual(watchlists.length, 1);
    assert.strictEqual(watchlists[0].symbols.length, 2);

    // 3. Price Alerts
    const alert = await mongo.createPriceAlert({
      userId: 'user_123',
      symbol: 'NIFTY',
      condition: 'ABOVE',
      targetPrice: 25000,
    });
    assert.strictEqual(alert.status, 'ACTIVE');
    const activeAlerts = await mongo.getActivePriceAlerts('NIFTY');
    assert.strictEqual(activeAlerts.length, 1);
    await mongo.triggerPriceAlert(alert.id);
    const afterTrigger = await mongo.getActivePriceAlerts('NIFTY');
    assert.strictEqual(afterTrigger.length, 0);

    // 4. Historical Candles Archive
    await mongo.archiveHistoricalCandles('NIFTY', '1m', '2026-11-28', [{ time: 100, close: 25000 }]);
    const archived = await mongo.getHistoricalCandlesArchive('NIFTY', '1m', '2026-11-28');
    assert.ok(archived);
    assert.strictEqual(archived?.length, 1);

    await mongo.close();
  });

  it('MySQL Service: Users Directory, Courses, Referrals & Dynamic Config', async () => {
    const mysql = createMysqlService();
    assert.strictEqual(mysql.isEmulated(), true);

    // 1. User Directory Sync
    await mysql.upsertUser({
      userId: 'user_u1',
      email: 'trader@example.com',
      name: 'Trader Joe',
      platformSource: 'web',
      authProvider: 'google',
    });
    const user = await mysql.getUser('user_u1');
    assert.ok(user);
    assert.strictEqual(user.email, 'trader@example.com');
    assert.strictEqual(user.platformSource, 'web');

    const search = await mysql.searchUsers('trader');
    assert.strictEqual(search.total, 1);
    assert.strictEqual(search.users[0].name, 'Trader Joe');

    // 2. Web Courses
    const courses = await mysql.listCourses();
    assert.ok(courses.length > 0);
    assert.strictEqual(courses[0].slug, 'basics-of-indian-stock-market');

    // 3. Referrals
    const ref = await mysql.createReferral('user_u1', 'user_u2', 'SIKHO_U1');
    assert.strictEqual(ref.status, 'QUALIFIED');
    const summary = await mysql.getReferralSummary('user_u1');
    assert.strictEqual(summary.totalReferrals, 1);
    assert.strictEqual(summary.qualifiedReferrals, 1);

    // 4. App Config
    await mysql.setConfig('maintenance_banner', { active: true, msg: 'Scheduled Sunday Maintenance' });
    const cfg = await mysql.getConfig('maintenance_banner');
    assert.strictEqual(cfg.active, true);

    await mysql.close();
  });

  it('MultiDatabaseHealthService: Reports readiness across Redis, Postgres, Mongo & MySQL', async () => {
    const redis = createRedisService();
    const mongo = createMongoService();
    const mysql = createMysqlService();
    const mockPg = {
      query: async (_sql: string) => ({
        rows: [{ healthy: 1 }],
        rowCount: 1,
      }),
    };

    const health = new MultiDatabaseHealthService(redis, mockPg, mongo, mysql);
    const report = await health.checkHealth();

    assert.strictEqual(report.status, 'UP');
    assert.strictEqual(report.services.redis.status, 'UP');
    assert.strictEqual(report.services.postgres.status, 'UP');
    assert.strictEqual(report.services.mongodb.status, 'UP');
    assert.strictEqual(report.services.mysql.status, 'UP');
  });
});
