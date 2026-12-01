import { Timestamp } from 'firebase-admin/firestore';
import { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import { InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { getDb } from '../firestore.js';
import { COL, ClientDoc } from './store.js';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Dynamic Client Registration store. Registration is open — that is the whole
 * point of DCR and what lets Claude add the connector without us pre-issuing
 * credentials. The SDK rate-limits POST /register to 20/hour; the only policy
 * we add on top is the redirect_uri scheme check below.
 */
export class FirestoreClientsStore implements OAuthRegisteredClientsStore {
  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const snap = await getDb().collection(COL.clients).doc(clientId).get();
    if (!snap.exists) return undefined;
    return (snap.data() as ClientDoc).client;
  }

  async registerClient(
    client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>,
  ): Promise<OAuthClientInformationFull> {
    // The handler generates client_id before calling us (clientIdGeneration
    // defaults to true), so the cast is safe.
    const full = client as OAuthClientInformationFull;

    assertUsableRedirectUris(full.redirect_uris);

    const doc: ClientDoc = {
      client: stripUndefined(full) as OAuthClientInformationFull,
      createdAt: Timestamp.now(),
    };
    await getDb().collection(COL.clients).doc(full.client_id).set(doc);
    return full;
  }
}

/**
 * OAuth 2.1 requires every redirect URI to be HTTPS or loopback. Enforcing it
 * at registration means the SDK's per-request matcher never has to consider an
 * unsafe target.
 */
function assertUsableRedirectUris(redirectUris: string[]): void {
  if (!redirectUris.length) {
    throw new InvalidClientMetadataError('At least one redirect_uri is required');
  }
  for (const uri of redirectUris) {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      throw new InvalidClientMetadataError(`redirect_uri is not a valid URL: ${uri}`);
    }
    if (parsed.protocol === 'https:') continue;
    if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) continue;
    throw new InvalidClientMetadataError(
      `redirect_uri must use https, or http on a loopback host: ${uri}`,
    );
  }
}

/**
 * Firestore rejects `undefined` values outright. Public clients get no
 * client_secret, so the registration payload legitimately carries undefined
 * fields that have to be dropped rather than stored as null.
 */
function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
}
