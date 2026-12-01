import { EnvConfig } from './envConfig.ts';
import { readTokenClaims } from '../intemptJs/modules/auth/sourceAuth.ts';

/**
 * The token of a `cdn.intempt.com/<token>` embed (contracts.md C-7.4): the last path segment, when
 * it parses as a token. The old `/v1/intempt.min.js?organization=...` form has no such segment.
 */
export function readEmbedToken(src: string): string | null {
  try {
    const last = new URL(src).pathname.split('/').filter(Boolean).pop() ?? '';
    return readTokenClaims(last) ? last : null;
  } catch {
    return null;
  }
}

function isTokenEmbedOfCdn(src: string, cdnLink: string): boolean {
  try {
    const sameOrigin = new URL(src).origin === new URL(cdnLink).origin;
    return sameOrigin && readEmbedToken(src) !== null;
  } catch {
    return false;
  }
}

/**
 * Locate the SDK's own `<script>` tag. Two embed forms are accepted:
 * - legacy: `src` contains the CDN link this build was configured with
 *   (`…/v1/intempt.min.js?…`), kept working per the 1 Dec ruling;
 * - token path: `src` is `<cdn origin>/<token>` (C-7.4).
 *
 * The script URL is the SDK's only configuration surface (there is no
 * constructor in the supported embed), and two layers need to read it at
 * different times: the guard layer in `main.ts`, before anything else runs, and
 * `sdkLoader.getIntemptConfig()`, once the guards have allowed the load. One
 * lookup, used by both, so the discovery rule cannot drift between them.
 *
 * Returns `null` when no matching tag exists. The caller decides what that
 * means — the loader logs "CAN'T FIND SCRIPT", the guard flags fall back to
 * their defaults.
 */
export function findSdkScript(
  doc: Document = document,
): HTMLScriptElement | null {
  const cdnLink = EnvConfig.getCdnLink();
  return (
    Array.from(doc.scripts).find(
      (s) => s.src.includes(cdnLink) || isTokenEmbedOfCdn(s.src, cdnLink),
    ) ?? null
  );
}
