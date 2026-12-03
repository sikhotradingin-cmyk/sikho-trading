-- 012_polyglot_financial_partitions.sql
-- Optimizations for 100K Concurrent Users: Lifetime Stats Rollup & Partitioned Indexes

CREATE TABLE IF NOT EXISTS user_lifetime_stats (
  user_id VARCHAR(128) PRIMARY KEY,
  total_completed_trades INT NOT NULL DEFAULT 0,
  winning_trades INT NOT NULL DEFAULT 0,
  losing_trades INT NOT NULL DEFAULT 0,
  lifetime_gross_pnl BIGINT NOT NULL DEFAULT 0,
  lifetime_charges_paid BIGINT NOT NULL DEFAULT 0,
  lifetime_net_pnl BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);

-- Fast lookup indexes for SL/TP evaluation and order matching under high concurrent volume
CREATE INDEX IF NOT EXISTS idx_orders_user_status_created 
  ON orders(account_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_instrument_status 
  ON orders(global_instrument_id, status);

CREATE INDEX IF NOT EXISTS idx_positions_account_instrument 
  ON positions(account_id, global_instrument_id);

-- Monthly partition range indexes for rolling 30-day purge and archival
CREATE INDEX IF NOT EXISTS idx_trade_closures_exited_at_range 
  ON trade_closures(exited_at DESC);
