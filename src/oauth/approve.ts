import crypto from 'node:crypto';
import { Request, RequestHandler, Response } from 'express';
import { Timestamp } from 'firebase-admin/firestore';
import { getAdminAuth, getDb } from '../firestore.js';
import { consentAllowedOrigins, mcpResourceUrl, normalizeResource } from './config.js';
import { AuthorizationCodeDoc, AuthorizationRequestDoc, COL } from './store.js';
import { readIdentity } from './provider.js';
import { AUTHORIZATION_CODE_TTL_SECONDS, expiresAt, isExpired, sha256 } from './tokens.js';

// The browser half of the authorization flow. /authorize parked a request in
// Firestore and bounced the user to app.progantt.com; these two endpoints let
// that page describe the request and then approve or deny it.
//
// Both are public (the caller has no OAuth token yet) so they are pinned to
// the configured origins with a strict allowlist.

/**
 * GET /oauth/request?request_id=…
 *
 * Lets the consent screen render the real client name and scopes instead of
 * trusting query parameters, which anyone could forge into a convincing
 * "Claude is asking" page. Returns nothing secret: no code challenge, no
 * redirect URI.
 */
export const authorizationRequestHandler: RequestHandler = async (req, res) => {
  if (!applyCors(req, res)) return;
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  const requestId = String(req.query.request_id ?? '');
  if (!requestId) {
    res.status(400).json({ error: 'request_id is required' });
    return;
  }

  const snap = await getDb().collection(COL.requests).doc(requestId).get();
  if (!snap.exists) {
    res.status(404).json({ error: 'Authorization request not found or already used' });
    return;
  }
  const request = snap.data() as AuthorizationRequestDoc;
  if (isExpired(request.expiresAt)) {
    res.status(410).json({ error: 'Authorization request has expired' });
    return;
  }

  res.status(200).json({
    clientName: request.clientName,
    scopes: request.scopes,
    expiresAt: request.expiresAt.toDate().toISOString(),
  });
};

/**
 * POST /oauth/approve  { requestId, idToken, decision: 'allow' | 'deny' }
 *
 * Verifies the caller's Firebase ID token, consumes the parked request and,
 * on approval, mints the single-use authorization code. Responds with the URL
 * to navigate to rather than a 302, because the SPA calls this with fetch and
 * navigates itself.
 */
export const approveHandler: RequestHandler = async (req, res) => {
  if (!applyCors(req, res)) return;
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  const body = (req.body ?? {}) as {
    requestId?: unknown;
    idToken?: unknown;
    decision?: unknown;
  };
  const requestId = typeof body.requestId === 'string' ? body.requestId : '';
  const idToken = typeof body.idToken === 'string' ? body.idToken : '';
  const decision = body.decision === 'deny' ? 'deny' : 'allow';

  if (!requestId || !idToken) {
    res.status(400).json({ error: 'requestId and idToken are required' });
    return;
  }

  let uid: string;
  let tokenEmail: string;
  try {
    const decoded = await getAdminAuth().verifyIdToken(idToken);
    uid = decoded.uid;
    // Unverified counts as no email: every ACL keys on it, and Microsoft work
    // accounts carry whatever address their tenant admin typed in. Same rule
    // the project permissions use.
    tokenEmail = decoded.email_verified === true ? decoded.email ?? '' : '';
  } catch (err) {
    console.warn('oauth/approve: verifyIdToken failed', (err as Error).message);
    res.status(401).json({ error: 'Invalid ID token' });
    return;
  }

  const db = getDb();
  const requestRef = db.collection(COL.requests).doc(requestId);

  try {
    // Consume the request in a transaction so a double-submit (or a replayed
    // approval) cannot mint two codes for one authorization.
    const request = await db.runTransaction(async (tx) => {
      const snap = await tx.get(requestRef);
      if (!snap.exists) throw httpError(404, 'Authorization request not found or already used');
      const data = snap.data() as AuthorizationRequestDoc;
      if (isExpired(data.expiresAt)) {
        tx.delete(requestRef);
        throw httpError(410, 'Authorization request has expired');
      }
      tx.delete(requestRef);
      return data;
    });

    if (decision === 'deny') {
      res.status(200).json({
        redirectTo: buildRedirect(request, { error: 'access_denied' }),
      });
      return;
    }

    if (!tokenEmail) {
      // Every downstream ACL keys off the email (projects.collaborators), so an
      // account without a verified one cannot be granted anything meaningful.
      res.status(409).json({ error: 'Verify your email address in Progantt before connecting an MCP client' });
      return;
    }
    // readIdentity keeps this verified token address over the profile's.
    const identity = await readIdentity(uid, tokenEmail);

    const rawCode = crypto.randomBytes(32).toString('base64url');
    const code: AuthorizationCodeDoc = {
      uid: identity.uid,
      email: identity.email,
      plan: identity.plan,
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      scopes: request.scopes,
      resource: normalizeResource(mcpResourceUrl()),
      createdAt: Timestamp.now(),
      expiresAt: expiresAt(AUTHORIZATION_CODE_TTL_SECONDS),
    };
    await db.collection(COL.codes).doc(sha256(rawCode)).set(code);

    res.status(200).json({ redirectTo: buildRedirect(request, { code: rawCode }) });
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (typeof status === 'number') {
      res.status(status).json({ error: (err as Error).message });
      return;
    }
    console.error('oauth/approve failed', err);
    res.status(500).json({ error: 'Internal error' });
  }
};

function buildRedirect(
  request: AuthorizationRequestDoc,
  params: { code?: string; error?: string },
): string {
  const url = new URL(request.redirectUri);
  if (params.code) url.searchParams.set('code', params.code);
  if (params.error) url.searchParams.set('error', params.error);
  if (request.state) url.searchParams.set('state', request.state);
  return url.href;
}

/** Returns false (and answers with 403) when the origin is not allowlisted. */
function applyCors(req: Request, res: Response): boolean {
  const origin = req.headers.origin;
  if (!origin || !consentAllowedOrigins().has(origin)) {
    res.status(403).json({ error: 'Origin not allowed' });
    return false;
  }
  res.set('Access-Control-Allow-Origin', origin);
  res.set('Vary', 'Origin');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  res.set('Access-Control-Max-Age', '3600');
  return true;
}

function httpError(status: number, message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}
