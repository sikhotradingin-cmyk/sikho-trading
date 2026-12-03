import { QuoteSnapshot } from '@trading/shared';
import { FormingCandleState, QuoteHash } from '../types.js';

export interface IRedisService {
  isEmulated(): boolean;
  ping(): Promise<boolean>;
  close(): Promise<void>;

  // Quotes
  setQuote(instrumentKey: string, quote: QuoteSnapshot): Promise<void>;
  getQuote(instrumentKey: string): Promise<QuoteHash | null>;
  getQuotes(instrumentKeys: string[]): Promise<Record<string, QuoteHash>>;

  // Forming candles
  updateFormingCandle(
    instrumentKey: string,
    timeframe: string,
    tick: { ltp: number; volume: number; ts: number; intervalStartSec: number }
  ): Promise<FormingCandleState>;
  getFormingCandle(instrumentKey: string, timeframe: string): Promise<FormingCandleState | null>;

  // Recent candle ring cache
  pushRecentCandle(instrumentKey: string, timeframe: string, bar: any, maxKeep?: number): Promise<void>;
  getRecentCandles(instrumentKey: string, timeframe: string, limit?: number): Promise<any[]>;

  // Pub/Sub
  publishTick(instrumentKey: string, payload: any): Promise<number>;
  publishIndices(payload: any): Promise<number>;
  subscribeTicks(
    instrumentKeys: string[],
    onMessage: (key: string, data: any) => void
  ): Promise<() => Promise<void>>;
  subscribeChannel(
    channel: string,
    onMessage: (channel: string, data: any) => void
  ): Promise<() => Promise<void>>;

  // Subscription Registry
  addActiveSubscription(symbol: string): Promise<number>;
  removeActiveSubscription(symbol: string): Promise<number>;
  getActiveSubscriptions(): Promise<string[]>;

  // Auth Session & Rate Limiting
  setSession(jti: string, sessionData: any, ttlSeconds?: number): Promise<void>;
  getSession<T = any>(jti: string): Promise<T | null>;
  deleteSession(jti: string): Promise<void>;
  checkRateLimit(
    key: string,
    limit: number,
    windowSeconds: number
  ): Promise<{ allowed: boolean; remaining: number; retryAfter?: number }>;
}

export class EmulatedRedisService implements IRedisService {
  private quotes = new Map<string, QuoteHash>();
  private formingCandles = new Map<string, FormingCandleState>();
  private recentCandles = new Map<string, any[]>();
  private subscriptions = new Map<string, Set<(channel: string, data: any) => void>>();
  private activeSubs = new Set<string>();
  private sessions = new Map<string, { data: any; expiresAt?: number }>();
  private rateLimits = new Map<string, { count: number; resetAt: number }>();

  public isEmulated(): boolean {
    return true;
  }

  public async ping(): Promise<boolean> {
    return true;
  }

  public async close(): Promise<void> {
    this.quotes.clear();
    this.formingCandles.clear();
    this.recentCandles.clear();
    this.subscriptions.clear();
    this.activeSubs.clear();
    this.sessions.clear();
    this.rateLimits.clear();
  }

  public async setQuote(instrumentKey: string, quote: QuoteSnapshot): Promise<void> {
    const rawAny = quote as any;
    const baseClose = quote.close ?? quote.open ?? quote.ltp;
    const change = rawAny.change ?? (quote.ltp - baseClose);
    const changePct = rawAny.changePct ?? (baseClose !== 0 ? (change / baseClose) * 100 : 0);
    const ts = quote.providerTimestamp || quote.receiveTimestamp || rawAny.timestamp || Date.now();

    const hash: QuoteHash = {
      ltp: quote.ltp,
      open: quote.open ?? quote.ltp,
      high: quote.high ?? quote.ltp,
      low: quote.low ?? quote.ltp,
      close: quote.close ?? quote.ltp,
      change,
      changePct,
      volume: quote.volume ?? 0,
      oi: quote.openInterest ?? rawAny.oi ?? 0,
      ts,
    };
    this.quotes.set(`quote:${instrumentKey}`, hash);
  }

  public async getQuote(instrumentKey: string): Promise<QuoteHash | null> {
    return this.quotes.get(`quote:${instrumentKey}`) ?? null;
  }

  public async getQuotes(instrumentKeys: string[]): Promise<Record<string, QuoteHash>> {
    const result: Record<string, QuoteHash> = {};
    for (const key of instrumentKeys) {
      const q = this.quotes.get(`quote:${key}`);
      if (q) result[key] = q;
    }
    return result;
  }

  public async updateFormingCandle(
    instrumentKey: string,
    timeframe: string,
    tick: { ltp: number; volume: number; ts: number; intervalStartSec: number }
  ): Promise<FormingCandleState> {
    const k = `candle:forming:${instrumentKey}:${timeframe}`;
    const existing = this.formingCandles.get(k);

    if (!existing || existing.startEpochSec !== tick.intervalStartSec) {
      const fresh: FormingCandleState = {
        open: tick.ltp,
        high: tick.ltp,
        low: tick.ltp,
        close: tick.ltp,
        volume: tick.volume > 0 ? tick.volume : 0,
        startEpochSec: tick.intervalStartSec,
        lastTickEpochMs: tick.ts,
      };
      this.formingCandles.set(k, fresh);
      return fresh;
    }

    existing.high = Math.max(existing.high, tick.ltp);
    existing.low = Math.min(existing.low, tick.ltp);
    existing.close = tick.ltp;
    existing.volume += tick.volume > 0 ? tick.volume : 0;
    existing.lastTickEpochMs = tick.ts;
    return existing;
  }

  public async getFormingCandle(
    instrumentKey: string,
    timeframe: string
  ): Promise<FormingCandleState | null> {
    return this.formingCandles.get(`candle:forming:${instrumentKey}:${timeframe}`) ?? null;
  }

  public async pushRecentCandle(
    instrumentKey: string,
    timeframe: string,
    bar: any,
    maxKeep: number = 1000
  ): Promise<void> {
    const k = `candle:recent:${instrumentKey}:${timeframe}`;
    let list = this.recentCandles.get(k);
    if (!list) {
      list = [];
      this.recentCandles.set(k, list);
    }
    list.push(bar);
    if (list.length > maxKeep) {
      list.splice(0, list.length - maxKeep);
    }
  }

  public async getRecentCandles(
    instrumentKey: string,
    timeframe: string,
    limit: number = 500
  ): Promise<any[]> {
    const list = this.recentCandles.get(`candle:recent:${instrumentKey}:${timeframe}`) || [];
    return list.slice(-limit);
  }

  public async publishTick(instrumentKey: string, payload: any): Promise<number> {
    const channel = `pubsub:ticks:${instrumentKey}`;
    return this.publishChannel(channel, payload);
  }

  public async publishIndices(payload: any): Promise<number> {
    return this.publishChannel('pubsub:indices', payload);
  }

  private async publishChannel(channel: string, payload: any): Promise<number> {
    const listeners = this.subscriptions.get(channel);
    if (!listeners || listeners.size === 0) return 0;
    for (const listener of listeners) {
      try {
        listener(channel, payload);
      } catch (err) {
        console.error('[EmulatedRedis] publish error:', err);
      }
    }
    return listeners.size;
  }

  public async subscribeTicks(
    instrumentKeys: string[],
    onMessage: (key: string, data: any) => void
  ): Promise<() => Promise<void>> {
    const unsubs: Array<() => void> = [];
    for (const key of instrumentKeys) {
      const channel = `pubsub:ticks:${key}`;
      let set = this.subscriptions.get(channel);
      if (!set) {
        set = new Set();
        this.subscriptions.set(channel, set);
      }
      const listener = (_c: string, data: any) => onMessage(key, data);
      set.add(listener);
      unsubs.push(() => {
        set?.delete(listener);
      });
    }
    return async () => {
      for (const u of unsubs) u();
    };
  }

  public async subscribeChannel(
    channel: string,
    onMessage: (channel: string, data: any) => void
  ): Promise<() => Promise<void>> {
    let set = this.subscriptions.get(channel);
    if (!set) {
      set = new Set();
      this.subscriptions.set(channel, set);
    }
    set.add(onMessage);
    return async () => {
      set?.delete(onMessage);
    };
  }

  public async addActiveSubscription(symbol: string): Promise<number> {
    this.activeSubs.add(symbol);
    return this.activeSubs.size;
  }

  public async removeActiveSubscription(symbol: string): Promise<number> {
    this.activeSubs.delete(symbol);
    return this.activeSubs.size;
  }

  public async getActiveSubscriptions(): Promise<string[]> {
    return Array.from(this.activeSubs);
  }

  public async setSession(jti: string, sessionData: any, ttlSeconds?: number): Promise<void> {
    const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined;
    this.sessions.set(`session:${jti}`, { data: sessionData, expiresAt });
  }

  public async getSession<T = any>(jti: string): Promise<T | null> {
    const entry = this.sessions.get(`session:${jti}`);
    if (!entry) return null;
    if (entry.expiresAt && Date.now() > entry.expiresAt) {
      this.sessions.delete(`session:${jti}`);
      return null;
    }
    return entry.data as T;
  }

  public async deleteSession(jti: string): Promise<void> {
    this.sessions.delete(`session:${jti}`);
  }

  public async checkRateLimit(
    key: string,
    limit: number,
    windowSeconds: number
  ): Promise<{ allowed: boolean; remaining: number; retryAfter?: number }> {
    const now = Date.now();
    const redisKey = `ratelimit:${key}`;
    let entry = this.rateLimits.get(redisKey);

    if (!entry || now > entry.resetAt) {
      entry = { count: 1, resetAt: now + windowSeconds * 1000 };
      this.rateLimits.set(redisKey, entry);
      return { allowed: true, remaining: limit - 1 };
    }

    entry.count++;
    if (entry.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      return { allowed: false, remaining: 0, retryAfter };
    }

    return { allowed: true, remaining: limit - entry.count };
  }
}

export class RealRedisService implements IRedisService {
  private client: any;
  private subClient: any;
  private channelHandlers = new Map<string, Set<(channel: string, data: any) => void>>();

  constructor(redisUrl: string) {
    const Redis = (require('ioredis') as any).default || require('ioredis');
    this.client = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      retryStrategy: (times: number) => Math.min(times * 100, 3000),
    });

    this.subClient = new Redis(redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      retryStrategy: (times: number) => Math.min(times * 100, 3000),
    });

    this.subClient.on('message', (channel: string, message: string) => {
      const handlers = this.channelHandlers.get(channel);
      if (!handlers || handlers.size === 0) return;
      try {
        const parsed = JSON.parse(message);
        for (const h of handlers) {
          h(channel, parsed);
        }
      } catch (err) {
        console.error(`[Redis] Error processing pub/sub message on ${channel}:`, err);
      }
    });

    this.client.on('error', (err: any) => {
      console.error('[Redis Client Error]', err.message);
    });
    this.subClient.on('error', (err: any) => {
      console.error('[Redis SubClient Error]', err.message);
    });
  }

  public isEmulated(): boolean {
    return false;
  }

  public async ping(): Promise<boolean> {
    try {
      const res = await this.client.ping();
      return res === 'PONG';
    } catch {
      return false;
    }
  }

  public async close(): Promise<void> {
    await Promise.all([this.client.quit(), this.subClient.quit()]);
  }

  public async setQuote(instrumentKey: string, quote: QuoteSnapshot): Promise<void> {
    const k = `quote:${instrumentKey}`;
    const rawAny = quote as any;
    const baseClose = quote.close ?? quote.open ?? quote.ltp;
    const change = rawAny.change ?? (quote.ltp - baseClose);
    const changePct = rawAny.changePct ?? (baseClose !== 0 ? (change / baseClose) * 100 : 0);
    const ts = quote.providerTimestamp || quote.receiveTimestamp || rawAny.timestamp || Date.now();

    const payload = {
      ltp: String(quote.ltp),
      open: String(quote.open ?? quote.ltp),
      high: String(quote.high ?? quote.ltp),
      low: String(quote.low ?? quote.ltp),
      close: String(quote.close ?? quote.ltp),
      change: String(change),
      changePct: String(changePct),
      volume: String(quote.volume ?? 0),
      oi: String(quote.openInterest ?? rawAny.oi ?? 0),
      ts: String(ts),
    };
    await this.client.hset(k, payload);
  }

  public async getQuote(instrumentKey: string): Promise<QuoteHash | null> {
    const data = await this.client.hgetall(`quote:${instrumentKey}`);
    if (!data || Object.keys(data).length === 0) return null;
    return {
      ltp: parseFloat(data.ltp || '0'),
      open: parseFloat(data.open || '0'),
      high: parseFloat(data.high || '0'),
      low: parseFloat(data.low || '0'),
      close: parseFloat(data.close || '0'),
      change: parseFloat(data.change || '0'),
      changePct: parseFloat(data.changePct || '0'),
      volume: parseFloat(data.volume || '0'),
      oi: parseFloat(data.oi || '0'),
      ts: parseInt(data.ts || '0', 10),
    };
  }

  public async getQuotes(instrumentKeys: string[]): Promise<Record<string, QuoteHash>> {
    if (instrumentKeys.length === 0) return {};
    const pipeline = this.client.pipeline();
    for (const key of instrumentKeys) {
      pipeline.hgetall(`quote:${key}`);
    }
    const results = await pipeline.exec();
    const out: Record<string, QuoteHash> = {};
    for (let i = 0; i < instrumentKeys.length; i++) {
      const [err, data] = results[i] || [];
      if (!err && data && Object.keys(data).length > 0) {
        out[instrumentKeys[i]] = {
          ltp: parseFloat(data.ltp || '0'),
          open: parseFloat(data.open || '0'),
          high: parseFloat(data.high || '0'),
          low: parseFloat(data.low || '0'),
          close: parseFloat(data.close || '0'),
          change: parseFloat(data.change || '0'),
          changePct: parseFloat(data.changePct || '0'),
          volume: parseFloat(data.volume || '0'),
          oi: parseFloat(data.oi || '0'),
          ts: parseInt(data.ts || '0', 10),
        };
      }
    }
    return out;
  }

  public async updateFormingCandle(
    instrumentKey: string,
    timeframe: string,
    tick: { ltp: number; volume: number; ts: number; intervalStartSec: number }
  ): Promise<FormingCandleState> {
    const k = `candle:forming:${instrumentKey}:${timeframe}`;
    const luaScript = `
      local key = KEYS[1]
      local ltp = tonumber(ARGV[1])
      local vol = tonumber(ARGV[2])
      local ts = tonumber(ARGV[3])
      local startSec = tonumber(ARGV[4])

      local curStart = redis.call('HGET', key, 'startEpochSec')
      if (not curStart) or (tonumber(curStart) ~= startSec) then
        redis.call('HSET', key, 'open', ltp, 'high', ltp, 'low', ltp, 'close', ltp, 'volume', vol, 'startEpochSec', startSec, 'lastTickEpochMs', ts)
        return {ltp, ltp, ltp, ltp, vol, startSec, ts}
      else
        local curHigh = tonumber(redis.call('HGET', key, 'high') or ltp)
        local curLow = tonumber(redis.call('HGET', key, 'low') or ltp)
        local curVol = tonumber(redis.call('HGET', key, 'volume') or 0)
        local newHigh = math.max(curHigh, ltp)
        local newLow = math.min(curLow, ltp)
        local newVol = curVol + vol
        redis.call('HSET', key, 'high', newHigh, 'low', newLow, 'close', ltp, 'volume', newVol, 'lastTickEpochMs', ts)
        local open = tonumber(redis.call('HGET', key, 'open') or ltp)
        return {open, newHigh, newLow, ltp, newVol, startSec, ts}
      end
    `;

    const res: any = await this.client.eval(
      luaScript,
      1,
      k,
      tick.ltp,
      tick.volume > 0 ? tick.volume : 0,
      tick.ts,
      tick.intervalStartSec
    );

    return {
      open: Number(res[0]),
      high: Number(res[1]),
      low: Number(res[2]),
      close: Number(res[3]),
      volume: Number(res[4]),
      startEpochSec: Number(res[5]),
      lastTickEpochMs: Number(res[6]),
    };
  }

  public async getFormingCandle(
    instrumentKey: string,
    timeframe: string
  ): Promise<FormingCandleState | null> {
    const k = `candle:forming:${instrumentKey}:${timeframe}`;
    const data = await this.client.hgetall(k);
    if (!data || Object.keys(data).length === 0) return null;
    return {
      open: parseFloat(data.open || '0'),
      high: parseFloat(data.high || '0'),
      low: parseFloat(data.low || '0'),
      close: parseFloat(data.close || '0'),
      volume: parseFloat(data.volume || '0'),
      startEpochSec: parseInt(data.startEpochSec || '0', 10),
      lastTickEpochMs: parseInt(data.lastTickEpochMs || '0', 10),
    };
  }

  public async pushRecentCandle(
    instrumentKey: string,
    timeframe: string,
    bar: any,
    maxKeep: number = 1000
  ): Promise<void> {
    const k = `candle:recent:${instrumentKey}:${timeframe}`;
    const str = JSON.stringify(bar);
    const p = this.client.pipeline();
    p.rpush(k, str);
    p.ltrim(k, -maxKeep, -1);
    await p.exec();
  }

  public async getRecentCandles(
    instrumentKey: string,
    timeframe: string,
    limit: number = 500
  ): Promise<any[]> {
    const k = `candle:recent:${instrumentKey}:${timeframe}`;
    const items = await this.client.lrange(k, -limit, -1);
    return items.map((i: string) => {
      try {
        return JSON.parse(i);
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  public async publishTick(instrumentKey: string, payload: any): Promise<number> {
    const channel = `pubsub:ticks:${instrumentKey}`;
    return this.client.publish(channel, JSON.stringify(payload));
  }

  public async publishIndices(payload: any): Promise<number> {
    return this.client.publish('pubsub:indices', JSON.stringify(payload));
  }

  public async subscribeTicks(
    instrumentKeys: string[],
    onMessage: (key: string, data: any) => void
  ): Promise<() => Promise<void>> {
    for (const key of instrumentKeys) {
      const ch = `pubsub:ticks:${key}`;
      let set = this.channelHandlers.get(ch);
      if (!set) {
        set = new Set();
        this.channelHandlers.set(ch, set);
        await this.subClient.subscribe(ch);
      }
      set.add((_c: string, data: any) => onMessage(key, data));
    }

    return async () => {
      for (const key of instrumentKeys) {
        const ch = `pubsub:ticks:${key}`;
        this.channelHandlers.delete(ch);
        try {
          await this.subClient.unsubscribe(ch);
        } catch {}
      }
    };
  }

  public async subscribeChannel(
    channel: string,
    onMessage: (channel: string, data: any) => void
  ): Promise<() => Promise<void>> {
    let set = this.channelHandlers.get(channel);
    if (!set) {
      set = new Set();
      this.channelHandlers.set(channel, set);
      await this.subClient.subscribe(channel);
    }
    set.add(onMessage);

    return async () => {
      const current = this.channelHandlers.get(channel);
      if (current) {
        current.delete(onMessage);
        if (current.size === 0) {
          this.channelHandlers.delete(channel);
          try {
            await this.subClient.unsubscribe(channel);
          } catch {}
        }
      }
    };
  }

  public async addActiveSubscription(symbol: string): Promise<number> {
    return this.client.sadd('subs:active', symbol);
  }

  public async removeActiveSubscription(symbol: string): Promise<number> {
    return this.client.srem('subs:active', symbol);
  }

  public async getActiveSubscriptions(): Promise<string[]> {
    return this.client.smembers('subs:active');
  }

  public async setSession(jti: string, sessionData: any, ttlSeconds: number = 86400): Promise<void> {
    const k = `session:${jti}`;
    await this.client.set(k, JSON.stringify(sessionData), 'EX', ttlSeconds);
  }

  public async getSession<T = any>(jti: string): Promise<T | null> {
    const raw = await this.client.get(`session:${jti}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  public async deleteSession(jti: string): Promise<void> {
    await this.client.del(`session:${jti}`);
  }

  public async checkRateLimit(
    key: string,
    limit: number,
    windowSeconds: number
  ): Promise<{ allowed: boolean; remaining: number; retryAfter?: number }> {
    const redisKey = `ratelimit:${key}`;
    const p = this.client.pipeline();
    p.incr(redisKey);
    p.ttl(redisKey);
    const results = await p.exec();
    const count = Number(results[0][1]);
    let ttl = Number(results[1][1]);

    if (count === 1 || ttl === -1) {
      await this.client.expire(redisKey, windowSeconds);
      ttl = windowSeconds;
    }

    if (count > limit) {
      return { allowed: false, remaining: 0, retryAfter: Math.max(1, ttl) };
    }

    return { allowed: true, remaining: limit - count };
  }
}

export function createRedisService(redisUrl?: string): IRedisService {
  if (
    process.env.NODE_TEST_CONTEXT ||
    process.env.NODE_ENV === 'test' ||
    process.env.SIKHO_TEST_MODE === 'true' ||
    !redisUrl ||
    !redisUrl.trim()
  ) {
    return new EmulatedRedisService();
  }
  return new RealRedisService(redisUrl);
}
