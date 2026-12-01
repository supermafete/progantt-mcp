import crypto from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';

// Opaque-token minting: 32 random bytes base64url-encoded behind a
// recognisable prefix, and only the sha256 hex ever reaches Firestore. The raw
// value exists just long enough to hand it back to the OAuth client.

export const ACCESS_TOKEN_PREFIX = 'pgmcpa_';
export const REFRESH_TOKEN_PREFIX = 'pgmcpr_';

/** Access tokens are short-lived; revocation is instant anyway (one delete). */
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
/** Refresh tokens rotate on every use, so a long TTL is safe. */
export const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30;
/** Authorization codes are single-use and redeemed within seconds. */
export const AUTHORIZATION_CODE_TTL_SECONDS = 60;
/** How long the user has to complete login + consent in the SPA. */
export const AUTHORIZATION_REQUEST_TTL_SECONDS = 10 * 60;

export interface MintedToken {
  /** Returned to the client exactly once; never persisted. */
  raw: string;
  /** sha256 hex of `raw`; this is the Firestore document id. */
  hash: string;
}

export function mintToken(prefix: string): MintedToken {
  const raw = prefix + crypto.randomBytes(32).toString('base64url');
  return { raw, hash: sha256(raw) };
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function expiresAt(seconds: number): Timestamp {
  return Timestamp.fromMillis(Date.now() + seconds * 1000);
}

export function isExpired(value: unknown): boolean {
  if (!(value instanceof Timestamp)) return true;
  return value.toMillis() <= Date.now();
}
