// 24 lowercase Crockford base32 chars, no dot (contracts.md C-7.2b). Also what keeps
// `/v1/intempt.min.js` and a three-part signed token from being read as a short token.
const SHORT_TOKEN = /^[0-9a-hjkmnp-tv-z]{24}$/;

export function resolveToken(
  script: Pick<HTMLScriptElement, 'src'> | null,
  injected?: unknown,
): string | null {
  if (typeof injected === 'string') {
    return SHORT_TOKEN.test(injected) ? injected : null;
  }
  if (!script?.src) return null;
  let last = '';
  try {
    last = new URL(script.src).pathname.split('/').filter(Boolean).pop() ?? '';
  } catch {
    return null;
  }
  return SHORT_TOKEN.test(last) ? last : null;
}
