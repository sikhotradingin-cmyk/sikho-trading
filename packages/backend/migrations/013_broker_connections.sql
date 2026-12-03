-- Migration 013: Per-user broker connections for LIVE market data (read-only)
--
-- Every column is additive. Nothing existing is altered destructively: `orders` and `positions`
-- gain a nullable-with-default `data_source` so historical rows keep meaning PRACTICE.
--
-- SECURITY: `encrypted_access_token` is only ever AES-256-GCM ciphertext. Broker passwords, PINs
-- and TOTP secrets are never stored anywhere in this schema or in the application at all.

CREATE TABLE IF NOT EXISTS broker_connections (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    broker VARCHAR(16) NOT NULL,
    -- AES-256-GCM detached-format blobs (base64). The IV/auth tag are stored separately so a
    -- future re-key can migrate ciphertext without decrypting into the same row shape.
    encrypted_access_token TEXT NOT NULL,
    iv VARCHAR(64) NOT NULL,
    auth_tag VARCHAR(64) NOT NULL,
    -- Identifies which BROKER_TOKEN_ENC_KEY_<version> produced this ciphertext, enabling
    -- rotation: rows keep decrypting with their original key while new writes use the newest.
    key_version INT NOT NULL DEFAULT 1,
    status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
    expires_at BIGINT,
    connected_at BIGINT NOT NULL,
    revoked_at BIGINT,
    -- Which broker-side account this token belongs to. Used only for display and to prevent
    -- accidentally binding one user's token to a different broker profile.
    broker_user_id VARCHAR(128),
    -- Read-only scopes actually granted by the broker, comma-separated.
    granted_scopes TEXT
);

-- One ACTIVE connection per (user, broker). Revoked/expired rows stay for the audit trail.
CREATE UNIQUE INDEX IF NOT EXISTS uq_broker_connections_active
    ON broker_connections(user_id, broker)
    WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_broker_connections_user
    ON broker_connections(user_id, status);

CREATE INDEX IF NOT EXISTS idx_broker_connections_broker_status
    ON broker_connections(broker, status);

-- OAuth state nonces: single-use, user-bound, short TTL. Stored server-side so a replayed or
-- attacker-supplied state can never be validated purely from its signature.
CREATE TABLE IF NOT EXISTS broker_oauth_states (
    state_hash VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    broker VARCHAR(16) NOT NULL,
    code_verifier VARCHAR(128),
    redirect_uri VARCHAR(512),
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    consumed_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_broker_oauth_states_expiry
    ON broker_oauth_states(expires_at);

CREATE INDEX IF NOT EXISTS idx_broker_oauth_states_user
    ON broker_oauth_states(user_id, broker);

-- Provenance for fills. Default keeps every historical row correctly classified as practice.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS data_source VARCHAR(16) NOT NULL DEFAULT 'PRACTICE';
ALTER TABLE positions ADD COLUMN IF NOT EXISTS data_source VARCHAR(16) NOT NULL DEFAULT 'PRACTICE';

CREATE INDEX IF NOT EXISTS idx_orders_data_source ON orders(data_source);
