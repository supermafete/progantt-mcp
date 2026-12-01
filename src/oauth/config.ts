// Environment wiring for the OAuth layer. All four values are deployment
// configuration, set alongside FIRESTORE_PROJECT_ID.

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} env var is required`);
  return value;
}

/** Authorization Server issuer, e.g. https://mcp.progantt.com (no path). */
export function oauthIssuer(): URL {
  return new URL(requireEnv('OAUTH_ISSUER'));
}

/**
 * Canonical resource identifier of this MCP server (RFC 8707 / RFC 9728),
 * e.g. https://mcp.progantt.com/mcp. Every access token is bound to it and
 * verifyAccessToken rejects anything else.
 */
export function mcpResourceUrl(): URL {
  return new URL(requireEnv('MCP_RESOURCE_URL'));
}

/** SPA route that renders the login + consent screen. */
export function appConsentUrl(): URL {
  return new URL(requireEnv('APP_CONSENT_URL'));
}

/** CORS allowlist for POST /oauth/approve, same shape as the Cloud Functions. */
export function consentAllowedOrigins(): Set<string> {
  return new Set(
    requireEnv('CONSENT_ALLOWED_ORIGINS')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  );
}

/**
 * Normalises a resource indicator for comparison: drops the fragment (RFC 8707
 * forbids one) and any trailing slash, which RFC 9728 calls out as a common
 * source of false mismatches.
 */
export function normalizeResource(value: URL | string): string {
  const url = typeof value === 'string' ? new URL(value) : new URL(value.href);
  url.hash = '';
  const href = url.href;
  return href.endsWith('/') ? href.slice(0, -1) : href;
}

/**
 * Whether a client-supplied `resource` targets this server.
 *
 * Accepts both the canonical URI (https://mcp.progantt.com/mcp) and the bare
 * origin (https://mcp.progantt.com). The spec tells clients to send the most
 * specific URI they can, but several send the origin they were configured
 * with, and rejecting those would break the connector for no security gain —
 * both denote this same server.
 */
export function resourceMatches(requested: URL | string | undefined): boolean {
  if (requested === undefined) return true;
  let normalized: string;
  try {
    normalized = normalizeResource(requested);
  } catch {
    return false;
  }
  const canonical = normalizeResource(mcpResourceUrl());
  return normalized === canonical || normalized === new URL(canonical).origin;
}
