/**
 * The one place an SDK request's `Authorization` value is built: the per-source client token
 * (contracts.md C-7.2b). No org, project, source id or write key exists in the SDK (plan 110).
 */
export function authorizationHeader(token: string): string {
  return `Source ${token}`;
}

/** contracts.md C-7.2b: 24 lowercase Crockford base32 chars, no dot. A signed long token has three dot parts. */
const SHORT_TOKEN = /^[0-9a-hjkmnp-tv-z]{24}$/;

export function isShortToken(token: string | null | undefined): boolean {
  return typeof token === 'string' && SHORT_TOKEN.test(token);
}
