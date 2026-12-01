import crypto from 'node:crypto';
import { Request, Response, NextFunction } from 'express';
import { Timestamp } from 'firebase-admin/firestore';
import { getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { getDb } from './firestore.js';
import { mcpResourceUrl } from './oauth/config.js';
import { oauthProvider, SUPPORTED_SCOPES } from './oauth/index.js';

export interface Principal {
  uid: string;
  email: string;
  tokenId: string;
  /**
   * The user's plan. MCP access itself is available on every plan; what the
   * plan changes is the limits (owned projects, active tokens).
   *
   * Freshness differs by branch: the API-key branch reads the profile on every
   * request, the OAuth branch carries a value snapshotted into the access
   * token. Do not gate on it — read users/{uid} at the point of enforcement.
   * See the note on AccessTokenDoc.plan in oauth/store.ts.
   */
  plan: 'free' | 'pro';
  /**
   * Which bearer scheme got them in. Recorded on every tool call (see
   * usage.ts) — before this existed, connector traffic was invisible, because
   * the only usage signal was written on the API-key branch alone.
   */
  authMode: 'api_key' | 'oauth';
}

declare module 'express-serve-static-core' {
  interface Request {
    principal?: Principal;
  }
}

const TOKEN_PREFIX = 'pgmcp_';

/**
 * Two bearer schemes reach the same Principal:
 *
 *   Bearer pgmcp_…  — the original API key, pasted by the user from the app.
 *                     Untouched; Claude Code, Cursor and scripts rely on it.
 *   Bearer pgmcpa_… — an OAuth 2.1 access token, issued to a client that went
 *                     through DCR + PKCE. This is what makes Progantt a
 *                     one-click Claude connector.
 *
 * Everything downstream (index.ts, projects.ts, the 26 tools) only ever sees
 * the Principal, so neither the transports nor the tools know which scheme was
 * used.
 */
export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    sendError(res, 401, 'Missing Authorization: Bearer <token>');
    return;
  }

  const rawToken = match[1].trim();
  if (rawToken.startsWith(TOKEN_PREFIX)) {
    await authenticateApiKey(rawToken, req, res, next);
    return;
  }
  await authenticateOAuth(rawToken, req, res, next);
}

/** OAuth branch: one Firestore read, audience-checked inside the provider. */
async function authenticateOAuth(
  rawToken: string,
  req: Request,
  res: Response,
  next: NextFunction,
) {
  let authInfo;
  try {
    authInfo = await oauthProvider.verifyAccessToken(rawToken);
  } catch (err) {
    sendError(res, 401, (err as Error).message || 'Invalid access token');
    return;
  }

  const extra = (authInfo.extra ?? {}) as {
    uid?: string;
    email?: string;
    plan?: 'free' | 'pro';
    tokenId?: string;
  };
  if (!extra.uid || !extra.email) {
    sendError(res, 401, 'Access token is missing identity claims');
    return;
  }

  req.principal = {
    uid: extra.uid,
    email: extra.email,
    tokenId: extra.tokenId ?? authInfo.clientId,
    plan: extra.plan ?? 'free',
    authMode: 'oauth',
  };
  next();
}

/** API-key branch. Behaviour is unchanged from before OAuth existed. */
async function authenticateApiKey(
  rawToken: string,
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const hash = sha256(rawToken);

  try {
    const db = getDb();
    const indexSnap = await db.collection('mcpTokenIndex').doc(hash).get();
    if (!indexSnap.exists) {
      sendError(res, 401, 'Token not recognized');
      return;
    }
    const { uid, tokenId } = indexSnap.data() as { uid: string; tokenId: string };
    if (!uid || !tokenId) {
      sendError(res, 401, 'Token not recognized');
      return;
    }

    const userRef = db.collection('users').doc(uid);
    const userSnap = await userRef.get();
    if (!userSnap.exists) {
      sendError(res, 401, 'User no longer exists');
      return;
    }
    const profile = userSnap.data() as {
      email?: string;
      plan?: 'free' | 'pro';
      mcpTokens?: Array<{ id: string; revokedAt?: Timestamp }>;
    };

    const tokenRecord = (profile.mcpTokens ?? []).find((t) => t.id === tokenId);
    if (!tokenRecord || tokenRecord.revokedAt) {
      sendError(res, 401, 'Token has been revoked');
      await db.collection('mcpTokenIndex').doc(hash).delete().catch(() => {});
      return;
    }

    if (!profile.email) {
      sendError(res, 401, 'User profile is missing email');
      return;
    }

    req.principal = {
      uid,
      email: profile.email,
      tokenId,
      plan: profile.plan ?? 'free',
      authMode: 'api_key',
    };

    // Best-effort lastUsedAt update — fire and forget, don't await.
    void touchLastUsedAt(uid, tokenId).catch((err) => {
      console.warn('lastUsedAt update failed', err);
    });

    next();
  } catch (err) {
    console.error('auth middleware failed', err);
    sendError(res, 500, 'Auth failure');
  }
}

async function touchLastUsedAt(uid: string, tokenId: string): Promise<void> {
  const db = getDb();
  const userRef = db.collection('users').doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    if (!snap.exists) return;
    const tokens = (snap.get('mcpTokens') as Array<{ id: string }> | undefined) ?? [];
    const idx = tokens.findIndex((t) => t.id === tokenId);
    if (idx < 0) return;
    const now = Timestamp.now();
    const updated = tokens.map((t, i) => (i === idx ? { ...t, lastUsedAt: now } : t));
    tx.update(userRef, { mcpTokens: updated });
  });
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function sendError(res: Response, status: number, message: string) {
  if (status === 401) {
    // RFC 9728 §5.1. Without this header an MCP client has no way to discover
    // the authorization server, and the Claude connector flow never starts.
    res.set('WWW-Authenticate', challenge());
  }
  res.status(status).json({
    jsonrpc: '2.0',
    error: { code: status, message },
    id: null,
  });
}

let cachedChallenge: string | null = null;

function challenge(): string {
  if (cachedChallenge) return cachedChallenge;
  const metadataUrl = getOAuthProtectedResourceMetadataUrl(mcpResourceUrl());
  cachedChallenge =
    `Bearer resource_metadata="${metadataUrl}", ` +
    `scope="${SUPPORTED_SCOPES.join(' ')}"`;
  return cachedChallenge;
}
