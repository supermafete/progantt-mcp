import { ProganttOAuthProvider } from './provider.js';

/**
 * One provider instance for the process. Shared by mcpAuthRouter (which owns
 * /authorize, /token, /register, /revoke) and by authMiddleware, which calls
 * verifyAccessToken on the OAuth branch.
 */
export const oauthProvider = new ProganttOAuthProvider();

export { SUPPORTED_SCOPES } from './provider.js';
export { approveHandler, authorizationRequestHandler } from './approve.js';
