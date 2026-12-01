import { Timestamp } from 'firebase-admin/firestore';
import { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';

// The five collections backing the OAuth layer. They are written exclusively
// by this server through the Admin SDK; the security rules deny all client
// access, exactly like the API-key index.
//
// Nothing here touches the API-key index or users.mcpTokens — the pgmcp_ API-key
// scheme keeps its own storage untouched.
export const COL = {
  clients: 'mcpOauthClients',
  requests: 'mcpOauthRequests',
  codes: 'mcpOauthCodes',
  accessTokens: 'mcpAccessTokens',
  refreshTokens: 'mcpRefreshTokens',
} as const;

/** mcpOauthClients/{client_id} — a DCR-registered OAuth client. */
export interface ClientDoc {
  client: OAuthClientInformationFull;
  createdAt: Timestamp;
  lastUsedAt?: Timestamp;
}

/**
 * mcpOauthRequests/{requestId} — an /authorize call parked while the user logs
 * in and consents in the SPA. Consumed once by POST /oauth/approve.
 */
export interface AuthorizationRequestDoc {
  clientId: string;
  clientName: string | null;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  scopes: string[];
  resource: string | null;
  createdAt: Timestamp;
  expiresAt: Timestamp;
}

/** mcpOauthCodes/{sha256(code)} — single-use authorization code. */
export interface AuthorizationCodeDoc {
  uid: string;
  email: string;
  plan: 'free' | 'pro';
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  createdAt: Timestamp;
  expiresAt: Timestamp;
}

/** mcpAccessTokens/{sha256(token)} — the bearer presented on /mcp. */
export interface AccessTokenDoc {
  /** Public id, also used as Principal.tokenId. */
  id: string;
  uid: string;
  email: string;
  /**
   * Snapshotted at mint time so verification stays a single Firestore read.
   * Carried only to keep the Principal shape identical across both schemes,
   * and refreshed on every refresh_token exchange.
   *
   * It is a snapshot, not the live value: the API-key branch reads the profile
   * on every request instead. Anything that needs the current plan must read
   * users/{uid} rather than trusting this field.
   */
  plan: 'free' | 'pro';
  clientId: string;
  scopes: string[];
  /** RFC 8707 audience binding. Must equal the canonical resource. */
  resource: string;
  refreshId: string | null;
  createdAt: Timestamp;
  expiresAt: Timestamp;
}

/** mcpRefreshTokens/{sha256(token)} — rotated on every use. */
export interface RefreshTokenDoc {
  id: string;
  uid: string;
  email: string;
  clientId: string;
  scopes: string[];
  resource: string;
  /** Hash of the access token minted alongside it, revoked on rotation. */
  accessTokenHash: string | null;
  createdAt: Timestamp;
  expiresAt: Timestamp;
}
