import { randomUUID } from 'node:crypto';
import type { BrokerId } from '../config.js';
import type { IDatabase } from '../db/database.js';
import { hashOpaqueState } from './token-vault.js';

export type BrokerConnectionStatus = 'ACTIVE' | 'EXPIRED' | 'REVOKED';

export interface BrokerConnectionRow {
  id: string;
  userId: string;
  broker: BrokerId;
  encryptedAccessToken: string;
  iv: string;
  authTag: string;
  keyVersion: number;
  status: BrokerConnectionStatus;
  expiresAt: number | null;
  connectedAt: number;
  revokedAt: number | null;
  brokerUserId: string | null;
  grantedScopes: string | null;
}

export interface BrokerConnectionPublic {
  id: string;
  broker: BrokerId;
  status: BrokerConnectionStatus;
  connectedAt: number;
  expiresAt: number | null;
  brokerUserId: string | null;
}

export type BrokerAuthMode = 'BYO' | 'PARTNER';

export interface BrokerUserAppRow {
  id: string;
  userId: string;
  broker: BrokerId;
  encryptedClientId: string;
  clientIdIv: string;
  clientIdTag: string;
  encryptedClientSecret: string;
  clientSecretIv: string;
  clientSecretTag: string;
  keyVersion: number;
  createdAt: number;
  updatedAt: number;
  revokedAt: number | null;
}

export interface UpsertUserAppInput {
  userId: string;
  broker: BrokerId;
  encryptedClientId: string;
  clientIdIv: string;
  clientIdTag: string;
  encryptedClientSecret: string;
  clientSecretIv: string;
  clientSecretTag: string;
  keyVersion: number;
}

function mapUserAppRow(row: any): BrokerUserAppRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    broker: String(row.broker) as BrokerId,
    encryptedClientId: String(row.encrypted_client_id),
    clientIdIv: String(row.client_id_iv),
    clientIdTag: String(row.client_id_tag),
    encryptedClientSecret: String(row.encrypted_client_secret),
    clientSecretIv: String(row.client_secret_iv),
    clientSecretTag: String(row.client_secret_tag),
    keyVersion: Number(row.key_version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
  };
}

function mapRow(row: any): BrokerConnectionRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    broker: String(row.broker) as BrokerId,
    encryptedAccessToken: String(row.encrypted_access_token),
    iv: String(row.iv),
    authTag: String(row.auth_tag),
    keyVersion: Number(row.key_version),
    status: String(row.status) as BrokerConnectionStatus,
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
    connectedAt: Number(row.connected_at),
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
    brokerUserId: row.broker_user_id ? String(row.broker_user_id) : null,
    grantedScopes: row.granted_scopes ? String(row.granted_scopes) : null,
  };
}

/** Strips every secret field. This is the ONLY shape allowed to leave the repository to routes. */
export function toPublicConnection(row: BrokerConnectionRow): BrokerConnectionPublic {
  return {
    id: row.id,
    broker: row.broker,
    status: row.status,
    connectedAt: row.connectedAt,
    expiresAt: row.expiresAt,
    brokerUserId: row.brokerUserId,
  };
}

export interface UpsertConnectionInput {
  userId: string;
  broker: BrokerId;
  encryptedAccessToken: string;
  iv: string;
  authTag: string;
  keyVersion: number;
  expiresAt: number | null;
  brokerUserId?: string | null;
  grantedScopes?: string[] | null;
}

export class BrokerRepository {
  constructor(private readonly db: IDatabase) {}

  /**
   * Creates a new ACTIVE connection, revoking any previously ACTIVE one for the same user+broker.
   * Done in a transaction so a reconnect can never leave two ACTIVE rows (which the partial unique
   * index would reject anyway) or zero rows on failure.
   */
  async upsertActiveConnection(input: UpsertConnectionInput): Promise<BrokerConnectionPublic> {
    const now = Date.now();
    const id = randomUUID();

    return this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE broker_connections
            SET status = 'REVOKED', revoked_at = $1
          WHERE user_id = $2 AND broker = $3 AND status = 'ACTIVE'`,
        [now, input.userId, input.broker]
      );

      await tx.query(
        `INSERT INTO broker_connections
           (id, user_id, broker, encrypted_access_token, iv, auth_tag, key_version,
            status, expires_at, connected_at, revoked_at, broker_user_id, granted_scopes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE',$8,$9,NULL,$10,$11)`,
        [
          id,
          input.userId,
          input.broker,
          input.encryptedAccessToken,
          input.iv,
          input.authTag,
          input.keyVersion,
          input.expiresAt,
          now,
          input.brokerUserId ?? null,
          input.grantedScopes && input.grantedScopes.length > 0 ? input.grantedScopes.join(',') : null,
        ]
      );

      return {
        id,
        broker: input.broker,
        status: 'ACTIVE' as const,
        connectedAt: now,
        expiresAt: input.expiresAt,
        brokerUserId: input.brokerUserId ?? null,
      };
    });
  }

  async findActive(userId: string, broker: BrokerId): Promise<BrokerConnectionRow | null> {
    const res = await this.db.query(
      `SELECT * FROM broker_connections
        WHERE user_id = $1 AND broker = $2 AND status = 'ACTIVE'
        LIMIT 1`,
      [userId, broker]
    );
    return res.rows.length > 0 ? mapRow(res.rows[0]) : null;
  }

  async findAnyActive(userId: string): Promise<BrokerConnectionRow | null> {
    const res = await this.db.query(
      `SELECT * FROM broker_connections
        WHERE user_id = $1 AND status = 'ACTIVE'
        ORDER BY connected_at DESC
        LIMIT 1`,
      [userId]
    );
    return res.rows.length > 0 ? mapRow(res.rows[0]) : null;
  }

  async listForUser(userId: string): Promise<BrokerConnectionPublic[]> {
    const res = await this.db.query(
      `SELECT * FROM broker_connections
        WHERE user_id = $1 AND status <> 'REVOKED'
        ORDER BY connected_at DESC`,
      [userId]
    );
    return res.rows.map((r: any) => toPublicConnection(mapRow(r)));
  }

  async markStatus(id: string, status: BrokerConnectionStatus, revoked = false): Promise<void> {
    await this.db.query(
      `UPDATE broker_connections
          SET status = $1, revoked_at = CASE WHEN $2 THEN $3 ELSE revoked_at END
        WHERE id = $4`,
      [status, revoked, revoked ? Date.now() : null, id]
    );
  }

  /** Revokes every ACTIVE connection for a user. Returns the rows that were revoked. */
  async revokeAllForUser(userId: string): Promise<BrokerConnectionRow[]> {
    const res = await this.db.query(
      `SELECT * FROM broker_connections WHERE user_id = $1 AND status = 'ACTIVE'`,
      [userId]
    );
    const rows = res.rows.map((r: any) => mapRow(r));
    if (rows.length > 0) {
      await this.db.query(
        `UPDATE broker_connections SET status = 'REVOKED', revoked_at = $1
          WHERE user_id = $2 AND status = 'ACTIVE'`,
        [Date.now(), userId]
      );
    }
    return rows;
  }

  /** Hard-deletes a user's connections and BYO app credentials. Used by account deletion after best-effort revoke. */
  async deleteAllForUser(userId: string): Promise<number> {
    const res = await this.db.query(`DELETE FROM broker_connections WHERE user_id = $1`, [userId]);
    await this.db.query(`DELETE FROM broker_user_apps WHERE user_id = $1`, [userId]);
    await this.db.query(`DELETE FROM broker_oauth_states WHERE user_id = $1`, [userId]);
    return res.rowCount ?? 0;
  }

  // ---------------------------------------------------------------------------------------------
  // Per-user BYO broker apps (encrypted client_id + client_secret)
  // ---------------------------------------------------------------------------------------------

  async upsertUserApp(input: UpsertUserAppInput): Promise<{ id: string; broker: BrokerId; createdAt: number; updatedAt: number }> {
    const now = Date.now();
    const id = randomUUID();

    return this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE broker_user_apps
            SET revoked_at = $1, updated_at = $1
          WHERE user_id = $2 AND broker = $3 AND revoked_at IS NULL`,
        [now, input.userId, input.broker]
      );

      await tx.query(
        `INSERT INTO broker_user_apps
           (id, user_id, broker, encrypted_client_id, client_id_iv, client_id_tag,
            encrypted_client_secret, client_secret_iv, client_secret_tag, key_version,
            created_at, updated_at, revoked_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,NULL)`,
        [
          id,
          input.userId,
          input.broker,
          input.encryptedClientId,
          input.clientIdIv,
          input.clientIdTag,
          input.encryptedClientSecret,
          input.clientSecretIv,
          input.clientSecretTag,
          input.keyVersion,
          now,
        ]
      );

      return { id, broker: input.broker, createdAt: now, updatedAt: now };
    });
  }

  async findActiveUserApp(userId: string, broker: BrokerId): Promise<BrokerUserAppRow | null> {
    const res = await this.db.query(
      `SELECT * FROM broker_user_apps
        WHERE user_id = $1 AND broker = $2 AND revoked_at IS NULL
        ORDER BY updated_at DESC
        LIMIT 1`,
      [userId, broker]
    );
    return res.rows.length > 0 ? mapUserAppRow(res.rows[0]) : null;
  }

  async listActiveUserApps(userId: string): Promise<BrokerUserAppRow[]> {
    const res = await this.db.query(
      `SELECT * FROM broker_user_apps
        WHERE user_id = $1 AND revoked_at IS NULL
        ORDER BY updated_at DESC`,
      [userId]
    );
    return res.rows.map((r: any) => mapUserAppRow(r));
  }

  async deleteUserApp(userId: string, broker: BrokerId): Promise<number> {
    const res = await this.db.query(
      `DELETE FROM broker_user_apps WHERE user_id = $1 AND broker = $2`,
      [userId, broker]
    );
    return res.rowCount ?? 0;
  }

  async findUserEmail(userId: string): Promise<string | null> {
    const res = await this.db.query(`SELECT email FROM users WHERE id = $1 LIMIT 1`, [userId]);
    const email = res.rows[0]?.email;
    return typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null;
  }

  async countActiveSessions(): Promise<number> {
    const res = await this.db.query(`SELECT COUNT(*) AS c FROM broker_connections WHERE status = 'ACTIVE'`);
    return Number(res.rows[0]?.c ?? 0);
  }

  async countDistinctActiveUsers(): Promise<number> {
    const res = await this.db.query(
      `SELECT COUNT(DISTINCT user_id) AS c FROM broker_connections WHERE status = 'ACTIVE'`
    );
    return Number(res.rows[0]?.c ?? 0);
  }

  // ---------------------------------------------------------------------------------------------
  // OAuth state nonces
  // ---------------------------------------------------------------------------------------------

  /**
   * Stores the SHA-256 of the state, never the state itself, so a database read cannot be replayed
   * as a valid callback. Always bound to a user and short-lived.
   */
  async createOAuthState(input: {
    state: string;
    userId: string;
    broker: BrokerId;
    redirectUri?: string;
    codeVerifier?: string;
    authMode?: BrokerAuthMode;
    ttlMs?: number;
  }): Promise<void> {
    const now = Date.now();
    const ttl = input.ttlMs ?? 10 * 60 * 1000;
    await this.db.query(
      `INSERT INTO broker_oauth_states
         (state_hash, user_id, broker, code_verifier, redirect_uri, auth_mode, created_at, expires_at, consumed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL)`,
      [
        hashOpaqueState(input.state),
        input.userId,
        input.broker,
        input.codeVerifier ?? null,
        input.redirectUri ?? null,
        input.authMode ?? 'PARTNER',
        now,
        now + ttl,
      ]
    );
  }

  /**
   * Atomically consumes a state. Returns null when the state is unknown, already used, expired, or
   * belongs to a different user. The conditional UPDATE is what makes replay impossible even if two
   * callbacks arrive simultaneously.
   */
  async consumeOAuthState(
    state: string,
    userId: string | null,
    broker?: BrokerId
  ): Promise<{ userId: string; broker: BrokerId; codeVerifier?: string; redirectUri?: string; authMode: BrokerAuthMode } | null> {
    const stateHash = hashOpaqueState(state);
    const now = Date.now();

    const res = await this.db.query(
      `UPDATE broker_oauth_states
          SET consumed_at = $1
        WHERE state_hash = $2
          AND consumed_at IS NULL
          AND expires_at > $1
        RETURNING user_id, broker, code_verifier, redirect_uri, auth_mode`,
      [now, stateHash]
    );

    if (res.rows.length === 0) return null;
    const row = res.rows[0];

    // User binding and broker binding are enforced after the atomic consume: the row is burned
    // either way, so an attacker who guesses a state cannot retry it.
    if (userId !== null && String(row.user_id) !== userId) return null;
    if (broker && String(row.broker) !== broker) return null;

    return {
      userId: String(row.user_id),
      broker: String(row.broker) as BrokerId,
      codeVerifier: row.code_verifier ? String(row.code_verifier) : undefined,
      redirectUri: row.redirect_uri ? String(row.redirect_uri) : undefined,
      authMode: (String(row.auth_mode || 'PARTNER').toUpperCase() === 'BYO' ? 'BYO' : 'PARTNER') as BrokerAuthMode,
    };
  }

  async purgeExpiredOAuthStates(olderThanMs = 24 * 60 * 60 * 1000): Promise<number> {
    const res = await this.db.query(`DELETE FROM broker_oauth_states WHERE expires_at < $1`, [
      Date.now() - olderThanMs,
    ]);
    return res.rowCount ?? 0;
  }
}
