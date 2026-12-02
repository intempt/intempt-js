/**
 * The one place an SDK request's `Authorization` value is built. A per-source client token
 * (contracts.md C-7.2) wins; the legacy `prefix.secret` write key stays as Basic until the
 * public-key sunset.
 */
export function authorizationHeader(credentials: {
  token?: string | null;
  writeKey?: string | null;
}): string {
  if (credentials.token) {
    return `Source ${credentials.token}`;
  }
  const [username, password] = String(credentials.writeKey ?? '').split('.');
  return basicAuthorization(username, password);
}

export function basicAuthorization(
  username: unknown,
  password: unknown,
): string {
  return `Basic ${btoa(`${username}:${password}`)}`;
}

export interface TokenClaims {
  organization: string;
  project: string;
  sourceId: string;
}

/**
 * Reads org/project/source from the token payload. The signature is not checked here: the
 * server verifies it on every request. Returns null for anything that is not a token.
 */
export function readTokenClaims(token: string): TokenClaims | null {
  const segments = token.split('.');
  if (segments.length !== 3 || segments.some((segment) => segment === '')) {
    return null;
  }
  try {
    const base64 = (segments[1] as string)
      .replace(/-/g, '+')
      .replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const payload: unknown = JSON.parse(atob(padded));
    if (payload === null || typeof payload !== 'object') {
      return null;
    }
    const { org, project, source } = payload as Record<string, unknown>;
    // Strings only: a 64-bit source id read as a JSON number would already be rounded.
    if ([org, project, source].some((v) => typeof v !== 'string' || v === '')) {
      return null;
    }
    return {
      organization: org as string,
      project: project as string,
      sourceId: source as string,
    };
  } catch {
    return null;
  }
}

/**
 * The token of a `cdn.intempt.com/<token>` embed (contracts.md C-7.4): the last path segment, when
 * it parses as a token.
 */
export function readEmbedToken(src: string): string | null {
  try {
    const last = new URL(src).pathname.split('/').filter(Boolean).pop() ?? '';
    return readTokenClaims(last) ? last : null;
  } catch {
    return null;
  }
}
