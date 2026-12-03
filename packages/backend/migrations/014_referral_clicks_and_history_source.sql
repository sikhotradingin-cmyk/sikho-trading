-- Migration 014: Broker referral click telemetry & trade_closures data_source provenance
--
-- Additive only. Referral click rows store only (id, user_id, broker, created_at) so we can
-- measure affiliate link interest without tracking external browsing or personal details.

CREATE TABLE IF NOT EXISTS referral_clicks (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    broker VARCHAR(32) NOT NULL,
    created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_referral_clicks_user_time
    ON referral_clicks(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_referral_clicks_broker_time
    ON referral_clicks(broker, created_at DESC);

ALTER TABLE trade_closures ADD COLUMN IF NOT EXISTS data_source VARCHAR(16) NOT NULL DEFAULT 'PRACTICE';
