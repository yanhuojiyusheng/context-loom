import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';

export const HERMES_AUTH_TOKEN_FILE = '.hermes-auth-token';
export const HERMES_AUTH_NONCE_HEADER = 'x-loom-hermes-nonce';
export const HERMES_AUTH_SIGNATURE_HEADER = 'x-loom-hermes-auth';
export const HERMES_RESPONSE_AUTH_HEADER = 'x-loom-hermes-response-auth';

export const HERMES_HANDSHAKE_DOMAIN = 'context-loom:hermes:handshake:v1';
export const HERMES_REQUEST_DOMAIN = 'context-loom:hermes:request:v1';
export const HERMES_RESPONSE_DOMAIN = 'context-loom:hermes:response:v1';

const VALID_NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/u;
const VALID_HEX_DIGEST_RE = /^[a-f0-9]{64}$/iu;
const VALID_TOKEN_RE = /^[\x21-\x7e]{16,256}$/u;

export function hermesAuthTokenPath(dataDir: string): string {
  return join(resolve(dataDir), HERMES_AUTH_TOKEN_FILE);
}

export function isValidHermesAuthToken(value: unknown): value is string {
  return typeof value === 'string' && VALID_TOKEN_RE.test(value);
}

export function isValidHermesNonce(value: unknown): value is string {
  return typeof value === 'string' && VALID_NONCE_RE.test(value);
}

/**
 * Read the local Hermes pairing secret from `LOOM_AUTH_TOKEN` (env override) or
 * `<dataDir>/.hermes-auth-token` without creating one.
 */
export function readHermesAuthToken(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const fromEnv = env.LOOM_AUTH_TOKEN?.trim();
  if (fromEnv && isValidHermesAuthToken(fromEnv)) return fromEnv;
  const tokenPath = hermesAuthTokenPath(dataDir);
  if (!existsSync(tokenPath)) return null;
  try {
    const existing = readFileSync(tokenPath, 'utf8').trim();
    return isValidHermesAuthToken(existing) ? existing : null;
  } catch {
    return null;
  }
}

/**
 * Ensure a persistent local Hermes pairing secret exists (mode 0600) and return it.
 * Honors `LOOM_AUTH_TOKEN` env override when provided.
 */
export function ensureHermesAuthToken(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env.LOOM_AUTH_TOKEN?.trim();
  if (fromEnv && isValidHermesAuthToken(fromEnv)) return fromEnv;

  const existing = readHermesAuthToken(dataDir, {});
  if (existing) return existing;

  const resolvedDir = resolve(dataDir);
  mkdirSync(resolvedDir, { recursive: true });
  const tokenPath = hermesAuthTokenPath(resolvedDir);
  const generated = randomBytes(32).toString('hex');
  try {
    writeFileSync(tokenPath, `${generated}\n`, { flag: 'wx', mode: 0o600, encoding: 'utf8' });
    if (process.platform !== 'win32') {
      try {
        chmodSync(tokenPath, 0o600);
      } catch {
        // Best-effort mode hardening on platforms/filesystems that support chmod.
      }
    }
    return generated;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const raced = readHermesAuthToken(resolvedDir, {});
      if (raced) return raced;
      writeFileSync(tokenPath, `${generated}\n`, { mode: 0o600, encoding: 'utf8' });
      return generated;
    }
    throw error;
  }
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256Hex(secret: string, message: string): string {
  return createHmac('sha256', secret).update(message, 'utf8').digest('hex');
}

function timingSafeHexEqual(expectedHex: string, actualHex: string): boolean {
  if (!VALID_HEX_DIGEST_RE.test(actualHex) || expectedHex.length !== actualHex.length) return false;
  return timingSafeEqual(
    Buffer.from(expectedHex.toLowerCase(), 'utf8'),
    Buffer.from(actualHex.toLowerCase(), 'utf8'),
  );
}

export function signHermesHandshake(
  secret: string,
  clientNonce: string,
  serverNonce: string,
): string {
  return hmacSha256Hex(secret, `${HERMES_HANDSHAKE_DOMAIN}\n${clientNonce}\n${serverNonce}`);
}

export function signHermesRequest(
  secret: string,
  method: string,
  path: string,
  nonce: string,
  rawBody: Buffer | string,
): string {
  return hmacSha256Hex(
    secret,
    `${HERMES_REQUEST_DOMAIN}\n${method.toUpperCase()}\n${path}\n${nonce}\n${sha256Hex(rawBody)}`,
  );
}

export function verifyHermesRequest(
  secret: string,
  method: string,
  path: string,
  nonce: string | undefined,
  rawBody: Buffer,
  signature: string | undefined,
): boolean {
  if (!isValidHermesAuthToken(secret) || !isValidHermesNonce(nonce) || !signature) return false;
  const expected = signHermesRequest(secret, method, path, nonce, rawBody);
  return timingSafeHexEqual(expected, signature.trim());
}

export function signHermesResponse(
  secret: string,
  path: string,
  requestNonce: string,
  rawResponseBody: Buffer,
): string {
  return hmacSha256Hex(
    secret,
    `${HERMES_RESPONSE_DOMAIN}\n${path}\n${requestNonce}\n${sha256Hex(rawResponseBody)}`,
  );
}

export function sendSignedHermesJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  auth?: { secret: string; path: string; nonce: string },
): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers: Record<string, string | number> = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (auth) {
    headers[HERMES_RESPONSE_AUTH_HEADER] = signHermesResponse(
      auth.secret,
      auth.path,
      auth.nonce,
      body,
    );
  }
  res.writeHead(status, headers);
  res.end(body);
}
