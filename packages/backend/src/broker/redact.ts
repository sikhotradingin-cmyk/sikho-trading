/**
 * Log redaction.
 *
 * Broker tokens, OAuth authorization codes, client secrets and per-user tick payloads must never
 * reach a log line, an error message or an HTTP response. This module is the single choke point:
 * any broker code that logs goes through `redactBrokerError` / `scrubSecrets`.
 */

const SENSITIVE_QUERY_PARAMS = [
  'access_token',
  'accessToken',
  'analytics_token',
  'analyticsToken',
  'refresh_token',
  'refreshToken',
  'jwtToken',
  'feedToken',
  'token',
  'code',
  'auth_code',
  'authorization',
  'client_secret',
  'clientSecret',
  'encrypted_client_secret',
  'appIdHash',
  'secret',
  'api_key',
  'apikey',
  'password',
  'pin',
  'mpin',
  'totp',
  'state',
  'request_token',
  'broker_token_enc_key',
];

/**
 * Replaces every sensitive query-string value with `[REDACTED]` while keeping the URL readable
 * for debugging (host + path + parameter names are safe; only values are secret).
 */
export function scrubUrl(raw: string): string {
  if (!raw) return raw;
  try {
    // Only touch things that look like URLs; leave plain messages alone.
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return redactInlineSecrets(raw);
    const url = new URL(raw);
    for (const key of Array.from(url.searchParams.keys())) {
      if (SENSITIVE_QUERY_PARAMS.includes(key.toLowerCase())) {
        url.searchParams.set(key, '[REDACTED]');
      }
    }
    // Credentials embedded in the authority (https://user:pass@host/...).
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
    }
    return url.toString();
  } catch {
    return redactInlineSecrets(raw);
  }
}

/**
 * Catches the common "I pasted the token into a message" cases: Bearer headers, long base64/JWT
 * blobs, and `key=value` pairs for known secret keys.
 */
export function redactInlineSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  // Authorization: Bearer <token>
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, '$1[REDACTED]');
  // JWT-shaped strings
  out = out.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED_JWT]');
  // key=value / key: value for known secret keys
  const keyPattern = SENSITIVE_QUERY_PARAMS.join('|');
  out = out.replace(
    new RegExp(`\\b(${keyPattern})\\s*[=:]\\s*[^\\s&,"']{4,}`, 'gi'),
    (_m, key) => `${key}=[REDACTED]`
  );
  return out;
}

export interface SafeBrokerError {
  name: string;
  message: string;
  status?: number;
  brokerCode?: string;
}

/**
 * Converts any thrown value into a log-safe, response-safe shape.
 *
 * Deliberately excludes the stack: stacks routinely contain request URLs with the authorization
 * code still in the query string.
 */
export function redactBrokerError(err: unknown): SafeBrokerError {
  if (err instanceof Error) {
    const anyErr = err as Error & { status?: number; brokerCode?: string };
    return {
      name: anyErr.name || 'Error',
      message: redactInlineSecrets(anyErr.message || ''),
      ...(typeof anyErr.status === 'number' ? { status: anyErr.status } : {}),
      ...(anyErr.brokerCode ? { brokerCode: anyErr.brokerCode } : {}),
    };
  }
  return { name: 'UnknownError', message: redactInlineSecrets(String(err ?? '')) };
}

/** Never log a whole tick. This is the only tick shape that may appear in a log line. */
export function describeTickForLog(globalId: string, ltp: number): string {
  return `tick globalId=${globalId} ltp=${Number.isFinite(ltp) ? ltp : 'n/a'}`;
}

/** Masks a token down to a prefix so an operator can correlate without holding the secret. */
export function tokenFingerprint(token: string): string {
  if (!token) return 'none';
  const trimmed = token.trim();
  if (trimmed.length <= 6) return '***';
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-2)}`;
}
