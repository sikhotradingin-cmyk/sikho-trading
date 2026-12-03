import { LifetimeStatsRollup } from '../types.js';

export interface IPostgresLifetimeService {
  getLifetimeStats(userId: string): Promise<LifetimeStatsRollup | null>;
  incrementTradeStats(params: {
    userId: string;
    grossPnlPaise: bigint | number;
    chargesPaise: bigint | number;
    isWin: boolean;
  }): Promise<void>;
  recalculateLifetimeStats(userId: string): Promise<LifetimeStatsRollup>;
}

export class PostgresLifetimeService implements IPostgresLifetimeService {
  constructor(private db: { query: <T = any>(sql: string, params?: any[]) => Promise<{ rows: T[]; rowCount: number }> }) {}

  public async getLifetimeStats(userId: string): Promise<LifetimeStatsRollup | null> {
    const res = await this.db.query(
      `SELECT * FROM user_lifetime_stats WHERE user_id = $1`,
      [userId]
    );
    if (!res.rows || res.rows.length === 0) return null;
    const r: any = res.rows[0];
    return {
      userId: r.user_id,
      totalCompletedTrades: Number(r.total_completed_trades || 0),
      winningTrades: Number(r.winning_trades || 0),
      losingTrades: Number(r.losing_trades || 0),
      lifetimeGrossPnlPaise: BigInt(r.lifetime_gross_pnl || 0),
      lifetimeChargesPaise: BigInt(r.lifetime_charges_paid || 0),
      lifetimeNetPnlPaise: BigInt(r.lifetime_net_pnl || 0),
      updatedAt: Number(r.updated_at || Date.now()),
    };
  }

  public async incrementTradeStats(params: {
    userId: string;
    grossPnlPaise: bigint | number;
    chargesPaise: bigint | number;
    isWin: boolean;
  }): Promise<void> {
    const now = Date.now();
    const gross = BigInt(params.grossPnlPaise);
    const charges = BigInt(params.chargesPaise);
    const net = gross - charges;
    const winInc = params.isWin ? 1 : 0;
    const lossInc = params.isWin ? 0 : 1;

    await this.db.query(
      `
      INSERT INTO user_lifetime_stats (
        user_id, total_completed_trades, winning_trades, losing_trades,
        lifetime_gross_pnl, lifetime_charges_paid, lifetime_net_pnl, updated_at
      ) VALUES ($1, 1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (user_id) DO UPDATE SET
        total_completed_trades = user_lifetime_stats.total_completed_trades + 1,
        winning_trades = user_lifetime_stats.winning_trades + $2,
        losing_trades = user_lifetime_stats.losing_trades + $3,
        lifetime_gross_pnl = user_lifetime_stats.lifetime_gross_pnl + $4,
        lifetime_charges_paid = user_lifetime_stats.lifetime_charges_paid + $5,
        lifetime_net_pnl = user_lifetime_stats.lifetime_net_pnl + $6,
        updated_at = $7
    `,
      [
        params.userId,
        winInc,
        lossInc,
        gross.toString(),
        charges.toString(),
        net.toString(),
        now,
      ]
    );
  }

  public async recalculateLifetimeStats(userId: string): Promise<LifetimeStatsRollup> {
    const now = Date.now();
    const res = await this.db.query(
      `
      SELECT
        COUNT(*)::int as total,
        COUNT(CASE WHEN gross_pnl > 0 THEN 1 END)::int as wins,
        COUNT(CASE WHEN gross_pnl < 0 THEN 1 END)::int as losses,
        COALESCE(SUM(gross_pnl), 0) as sum_gross,
        COALESCE(SUM(charges), 0) as sum_charges,
        COALESCE(SUM(net_pnl), 0) as sum_net
      FROM trade_closures WHERE user_id = $1
    `,
      [userId]
    );

    const r: any = res.rows[0] || {};
    const total = Number(r.total || 0);
    const wins = Number(r.wins || 0);
    const losses = Number(r.losses || 0);
    const gross = BigInt(r.sum_gross || 0);
    const charges = BigInt(r.sum_charges || 0);
    const net = BigInt(r.sum_net || 0);

    await this.db.query(
      `
      INSERT INTO user_lifetime_stats (
        user_id, total_completed_trades, winning_trades, losing_trades,
        lifetime_gross_pnl, lifetime_charges_paid, lifetime_net_pnl, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (user_id) DO UPDATE SET
        total_completed_trades = $2,
        winning_trades = $3,
        losing_trades = $4,
        lifetime_gross_pnl = $5,
        lifetime_charges_paid = $6,
        lifetime_net_pnl = $7,
        updated_at = $8
    `,
      [
        userId,
        total,
        wins,
        losses,
        gross.toString(),
        charges.toString(),
        net.toString(),
        now,
      ]
    );

    return {
      userId,
      totalCompletedTrades: total,
      winningTrades: wins,
      losingTrades: losses,
      lifetimeGrossPnlPaise: gross,
      lifetimeChargesPaise: charges,
      lifetimeNetPnlPaise: net,
      updatedAt: now,
    };
  }
}
