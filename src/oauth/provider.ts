import crypto from 'node:crypto';
import { Response } from 'express';
import { Timestamp } from 'firebase-admin/firestore';
import { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import {
  AuthorizationParams,
  OAuthServerProvider,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { getDb } from '../firestore.js';
import { appConsentUrl, mcpResourceUrl, normalizeResource, resourceMatches } from './config.js';
import {
  AccessTokenDoc,
  AuthorizationCodeDoc,
  AuthorizationRequestDoc,
  COL,
  RefreshTokenDoc,
} from './store.js';
import { FirestoreClientsStore } from './clients.js';
import {
  ACCESS_TOKEN_PREFIX,
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_REQUEST_TTL_SECONDS,
  REFRESH_TOKEN_PREFIX,
  REFRESH_TOKEN_TTL_SECONDS,
  expiresAt,
  isExpired,
  mintToken,
  sha256,
} from './tokens.js';

export const SUPPORTED_SCOPES = ['projects:read', 'projects:write'] as const;

export interface GrantedIdentity {
  uid: string;
  email: string;
  plan: 'free' | 'pro';
}

/**
 * OAuth 2.1 Authorization Server for the Progantt MCP resource.
 *
 * The SDK's mcpAuthRouter owns the wire protocol (parameter validation, PKCE
 * S256 verification, redirect_uri matching, DCR, error shapes). This class
 * supplies the four things that are ours: where the user logs in, what an
 * authorization code is bound to, how tokens are minted, and who a token
 * belongs to.
 *
 * Login is delegated to the SPA: /authorize parks the request in Firestore and
 * redirects to app.progantt.com, which already owns the Google and Microsoft
 * sign-in flow
 * and is an authorized domain in Firebase Auth. POST /oauth/approve (see
 * approve.ts) is the other half — it turns a verified Firebase ID token into
 * the authorization code this class later redeems.
 */
export class ProganttOAuthProvider implements OAuthServerProvider {
  private readonly store = new FirestoreClientsStore();

  get clientsStore(): OAuthRegisteredClientsStore {
    return this.store;
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    if (!resourceMatches(params.resource)) {
      throw new InvalidTargetError(
        `Token can only be issued for ${normalizeResource(mcpResourceUrl())}`,
      );
    }

    const scopes = resolveScopes(params.scopes);
    const requestId = crypto.randomUUID();
    const doc: AuthorizationRequestDoc = {
      clientId: client.client_id,
      clientName: client.client_name ?? null,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state ?? null,
      scopes,
      resource: params.resource ? normalizeResource(params.resource) : null,
      createdAt: Timestamp.now(),
      expiresAt: expiresAt(AUTHORIZATION_REQUEST_TTL_SECONDS),
    };
    await getDb().collection(COL.requests).doc(requestId).set(doc);

    const consent = appConsentUrl();
    consent.searchParams.set('request_id', requestId);
    res.redirect(302, consent.href);
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const snap = await getDb().collection(COL.codes).doc(sha256(authorizationCode)).get();
    if (!snap.exists) throw new InvalidGrantError('Authorization code not found');

    const code = snap.data() as AuthorizationCodeDoc;
    if (code.clientId !== client.client_id) {
      throw new InvalidGrantError('Authorization code was issued to another client');
    }
    if (isExpired(code.expiresAt)) {
      throw new InvalidGrantError('Authorization code has expired');
    }
    return code.codeChallenge;
  }

  /**
   * The SDK has already verified the PKCE challenge against
   * challengeForAuthorizationCode by the time we get here, so `codeVerifier`
   * arrives undefined (skipLocalPkceValidation stays false).
   */
  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    if (!resourceMatches(resource)) {
      throw new InvalidTargetError('resource does not match this MCP server');
    }

    const db = getDb();
    const codeRef = db.collection(COL.codes).doc(sha256(authorizationCode));

    // Single-use: the code is read and deleted in one transaction, so a
    // replayed code loses the race instead of minting a second token pair.
    const grant = await db.runTransaction(async (tx) => {
      const snap = await tx.get(codeRef);
      if (!snap.exists) throw new InvalidGrantError('Authorization code not found');

      const code = snap.data() as AuthorizationCodeDoc;
      if (code.clientId !== client.client_id) {
        throw new InvalidGrantError('Authorization code was issued to another client');
      }
      if (isExpired(code.expiresAt)) {
        throw new InvalidGrantError('Authorization code has expired');
      }
      if (redirectUri !== undefined && redirectUri !== code.redirectUri) {
        throw new InvalidGrantError('redirect_uri does not match the authorization request');
      }

      tx.delete(codeRef);
      return code;
    });

    return this.issueTokenPair(
      { uid: grant.uid, email: grant.email, plan: grant.plan },
      client.client_id,
      grant.scopes,
    );
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    if (!resourceMatches(resource)) {
      throw new InvalidTargetError('resource does not match this MCP server');
    }

    const db = getDb();
    const refreshRef = db.collection(COL.refreshTokens).doc(sha256(refreshToken));

    // Rotation: the presented refresh token and the access token it minted are
    // both destroyed before a new pair is issued, so a leaked refresh token is
    // usable at most once.
    const previous = await db.runTransaction(async (tx) => {
      const snap = await tx.get(refreshRef);
      if (!snap.exists) throw new InvalidGrantError('Refresh token not recognized');

      const record = snap.data() as RefreshTokenDoc;
      if (record.clientId !== client.client_id) {
        throw new InvalidGrantError('Refresh token was issued to another client');
      }
      if (isExpired(record.expiresAt)) {
        tx.delete(refreshRef);
        throw new InvalidGrantError('Refresh token has expired');
      }

      tx.delete(refreshRef);
      if (record.accessTokenHash) {
        tx.delete(db.collection(COL.accessTokens).doc(record.accessTokenHash));
      }
      return record;
    });

    // A refresh may narrow the grant but never widen it (OAuth 2.1 §4.3.1).
    const nextScopes = scopes?.length
      ? scopes.filter((scope) => previous.scopes.includes(scope))
      : previous.scopes;
    if (!nextScopes.length) {
      throw new InvalidScopeError('Requested scopes exceed the original grant');
    }

    // Re-read the profile so a plan change and a deleted account both take
    // effect at the next refresh rather than lingering for the token's life.
    const identity = await readIdentity(previous.uid, previous.email);
    return this.issueTokenPair(identity, client.client_id, nextScopes);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const hash = sha256(token);
    const snap = await getDb().collection(COL.accessTokens).doc(hash).get();
    if (!snap.exists) throw new InvalidGrantError('Access token not recognized');

    const record = snap.data() as AccessTokenDoc;
    if (isExpired(record.expiresAt)) {
      throw new InvalidGrantError('Access token has expired');
    }
    // RFC 8707 audience binding: a token minted for anything other than this
    // resource must never be honoured here.
    if (record.resource !== normalizeResource(mcpResourceUrl())) {
      throw new InvalidGrantError('Access token was not issued for this resource');
    }

    return {
      token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: Math.floor(record.expiresAt.toMillis() / 1000),
      resource: new URL(record.resource),
      extra: {
        uid: record.uid,
        email: record.email,
        plan: record.plan,
        tokenId: record.id,
      },
    };
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    const db = getDb();
    const hash = sha256(request.token);

    // RFC 7009: the hint is advisory, so try both collections and stay silent
    // when nothing matches.
    for (const collection of [COL.accessTokens, COL.refreshTokens]) {
      const ref = db.collection(collection).doc(hash);
      const snap = await ref.get();
      if (!snap.exists) continue;
      const owner = (snap.data() as { clientId?: string }).clientId;
      if (owner !== client.client_id) continue;
      await ref.delete();
    }
  }

  /** Mints a fresh access+refresh pair bound to the canonical resource. */
  private async issueTokenPair(
    identity: GrantedIdentity,
    clientId: string,
    scopes: string[],
  ): Promise<OAuthTokens> {
    const db = getDb();
    const resource = normalizeResource(mcpResourceUrl());
    const now = Timestamp.now();

    const access = mintToken(ACCESS_TOKEN_PREFIX);
    const refresh = mintToken(REFRESH_TOKEN_PREFIX);
    const accessId = crypto.randomUUID();
    const refreshId = crypto.randomUUID();

    const accessDoc: AccessTokenDoc = {
      id: accessId,
      uid: identity.uid,
      email: identity.email,
      plan: identity.plan,
      clientId,
      scopes,
      resource,
      refreshId,
      createdAt: now,
      expiresAt: expiresAt(ACCESS_TOKEN_TTL_SECONDS),
    };
    const refreshDoc: RefreshTokenDoc = {
      id: refreshId,
      uid: identity.uid,
      email: identity.email,
      clientId,
      scopes,
      resource,
      accessTokenHash: access.hash,
      createdAt: now,
      expiresAt: expiresAt(REFRESH_TOKEN_TTL_SECONDS),
    };

    const batch = db.batch();
    batch.set(db.collection(COL.accessTokens).doc(access.hash), accessDoc);
    batch.set(db.collection(COL.refreshTokens).doc(refresh.hash), refreshDoc);
    await batch.commit();

    return {
      access_token: access.raw,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refresh.raw,
      scope: scopes.join(' '),
    };
  }
}

/** Defaults to the full grant; rejects anything we do not advertise. */
export function resolveScopes(requested: string[] | undefined): string[] {
  if (!requested?.length) return [...SUPPORTED_SCOPES];
  const unknown = requested.filter(
    (scope) => !(SUPPORTED_SCOPES as readonly string[]).includes(scope),
  );
  if (unknown.length) {
    throw new InvalidScopeError(`Unsupported scope(s): ${unknown.join(', ')}`);
  }
  return requested;
}

/**
 * Reads the current plan for a uid. The email stays the grant's own, which
 * approve.ts took from a verified ID token: users/{uid}.email is written by the
 * client and was self-editable before the rules pinned it, so it only fills in
 * for a grant that somehow has none.
 */
export async function readIdentity(uid: string, grantEmail: string): Promise<GrantedIdentity> {
  const snap = await getDb().collection('users').doc(uid).get();
  if (!snap.exists) throw new InvalidGrantError('User no longer exists');
  const profile = snap.data() as { email?: string; plan?: 'free' | 'pro' };
  return {
    uid,
    email: grantEmail || profile.email || '',
    plan: profile.plan ?? 'free',
  };
}
