import { IRedisService } from '../redis/redis-service.js';
import { IMongoService } from '../mongo/mongo-service.js';
import { IMysqlService } from '../mysql/mysql-service.js';
import { MultiDatabaseHealthReport, ServiceHealthStatus } from '../types.js';

export interface IDatabaseQueryable {
  query: (sql: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number }>;
}

export class MultiDatabaseHealthService {
  constructor(
    private redis: IRedisService,
    private postgres: IDatabaseQueryable,
    private mongo: IMongoService,
    private mysql: IMysqlService
  ) {}

  public async checkHealth(): Promise<MultiDatabaseHealthReport> {
    // 1. Redis
    let redisStatus: ServiceHealthStatus = { status: 'UP' };
    const t0 = Date.now();
    try {
      const ok = await this.redis.ping();
      redisStatus = {
        status: ok ? 'UP' : 'DOWN',
        latencyMs: Date.now() - t0,
        details: { emulated: this.redis.isEmulated() },
      };
    } catch (err: any) {
      redisStatus = { status: 'DOWN', latencyMs: Date.now() - t0, error: err.message };
    }

    // 2. PostgreSQL
    let pgStatus: ServiceHealthStatus = { status: 'UP' };
    const t1 = Date.now();
    try {
      const res = await this.postgres.query('SELECT 1 as healthy');
      pgStatus = {
        status: res.rows && res.rows.length > 0 ? 'UP' : 'DOWN',
        latencyMs: Date.now() - t1,
      };
    } catch (err: any) {
      pgStatus = { status: 'DOWN', latencyMs: Date.now() - t1, error: err.message };
    }

    // 3. MongoDB
    let mongoStatus: ServiceHealthStatus = { status: 'UP' };
    const t2 = Date.now();
    try {
      const ok = await this.mongo.ping();
      mongoStatus = {
        status: ok ? 'UP' : 'DOWN',
        latencyMs: Date.now() - t2,
        details: { emulated: this.mongo.isEmulated() },
      };
    } catch (err: any) {
      mongoStatus = { status: 'DOWN', latencyMs: Date.now() - t2, error: err.message };
    }

    // 4. MySQL
    let mysqlStatus: ServiceHealthStatus = { status: 'UP' };
    const t3 = Date.now();
    try {
      const ok = await this.mysql.ping();
      mysqlStatus = {
        status: ok ? 'UP' : 'DOWN',
        latencyMs: Date.now() - t3,
        details: { emulated: this.mysql.isEmulated() },
      };
    } catch (err: any) {
      mysqlStatus = { status: 'DOWN', latencyMs: Date.now() - t3, error: err.message };
    }

    const allUp =
      redisStatus.status === 'UP' &&
      pgStatus.status === 'UP' &&
      mongoStatus.status === 'UP' &&
      mysqlStatus.status === 'UP';

    const pgDown = pgStatus.status === 'DOWN';

    return {
      status: allUp ? 'UP' : pgDown ? 'DOWN' : 'DEGRADED',
      timestamp: new Date().toISOString(),
      services: {
        redis: redisStatus,
        postgres: pgStatus,
        mongodb: mongoStatus,
        mysql: mysqlStatus,
      },
    };
  }
}
