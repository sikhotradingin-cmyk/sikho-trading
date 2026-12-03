import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual, createHash } from 'node:crypto';

/**
 * AES-256-GCM envelope for broker access tokens.
 *
 * Design notes:
 *  - The key is supplied as base64 in BROKER_TOKEN_ENC_KEY. Versioned keys are supported via
 *    BROKER_TOKEN_ENC_KEY_<version> so rotation never requires a coordinated big-bang re-encrypt:
 *    existing rows carry their `key_version` and keep decrypting, new writes use the highest
 *    configured version.
 *  - A fresh 12-byte IV is generated per encryption. Reusing an IV with GCM is catastrophic, so
 *    the IV is never derived from the plaintext or the user id.
 *  - We store ciphertext, IV and auth tag in separate columns. Tampering with any of them makes
 *    decryption throw rather than silently return garbage.
 *  - This module never logs key material, plaintext tokens, IVs or tags.
 */

export const MIN_KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export interface SealedToken {
  ciphertextB64: string;
  ivB64: string;
  authTagB64: string;
  keyVersion: number;
}

export interface OpenTokenInput {
  ciphertextB64: string;
  ivB64: string;
  authTagB64: string;
  keyVersion: number;
}

export class TokenVaultKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenVaultKeyError';
  }
}

export class TokenDecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenDecryptError';
  }
}

/**
 * Parses base64 key material into exactly 32 bytes.
 * Accepts optional whitespace so Render dashboard pastes with a trailing newline still work.
 */
export function decodeKeyMaterial(raw: string | undefined, label: string): Buffer {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    throw new TokenVaultKeyError(`${label} is missing.`);
  }
  let buf: Buffer;
  try {
    buf = Buffer.from(trimmed, 'base64');
  } catch {
    throw new TokenVaultKeyError(`${label} is not valid base64.`);
  }
  if (buf.length !== MIN_KEY_BYTES) {
    throw new TokenVaultKeyError(
      `${label} must decode to exactly ${MIN_KEY_BYTES} bytes for AES-256-GCM (got ${buf.length}).`
    );
  }
  return buf;
}

/** Generates a compliant key for operators: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. */
export function generateKeyMaterial(): string {
  return randomBytes(MIN_KEY_BYTES).toString('base64');
}

export interface TokenVaultOptions {
  /**
   * Map of keyVersion -> base64 key material.
   * The highest version present is used for new encryptions.
   */
  keys: Map<number, string>;
}

export class BrokerTokenVault {
  private readonly keys: Map<number, Buffer> = new Map();
  public readonly currentVersion: number;

  constructor(options: TokenVaultOptions) {
    if (!options.keys || options.keys.size === 0) {
      throw new TokenVaultKeyError('BrokerTokenVault requires at least one encryption key.');
    }
    for (const [version, material] of options.keys) {
      if (!Number.isInteger(version) || version < 1) {
        throw new TokenVaultKeyError(`Invalid key version "${version}"; versions start at 1.`);
      }
      this.keys.set(version, decodeKeyMaterial(material, `BROKER_TOKEN_ENC_KEY (version ${version})`));
    }
    this.currentVersion = Math.max(...this.keys.keys());
  }

  /** Builds a vault from environment variables. Throws if no usable key is configured. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): BrokerTokenVault {
    const keys = new Map<number, string>();

    // Base key is version 1 for backward compatibility; versioned keys override/extend it.
    const base = env.BROKER_TOKEN_ENC_KEY;
    if (base && base.trim()) keys.set(1, base.trim());

    for (const [name, value] of Object.entries(env)) {
      const match = /^BROKER_TOKEN_ENC_KEY_(\d+)$/.exec(name);
      if (match && typeof value === 'string' && value.trim()) {
        keys.set(Number.parseInt(match[1], 10), value.trim());
      }
    }

    if (keys.size === 0) {
      throw new TokenVaultKeyError(
        'BROKER_TOKEN_ENC_KEY is required when BROKER_CONNECT_ENABLED=true. ' +
          'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"'
      );
    }
    return new BrokerTokenVault({ keys });
  }

  encrypt(plaintext: string): SealedToken {
    if (typeof plaintext !== 'string' || plaintext.length === 0) {
      throw new TokenDecryptError('Refusing to encrypt an empty token.');
    }
    const key = this.keys.get(this.currentVersion)!;
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_BYTES });
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      ciphertextB64: ciphertext.toString('base64'),
      ivB64: iv.toString('base64'),
      authTagB64: authTag.toString('base64'),
      keyVersion: this.currentVersion,
    };
  }

  decrypt(input: OpenTokenInput): string {
    const key = this.keys.get(input.keyVersion);
    if (!key) {
      throw new TokenVaultKeyError(
        `No key configured for version ${input.keyVersion}. The token cannot be read until ` +
          `BROKER_TOKEN_ENC_KEY_${input.keyVersion} is restored.`
      );
    }

    let ciphertext: Buffer;
    let iv: Buffer;
    let authTag: Buffer;
    try {
      ciphertext = Buffer.from(input.ciphertextB64, 'base64');
      iv = Buffer.from(input.ivB64, 'base64');
      authTag = Buffer.from(input.authTagB64, 'base64');
    } catch {
      throw new TokenDecryptError('Stored token envelope is not valid base64.');
    }

    if (iv.length !== IV_BYTES) throw new TokenDecryptError('Stored token IV has an unexpected length.');
    if (authTag.length !== AUTH_TAG_BYTES) throw new TokenDecryptError('Stored token auth tag has an unexpected length.');

    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_BYTES });
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      // GCM auth failure: tampering, wrong key, or corrupted storage. Never leak which.
      throw new TokenDecryptError('Stored token failed authentication (tampered or wrong key version).');
    }
  }

  /** True when a row sealed under an older key can be upgraded to the current key. */
  needsRotation(keyVersion: number): boolean {
    return keyVersion !== this.currentVersion;
  }

  /** Re-encrypts a plaintext under the current key version. Used by the rotation job. */
  rotate(plaintext: string): SealedToken {
    return this.encrypt(plaintext);
  }
}

/** Opaque, non-reversible hash used for OAuth state storage (never store the raw state). */
export function hashOpaqueState(state: string): string {
  return createHash('sha256').update(state, 'utf8').digest('hex');
}

/** Constant-time comparison for any attacker-supplied token/state material. */
export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
