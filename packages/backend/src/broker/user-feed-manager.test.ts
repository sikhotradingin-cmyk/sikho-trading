import assert from 'node:assert/strict';
import test from 'node:test';
import { BrokerRepository } from './broker-repository.js';
import { MockBrokerProvider, MockFeed } from './mock-broker.test-helper.js';
import { BrokerTokenVault } from './token-vault.js';
import {
  NoActiveConnectionError,
  SessionCapExceededError,
  UserFeedManager,
} from './user-feed-manager.js';
import { createTestDatabase } from './test-db.test-helper.js';
import type { BrokerId } from '../config.js';

const KEY = Buffer.alloc(32, 0x5a).toString('base64');

interface Harness {
  db: Awaited<ReturnType<typeof createTestDatabase>>;
  repo: BrokerRepository;
  vault: BrokerTokenVault;
  provider: MockBrokerProvider;
  manager: UserFeedManager;
  close: () => Promise<void>;
}

async function makeHarness(options: { maxSessions?: number; maxSubs?: number } = {}): Promise<Harness> {
  const db = await createTestDatabase();
  const repo = new BrokerRepository(db);
  const vault = new BrokerTokenVault({ keys: new Map([[1, KEY]]) });
  const provider = new MockBrokerProvider({ broker: 'FYERS', expectedToken: 'tok', issuedToken: 'tok' });
  const manager = new UserFeedManager({
    repository: repo,
    vault,
    providers: new Map<BrokerId, any>([['FYERS', provider]]),
    maxSessions: options.maxSessions ?? 100,
    idleTimeoutMs: 60_000,
    maxSubscriptionsPerUser: options.maxSubs ?? 200,
    reconnectBaseMs: 1,
    reconnectMaxMs: 5,
  });
  return {
    db,
    repo,
    vault,
    provider,
    manager,
    close: async () => {
      await manager.closeAll();
      await db.close();
    },
  };
}

/** Inserts an ACTIVE connection so the manager has something to decrypt. */
async function connectUser(h: Harness, userId: string, plaintextToken = 'tok'): Promise<void> {
  const sealed = h.vault.encrypt(plaintextToken);
  await h.repo.upsertActiveConnection({
    userId,
    broker: 'FYERS',
    encryptedAccessToken: sealed.ciphertextB64,
    iv: sealed.ivB64,
    authTag: sealed.authTagB64,
    keyVersion: sealed.keyVersion,
    expiresAt: null,
    brokerUserId: `fy-${userId}`,
    grantedScopes: ['data'],
  });
}

// =================================================================================================
// DATA ISOLATION — the licensing-critical guarantees
// =================================================================================================

test('isolation: user A tick never reaches user B quote context', async () => {
  const h = await makeHarness();
  try {
    await connectUser(h, 'userA');
    await connectUser(h, 'userB');

    await h.manager.ensureSession('userA', ['NSE:RELIANCE:1']);
    await h.manager.ensureSession('userB', ['NSE:TCS:2']);

    assert.equal(h.provider.feeds.length, 2, 'each user must get their own feed/socket');

    const feedA = h.provider.feeds[0] as MockFeed;
    const feedB = h.provider.feeds[1] as MockFeed;
    assert.notEqual(feedA, feedB);

    // A's private tick.
    feedA.emitTick('NSE:RELIANCE:1', 2900);

    // A sees it...
    assert.equal(h.manager.getQuote('userA', 'NSE:RELIANCE:1')?.ltp, 2900);
    // ...and B does not, on any instrument id.
    assert.equal(h.manager.getQuote('userB', 'NSE:RELIANCE:1'), null);
    assert.equal(h.manager.getQuote('userB', 'NSE:TCS:2'), null);

    // B's own tick stays B's.
    feedB.emitTick('NSE:TCS:2', 3500);
    assert.equal(h.manager.getQuote('userB', 'NSE:TCS:2')?.ltp, 3500);
    assert.equal(h.manager.getQuote('userA', 'NSE:TCS:2'), null);
  } finally {
    await h.close();
  }
});

test('isolation: quote maps are per-user copies, not shared references', async () => {
  const h = await makeHarness();
  try {
    await connectUser(h, 'userA');
    await connectUser(h, 'userB');
    await h.manager.ensureSession('userA', ['NSE:X:1']);
    await h.manager.ensureSession('userB', ['NSE:X:1']);

    (h.provider.feeds[0] as MockFeed).emitTick('NSE:X:1', 111);
    (h.provider.feeds[1] as MockFeed).emitTick('NSE:X:1', 222);

    // Same instrument id, different users, different prices. This is exactly the case a shared
    // quote cache would corrupt.
    assert.equal(h.manager.getQuote('userA', 'NSE:X:1')?.ltp, 111);
    assert.equal(h.manager.getQuote('userB', 'NSE:X:1')?.ltp, 222);

    const copyA = h.manager.getQuoteMapCopy('userA');
    copyA.set('NSE:INJECTED:9', {} as any);
    // Mutating the returned copy must not affect the live session.
    assert.equal(h.manager.getQuote('userA', 'NSE:INJECTED:9'), null);
  } finally {
    await h.close();
  }
});

test('isolation: broker ticks are never written to the database or shared tables', async () => {
  const h = await makeHarness();
  try {
    await connectUser(h, 'userA');
    await h.manager.ensureSession('userA', ['NSE:HDFC:3']);
    (h.provider.feeds[0] as MockFeed).emitTick('NSE:HDFC:3', 1700.55);

    // No market-data table may contain the tick. `instruments`, `orders`, `positions` are the only
    // shared market/simulation tables and none of them store a live price.
    const instruments = await h.db.query(`SELECT * FROM instruments WHERE token = 'HDFC_API_TEST'`);
    assert.equal(instruments.rows.length, 0);

    const orders = await h.db.query(`SELECT COUNT(*) AS c FROM orders`);
    assert.equal(Number(orders.rows[0].c), 0, 'a live tick must never create an order row');

    const positions = await h.db.query(`SELECT COUNT(*) AS c FROM positions`);
    assert.equal(Number(positions.rows[0].c), 0, 'a live tick must never create a position row');
  } finally {
    await h.close();
  }
});

test('isolation: closing a session drops that user cached ticks', async () => {
  const h = await makeHarness();
  try {
    await connectUser(h, 'userA');
    await connectUser(h, 'userB');
    await h.manager.ensureSession('userA', ['NSE:A:1']);
    await h.manager.ensureSession('userB', ['NSE:B:2']);

    (h.provider.feeds[0] as MockFeed).emitTick('NSE:A:1', 100);
    (h.provider.feeds[1] as MockFeed).emitTick('NSE:B:2', 200);

    await h.manager.closeSession('userA');

    assert.equal(h.manager.getQuote('userA', 'NSE:A:1'), null, 'closed session must not serve quotes');
    assert.equal(h.manager.getQuote('userB', 'NSE:B:2')?.ltp, 200, 'other users are unaffected');
    assert.equal((h.provider.feeds[0] as MockFeed).closed, true, 'the feed socket must be closed');
  } finally {
    await h.close();
  }
});

// =================================================================================================
// MODE / ELIGIBILITY
// =================================================================================================

test('a user with no ACTIVE connection cannot open a live session', async () => {
  const h = await makeHarness();
  try {
    await assert.rejects(
      () => h.manager.ensureSession('ghost', ['NSE:X:1']),
      (err: any) => err instanceof NoActiveConnectionError
    );
    assert.equal(h.manager.getStatus('ghost').state, 'IDLE');
    assert.equal(h.provider.feeds.length, 0);
  } finally {
    await h.close();
  }
});

test('a REVOKED connection cannot be used to open a live session', async () => {
  const h = await makeHarness();
  try {
    await connectUser(h, 'userA');
    const active = await h.repo.findActive('userA', 'FYERS');
    assert.ok(active);
    await h.repo.markStatus(active!.id, 'REVOKED', true);

    await assert.rejects(
      () => h.manager.ensureSession('userA', ['NSE:X:1']),
      (err: any) => err instanceof NoActiveConnectionError
    );
  } finally {
    await h.close();
  }
});

test('an already-expired connection is marked EXPIRED without opening a socket', async () => {
  const h = await makeHarness();
  try {
    const sealed = h.vault.encrypt('tok');
    await h.repo.upsertActiveConnection({
      userId: 'userA',
      broker: 'FYERS',
      encryptedAccessToken: sealed.ciphertextB64,
      iv: sealed.ivB64,
      authTag: sealed.authTagB64,
      keyVersion: sealed.keyVersion,
      expiresAt: Date.now() - 1000,
    });

    await assert.rejects(
      () => h.manager.ensureSession('userA', ['NSE:X:1']),
      (err: any) => err instanceof NoActiveConnectionError
    );
    assert.equal(h.provider.feeds.length, 0, 'no broker socket should be opened for a dead token');
    assert.equal(await h.repo.findActive('userA', 'FYERS'), null, 'row must no longer be ACTIVE');
  } finally {
    await h.close();
  }
});

test('the global session cap is enforced', async () => {
  const h = await makeHarness({ maxSessions: 2 });
  try {
    for (const u of ['u1', 'u2', 'u3']) await connectUser(h, u);
    await h.manager.ensureSession('u1', ['NSE:A:1']);
    await h.manager.ensureSession('u2', ['NSE:A:2']);

    await assert.rejects(
      () => h.manager.ensureSession('u3', ['NSE:A:3']),
      (err: any) => err instanceof SessionCapExceededError
    );
    assert.equal(h.manager.activeSessionCount, 2);
  } finally {
    await h.close();
  }
});

test('per-user subscription count is bounded', async () => {
  const h = await makeHarness({ maxSubs: 3 });
  try {
    await connectUser(h, 'userA');
    const ids = ['NSE:A:1', 'NSE:A:2', 'NSE:A:3', 'NSE:A:4', 'NSE:A:5'];
    const status = await h.manager.ensureSession('userA', ids);
    assert.equal(status.subscriptions, 3, 'subscriptions must be clipped to the per-user cap');
  } finally {
    await h.close();
  }
});

// =================================================================================================
// TOKEN EXPIRY -> PRACTICE FALLBACK
// =================================================================================================

test('expired token: marks EXPIRED, clears quotes, notifies only that user, and closes the session', async () => {
  const h = await makeHarness();
  try {
    await connectUser(h, 'userA');
    await connectUser(h, 'userB');
    await h.manager.ensureSession('userA', ['NSE:A:1']);
    await h.manager.ensureSession('userB', ['NSE:B:2']);

    const expiredEvents: string[] = [];
    h.manager.setExpiryNotifier('userA', (reason) => expiredEvents.push(reason));

    (h.provider.feeds[0] as MockFeed).emitTick('NSE:A:1', 500);
    assert.equal(h.manager.getQuote('userA', 'NSE:A:1')?.ltp, 500);

    (h.provider.feeds[0] as MockFeed).expire('TOKEN_EXPIRED');
    // expiry handling is async
    await new Promise((r) => setTimeout(r, 20));

    assert.deepEqual(expiredEvents, ['TOKEN_EXPIRED'], 'user A must be told to fall back to PRACTICE');
    assert.equal(h.manager.getQuote('userA', 'NSE:A:1'), null, 'dead-token quotes must not be served');
    assert.equal(h.manager.hasLiveSession('userA'), false);
    assert.equal(await h.repo.findActive('userA', 'FYERS'), null, 'row must be EXPIRED');

    // User B is entirely unaffected.
    assert.equal(h.manager.hasLiveSession('userB'), true);
    assert.equal(h.manager.getStatus('userB').state, 'LIVE');
  } finally {
    await h.close();
  }
});

test('a 401 from the feed is treated as expiry, not as a retry loop', async () => {
  const h = await makeHarness();
  try {
    await connectUser(h, 'userA');
    await h.manager.ensureSession('userA', ['NSE:A:1']);
    const events: string[] = [];
    h.manager.setExpiryNotifier('userA', (r) => events.push(r));

    const err: any = new Error('unauthorized');
    err.status = 401;
    (h.provider.feeds[0] as MockFeed).fail(err);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(events.length, 1);
    assert.equal(h.manager.hasLiveSession('userA'), false);
    assert.equal(await h.repo.findActive('userA', 'FYERS'), null);
  } finally {
    await h.close();
  }
});

// =================================================================================================
// OAUTH STATE
// =================================================================================================

test('OAuth state: replay is rejected', async () => {
  const h = await makeHarness();
  try {
    await h.repo.createOAuthState({ state: 's1', userId: 'userA', broker: 'FYERS' });

    const first = await h.repo.consumeOAuthState('s1', null, 'FYERS');
    assert.ok(first);
    assert.equal(first!.userId, 'userA');

    const replay = await h.repo.consumeOAuthState('s1', null, 'FYERS');
    assert.equal(replay, null, 'a consumed state must never validate twice');
  } finally {
    await h.close();
  }
});

test('OAuth state: expired state is rejected', async () => {
  const h = await makeHarness();
  try {
    await h.repo.createOAuthState({ state: 's2', userId: 'userA', broker: 'FYERS', ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(await h.repo.consumeOAuthState('s2', null, 'FYERS'), null);
  } finally {
    await h.close();
  }
});

test('OAuth state: another user cannot claim a state', async () => {
  const h = await makeHarness();
  try {
    await h.repo.createOAuthState({ state: 's3', userId: 'userA', broker: 'FYERS' });

    const wrongUser = await h.repo.consumeOAuthState('s3', 'userB', 'FYERS');
    assert.equal(wrongUser, null, 'cross-user state must be rejected');

    // And the row is burned by that attempt, so it cannot be retried.
    const retry = await h.repo.consumeOAuthState('s3', 'userA', 'FYERS');
    assert.equal(retry, null, 'a failed cross-user attempt must also consume the state');
  } finally {
    await h.close();
  }
});

test('OAuth state: wrong broker is rejected', async () => {
  const h = await makeHarness();
  try {
    await h.repo.createOAuthState({ state: 's4', userId: 'userA', broker: 'FYERS' });
    assert.equal(await h.repo.consumeOAuthState('s4', null, 'UPSTOX'), null);
  } finally {
    await h.close();
  }
});

test('OAuth state: the raw state is never stored, only its hash', async () => {
  const h = await makeHarness();
  try {
    await h.repo.createOAuthState({ state: 'plaintext-state-value', userId: 'userA', broker: 'FYERS' });
    const rows = await h.db.query(`SELECT * FROM broker_oauth_states`);
    assert.equal(rows.rows.length, 1);
    const stored = JSON.stringify(rows.rows[0]);
    assert.equal(stored.includes('plaintext-state-value'), false, 'raw state must never be persisted');
  } finally {
    await h.close();
  }
});

// =================================================================================================
// ENCRYPTION AT REST + ACCOUNT DELETE
// =================================================================================================

test('token is encrypted at rest: the DB never holds the plaintext', async () => {
  const h = await makeHarness();
  try {
    const plaintext = 'fy-access-token-PLAINTEXT-MARKER-12345';
    await connectUser(h, 'userA', plaintext);

    const rows = await h.db.query(`SELECT * FROM broker_connections`);
    assert.equal(rows.rows.length, 1);
    const row = rows.rows[0];

    assert.notEqual(row.encrypted_access_token, plaintext);
    assert.equal(JSON.stringify(row).includes(plaintext), false, 'plaintext must not appear anywhere in the row');

    // And it decrypts back correctly.
    const recovered = h.vault.decrypt({
      ciphertextB64: row.encrypted_access_token,
      ivB64: row.iv,
      authTagB64: row.auth_tag,
      keyVersion: Number(row.key_version),
    });
    assert.equal(recovered, plaintext);
  } finally {
    await h.close();
  }
});

test('reconnecting the same broker replaces the ACTIVE row rather than duplicating it', async () => {
  const h = await makeHarness();
  try {
    await connectUser(h, 'userA', 'first-token');
    await connectUser(h, 'userA', 'second-token');

    const rows = await h.db.query(
      `SELECT status, COUNT(*) AS c FROM broker_connections GROUP BY status`
    );
    const active = rows.rows.find((r: any) => r.status === 'ACTIVE');
    const revoked = rows.rows.find((r: any) => r.status === 'REVOKED');
    assert.equal(Number(active?.c), 1, 'exactly one ACTIVE row per user+broker');
    assert.equal(Number(revoked?.c), 1, 'the previous connection is retained as REVOKED for audit');

    const activeRow = await h.repo.findActive('userA', 'FYERS');
    const decrypted = h.vault.decrypt({
      ciphertextB64: activeRow!.encryptedAccessToken,
      ivB64: activeRow!.iv,
      authTagB64: activeRow!.authTag,
      keyVersion: activeRow!.keyVersion,
    });
    assert.equal(decrypted, 'second-token');
  } finally {
    await h.close();
  }
});

test('account delete removes every broker connection for that user only', async () => {
  const h = await makeHarness();
  try {
    await connectUser(h, 'userA');
    await connectUser(h, 'userB');

    const revoked = await h.repo.revokeAllForUser('userA');
    assert.equal(revoked.length, 1);
    assert.equal(await h.repo.deleteAllForUser('userA'), 1);

    const remaining = await h.db.query(`SELECT user_id FROM broker_connections`);
    assert.equal(remaining.rows.length, 1);
    assert.equal(remaining.rows[0].user_id, 'userB', 'user B must be untouched');
  } finally {
    await h.close();
  }
});

test('rotate: a row re-sealed under the new key version still decrypts', async () => {
  const h = await makeHarness();
  try {
    await connectUser(h, 'userA', 'rotate-me');

    const row = await h.repo.findActive('userA', 'FYERS');
    const plaintext = h.vault.decrypt({
      ciphertextB64: row!.encryptedAccessToken,
      ivB64: row!.iv,
      authTagB64: row!.authTag,
      keyVersion: row!.keyVersion,
    });

    // Operator adds version 2 and the rotation job re-encrypts.
    const rotated = new BrokerTokenVault({
      keys: new Map([
        [1, KEY],
        [2, Buffer.alloc(32, 0x77).toString('base64')],
      ]),
    });
    const resealed = rotated.rotate(plaintext);
    assert.equal(resealed.keyVersion, 2);

    assert.equal(
      rotated.decrypt({
        ciphertextB64: resealed.ciphertextB64,
        ivB64: resealed.ivB64,
        authTagB64: resealed.authTagB64,
        keyVersion: resealed.keyVersion,
      }),
      'rotate-me'
    );
  } finally {
    await h.close();
  }
});
