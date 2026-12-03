-- Migration 015: Per-user Bring-Your-Own (BYO) broker app credentials (AES-256-GCM encrypted)
--
-- Allows each user to register their own developer API key + secret for read-only market data
-- without requiring platform-wide partner OAuth approval. Secrets are encrypted with the same
-- BrokerTokenVault (AES-256-GCM, key-versioned) and never logged or returned in API responses.

CREATE TABLE IF NOT EXISTS broker_user_apps (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    broker VARCHAR(16) NOT NULL,
    encrypted_client_id TEXT NOT NULL,
    client_id_iv VARCHAR(64) NOT NULL,
    client_id_tag VARCHAR(64) NOT NULL,
    encrypted_client_secret TEXT NOT NULL,
    client_secret_iv VARCHAR(64) NOT NULL,
    client_secret_tag VARCHAR(64) NOT NULL,
    key_version INT NOT NULL DEFAULT 1,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    revoked_at BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_broker_user_apps_active
    ON broker_user_apps(user_id, broker)
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_broker_user_apps_user
    ON broker_user_apps(user_id, revoked_at);

-- Track whether an OAuth state was initiated using the user's BYO key or the platform partner app.
ALTER TABLE broker_oauth_states
    ADD COLUMN IF NOT EXISTS auth_mode VARCHAR(16) NOT NULL DEFAULT 'PARTNER';
