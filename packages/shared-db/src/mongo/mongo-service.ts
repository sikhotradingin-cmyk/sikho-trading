import {
  AuditLogDoc,
  ChartDrawingDoc,
  HistoricalCandleArchiveDoc,
  PriceAlertDoc,
  WatchlistDoc,
} from '../types.js';

export interface IMongoService {
  isEmulated(): boolean;
  ping(): Promise<boolean>;
  close(): Promise<void>;

  // Drawings
  getDrawings(userId: string, symbol: string): Promise<any[]>;
  saveDrawings(userId: string, symbol: string, drawings: any[], timeframe?: string): Promise<void>;

  // Watchlists
  getWatchlists(userId: string): Promise<Array<{ id: string; name: string; symbols: string[] }>>;
  saveWatchlists(userId: string, lists: Array<{ id: string; name: string; symbols: string[] }>): Promise<void>;

  // Price Alerts
  createPriceAlert(params: {
    userId: string;
    symbol: string;
    condition: 'ABOVE' | 'BELOW';
    targetPrice: number;
  }): Promise<PriceAlertDoc>;
  getActivePriceAlerts(symbol?: string): Promise<PriceAlertDoc[]>;
  triggerPriceAlert(alertId: string): Promise<void>;

  // Historical Candles Archive
  archiveHistoricalCandles(
    symbol: string,
    timeframe: string,
    dateBucket: string,
    bars: any[]
  ): Promise<void>;
  getHistoricalCandlesArchive(
    symbol: string,
    timeframe: string,
    dateBucket: string
  ): Promise<any[] | null>;

  // Audit Logs
  logAudit(entry: Omit<AuditLogDoc, 'id' | 'createdAt'>): Promise<void>;
  getAuditLogs(userId?: string, limit?: number): Promise<AuditLogDoc[]>;
}

export class EmulatedMongoService implements IMongoService {
  private drawings = new Map<string, ChartDrawingDoc>();
  private watchlists = new Map<string, WatchlistDoc>();
  private alerts = new Map<string, PriceAlertDoc>();
  private candleArchives = new Map<string, HistoricalCandleArchiveDoc>();
  private auditLogs: AuditLogDoc[] = [];

  public isEmulated(): boolean {
    return true;
  }

  public async ping(): Promise<boolean> {
    return true;
  }

  public async close(): Promise<void> {
    this.drawings.clear();
    this.watchlists.clear();
    this.alerts.clear();
    this.candleArchives.clear();
    this.auditLogs = [];
  }

  public async getDrawings(userId: string, symbol: string): Promise<any[]> {
    const doc = this.drawings.get(`${userId}:${symbol}`);
    return doc ? doc.drawings : [];
  }

  public async saveDrawings(
    userId: string,
    symbol: string,
    drawings: any[],
    timeframe?: string
  ): Promise<void> {
    this.drawings.set(`${userId}:${symbol}`, {
      userId,
      symbol,
      timeframe,
      drawings,
      updatedAt: Date.now(),
    });
  }

  public async getWatchlists(
    userId: string
  ): Promise<Array<{ id: string; name: string; symbols: string[] }>> {
    const doc = this.watchlists.get(userId);
    return doc ? doc.lists : [];
  }

  public async saveWatchlists(
    userId: string,
    lists: Array<{ id: string; name: string; symbols: string[] }>
  ): Promise<void> {
    this.watchlists.set(userId, {
      userId,
      lists,
      updatedAt: Date.now(),
    });
  }

  public async createPriceAlert(params: {
    userId: string;
    symbol: string;
    condition: 'ABOVE' | 'BELOW';
    targetPrice: number;
  }): Promise<PriceAlertDoc> {
    const id = `alert_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const doc: PriceAlertDoc = {
      id,
      userId: params.userId,
      symbol: params.symbol,
      condition: params.condition,
      targetPrice: params.targetPrice,
      status: 'ACTIVE',
      createdAt: Date.now(),
    };
    this.alerts.set(id, doc);
    return doc;
  }

  public async getActivePriceAlerts(symbol?: string): Promise<PriceAlertDoc[]> {
    const list: PriceAlertDoc[] = [];
    for (const a of this.alerts.values()) {
      if (a.status === 'ACTIVE') {
        if (!symbol || a.symbol === symbol) {
          list.push(a);
        }
      }
    }
    return list;
  }

  public async triggerPriceAlert(alertId: string): Promise<void> {
    const alert = this.alerts.get(alertId);
    if (alert) {
      alert.status = 'TRIGGERED';
      alert.triggeredAt = Date.now();
    }
  }

  public async archiveHistoricalCandles(
    symbol: string,
    timeframe: string,
    dateBucket: string,
    bars: any[]
  ): Promise<void> {
    const k = `${symbol}:${timeframe}:${dateBucket}`;
    this.candleArchives.set(k, {
      symbol,
      timeframe,
      dateBucket,
      bars,
      updatedAt: Date.now(),
    });
  }

  public async getHistoricalCandlesArchive(
    symbol: string,
    timeframe: string,
    dateBucket: string
  ): Promise<any[] | null> {
    const k = `${symbol}:${timeframe}:${dateBucket}`;
    const doc = this.candleArchives.get(k);
    return doc ? doc.bars : null;
  }

  public async logAudit(entry: Omit<AuditLogDoc, 'id' | 'createdAt'>): Promise<void> {
    this.auditLogs.push({
      id: `audit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      userId: entry.userId,
      action: entry.action,
      details: entry.details,
      ip: entry.ip,
      createdAt: Date.now(),
    });
  }

  public async getAuditLogs(userId?: string, limit: number = 50): Promise<AuditLogDoc[]> {
    let filtered = this.auditLogs;
    if (userId) {
      filtered = filtered.filter((l) => l.userId === userId);
    }
    return filtered.slice(-limit).reverse();
  }
}

export class RealMongoService implements IMongoService {
  private client: any;
  private db: any;

  constructor(mongoUri: string, dbName: string = 'sikho_trading') {
    const { MongoClient } = require('mongodb');
    this.client = new MongoClient(mongoUri, {
      maxPoolSize: 50,
      minPoolSize: 5,
      serverSelectionTimeoutMS: 5000,
    });
    this.db = this.client.db(dbName);
    this.initIndexes().catch((err) => {
      console.error('[MongoDB Index Init Error]', err.message);
    });
  }

  public isEmulated(): boolean {
    return false;
  }

  private async initIndexes(): Promise<void> {
    try {
      await this.db.collection('chart_drawings').createIndex(
        { userId: 1, symbol: 1 },
        { unique: true }
      );
      await this.db.collection('watchlists').createIndex(
        { userId: 1 },
        { unique: true }
      );
      await this.db.collection('price_alerts').createIndex(
        { status: 1, symbol: 1 }
      );
      await this.db.collection('historical_candles_archive').createIndex(
        { symbol: 1, timeframe: 1, dateBucket: 1 },
        { unique: true }
      );
      // TTL index: 90 days for audit and telemetry logs
      await this.db.collection('audit_and_activity_logs').createIndex(
        { createdAt: 1 },
        { expireAfterSeconds: 90 * 86400 }
      );
    } catch (err: any) {
      console.warn('[MongoDB] Index creation notice:', err.message);
    }
  }

  public async ping(): Promise<boolean> {
    try {
      await this.db.command({ ping: 1 });
      return true;
    } catch {
      return false;
    }
  }

  public async close(): Promise<void> {
    await this.client.close();
  }

  public async getDrawings(userId: string, symbol: string): Promise<any[]> {
    const doc = await this.db.collection('chart_drawings').findOne({ userId, symbol });
    return doc ? doc.drawings : [];
  }

  public async saveDrawings(
    userId: string,
    symbol: string,
    drawings: any[],
    timeframe?: string
  ): Promise<void> {
    await this.db.collection('chart_drawings').updateOne(
      { userId, symbol },
      {
        $set: {
          drawings,
          timeframe,
          updatedAt: Date.now(),
        },
      },
      { upsert: true }
    );
  }

  public async getWatchlists(
    userId: string
  ): Promise<Array<{ id: string; name: string; symbols: string[] }>> {
    const doc = await this.db.collection('watchlists').findOne({ userId });
    return doc ? doc.lists : [];
  }

  public async saveWatchlists(
    userId: string,
    lists: Array<{ id: string; name: string; symbols: string[] }>
  ): Promise<void> {
    await this.db.collection('watchlists').updateOne(
      { userId },
      {
        $set: {
          lists,
          updatedAt: Date.now(),
        },
      },
      { upsert: true }
    );
  }

  public async createPriceAlert(params: {
    userId: string;
    symbol: string;
    condition: 'ABOVE' | 'BELOW';
    targetPrice: number;
  }): Promise<PriceAlertDoc> {
    const id = `alert_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const doc: PriceAlertDoc = {
      id,
      userId: params.userId,
      symbol: params.symbol,
      condition: params.condition,
      targetPrice: params.targetPrice,
      status: 'ACTIVE',
      createdAt: Date.now(),
    };
    await this.db.collection('price_alerts').insertOne(doc);
    return doc;
  }

  public async getActivePriceAlerts(symbol?: string): Promise<PriceAlertDoc[]> {
    const query: any = { status: 'ACTIVE' };
    if (symbol) query.symbol = symbol;
    return this.db.collection('price_alerts').find(query).toArray();
  }

  public async triggerPriceAlert(alertId: string): Promise<void> {
    await this.db.collection('price_alerts').updateOne(
      { id: alertId },
      {
        $set: {
          status: 'TRIGGERED',
          triggeredAt: Date.now(),
        },
      }
    );
  }

  public async archiveHistoricalCandles(
    symbol: string,
    timeframe: string,
    dateBucket: string,
    bars: any[]
  ): Promise<void> {
    await this.db.collection('historical_candles_archive').updateOne(
      { symbol, timeframe, dateBucket },
      {
        $set: {
          bars,
          updatedAt: Date.now(),
        },
      },
      { upsert: true }
    );
  }

  public async getHistoricalCandlesArchive(
    symbol: string,
    timeframe: string,
    dateBucket: string
  ): Promise<any[] | null> {
    const doc = await this.db.collection('historical_candles_archive').findOne({
      symbol,
      timeframe,
      dateBucket,
    });
    return doc ? doc.bars : null;
  }

  public async logAudit(entry: Omit<AuditLogDoc, 'id' | 'createdAt'>): Promise<void> {
    await this.db.collection('audit_and_activity_logs').insertOne({
      ...entry,
      createdAt: Date.now(),
    });
  }

  public async getAuditLogs(userId?: string, limit: number = 50): Promise<AuditLogDoc[]> {
    const q = userId ? { userId } : {};
    return this.db
      .collection('audit_and_activity_logs')
      .find(q)
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();
  }
}

export function createMongoService(mongoUri?: string): IMongoService {
  if (
    process.env.NODE_TEST_CONTEXT ||
    process.env.NODE_ENV === 'test' ||
    process.env.SIKHO_TEST_MODE === 'true' ||
    !mongoUri ||
    !mongoUri.trim()
  ) {
    return new EmulatedMongoService();
  }
  return new RealMongoService(mongoUri);
}
