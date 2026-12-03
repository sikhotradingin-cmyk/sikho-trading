import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BrokerTokenVault,
  TokenDecryptError,
  TokenVaultKeyError,
  decodeKeyMaterial,
  generateKeyMaterial,
  hashOpaqueState,
  safeEqual,
} from './token-vault.js';

const KEY_A = Buffer.alloc(32, 0x11).toString('base64');
const KEY_B = Buffer.alloc(32, 0x22).toString('base64');
const KEY_C = Buffer.alloc(32, 0x33).toString('base64');

test('vault: rejects missing, malformed and wrong-length key material', () => {
  assert.throws(() => decodeKeyMaterial(undefined, 'K'), TokenVaultKeyError);
  assert.throws(() => decodeKeyMaterial('   ', 'K'), TokenVaultKeyError);
  // 16 bytes: AES-128 length, not acceptable for AES-256.
  assert.throws(() => decodeKeyMaterial(Buffer.alloc(16, 1).toString('base64'), 'K'), TokenVaultKeyError);
  // 64 bytes: too long.
  assert.throws(() => decodeKeyMaterial(Buffer.alloc(64, 1).toString('base64'), 'K'), TokenVaultKeyError);
  // Round-trips a generated key.
  assert.equal(decodeKeyMaterial(generateKeyMaterial(), 'K').length, 32);
});

test('vault: fromEnv fails fast when no key is configured', () => {
  assert.throws(() => BrokerTokenVault.fromEnv({}), TokenVaultKeyError);
  // A blank value is treated as missing, not as a zero key.
  assert.throws(() => BrokerTokenVault.fromEnv({ BROKER_TOKEN_ENC_KEY: '   ' }), TokenVaultKeyError);
});

test('vault: round-trips a token and produces non-deterministic ciphertext', () => {
  const vault = new BrokerTokenVault({ keys: new Map([[1, KEY_A]]) });
  const token = 'fyers-access-token-abcdef123456';

  const first = vault.encrypt(token);
  const second = vault.encrypt(token);

  // Same plaintext must never produce the same ciphertext (fresh IV per call).
  assert.notEqual(first.ciphertextB64, second.ciphertextB64);
  assert.notEqual(first.ivB64, second.ivB64);
  assert.equal(first.keyVersion, 1);

  assert.equal(
    vault.decrypt({
      ciphertextB64: first.ciphertextB64,
      ivB64: first.ivB64,
      authTagB64: first.authTagB64,
      keyVersion: first.keyVersion,
    }),
    token
  );
});

test('vault: plaintext never appears in the stored envelope', () => {
  const vault = new BrokerTokenVault({ keys: new Map([[1, KEY_A]]) });
  const token = 'SUPER-SECRET-BROKER-TOKEN-9182736455';
  const sealed = vault.encrypt(token);

  for (const part of [sealed.ciphertextB64, sealed.ivB64, sealed.authTagB64]) {
    assert.equal(part.includes(token), false);
    assert.equal(Buffer.from(part, 'base64').toString('utf8').includes(token), false);
  }
});

test('vault: tampering with ciphertext, IV or auth tag is detected', () => {
  const vault = new BrokerTokenVault({ keys: new Map([[1, KEY_A]]) });
  const sealed = vault.encrypt('token-to-protect');
  const flip = (b64: string): string => {
    const buf = Buffer.from(b64, 'base64');
    buf[0] ^= 0xff;
    return buf.toString('base64');
  };

  assert.throws(
    () => vault.decrypt({ ...sealed, ciphertextB64: flip(sealed.ciphertextB64) } as any),
    TokenDecryptError
  );
  assert.throws(
    () => vault.decrypt({ ...sealed, ivB64: flip(sealed.ivB64) } as any),
    TokenDecryptError
  );
  assert.throws(
    () => vault.decrypt({ ...sealed, authTagB64: flip(sealed.authTagB64) } as any),
    TokenDecryptError
  );
});

test('vault: a token sealed under one key cannot be read with another', () => {
  const first = new BrokerTokenVault({ keys: new Map([[1, KEY_A]]) });
  const second = new BrokerTokenVault({ keys: new Map([[1, KEY_B]]) });
  const sealed = first.encrypt('cross-key-token');

  assert.throws(() => second.decrypt(sealed as any), TokenDecryptError);
});

test('vault: key rotation keeps old rows readable and writes with the newest version', () => {
  // Phase 1: only version 1 exists.
  const v1Only = new BrokerTokenVault({ keys: new Map([[1, KEY_A]]) });
  const legacy = v1Only.encrypt('legacy-token');
  assert.equal(legacy.keyVersion, 1);

  // Phase 2: operator adds version 2 (rotation). Both keys are configured.
  const rotated = new BrokerTokenVault({
    keys: new Map([
      [1, KEY_A],
      [2, KEY_B],
    ]),
  });
  assert.equal(rotated.currentVersion, 2);

  // The old row still decrypts with its original version...
  assert.equal(rotated.decrypt(legacy as any), 'legacy-token');
  assert.equal(rotated.needsRotation(legacy.keyVersion), true);

  // ...and new writes use version 2.
  const fresh = rotated.encrypt('fresh-token');
  assert.equal(fresh.keyVersion, 2);
  assert.equal(rotated.needsRotation(fresh.keyVersion), false);

  // Phase 3: version 1 removed entirely. The legacy row becomes unreadable and says so clearly.
  const v2Only = new BrokerTokenVault({ keys: new Map([[2, KEY_B]]) });
  assert.equal(v2Only.decrypt(fresh as any), 'fresh-token');
  assert.throws(() => v2Only.decrypt(legacy as any), TokenVaultKeyError);

  // The rotation helper re-seals under the current version.
  const rotatedToken = v2Only.rotate(rotated.decrypt(fresh as any));
  assert.equal(rotatedToken.keyVersion, 2);
});

test('vault: versioned env keys override the base key and pick the highest version', () => {
  const vault = BrokerTokenVault.fromEnv({
    BROKER_TOKEN_ENC_KEY: KEY_A,
    BROKER_TOKEN_ENC_KEY_2: KEY_B,
    BROKER_TOKEN_ENC_KEY_7: KEY_C,
  });
  assert.equal(vault.currentVersion, 7);
  assert.equal(vault.encrypt('x').keyVersion, 7);
});

test('vault: rejects an invalid version number', () => {
  assert.throws(() => new BrokerTokenVault({ keys: new Map([[0, KEY_A]]) }), TokenVaultKeyError);
  assert.throws(() => new BrokerTokenVault({ keys: new Map([[1, 'not-base64!!!']]) }), TokenVaultKeyError);
});

test('vault: refuses to encrypt an empty token', () => {
  const vault = new BrokerTokenVault({ keys: new Map([[1, KEY_A]]) });
  assert.throws(() => vault.encrypt(''), TokenDecryptError);
});

test('opaque state hashing is deterministic and does not leak the state', () => {
  const state = 'state-abc-123';
  const hash = hashOpaqueState(state);
  assert.equal(hash, hashOpaqueState(state));
  assert.equal(hash.includes(state), false);
  assert.equal(hash.length, 64);
});

test('safeEqual compares without an early exit on length mismatch', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
});
