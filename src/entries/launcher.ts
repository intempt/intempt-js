import { EnvConfig } from '../shared/envConfig.ts';
import { findExperienceLink } from '../modification/shared/experienceLink.ts';
import { findSdkScript, readEmbedToken } from '../shared/findSdkScript.ts';
import { getSdkScriptNonce } from '../shared/cspNonce.ts';
import { createLogger } from '../shared/logger/logger.ts';

const log = createLogger('Launcher');

const MODIFICATION_BUNDLE = 'modification.min.js';

type ModificationGlobal = { init(args: { token: string }): Promise<void> };

/**
 * An IIFE bundle cannot code-split and a dynamic `import()` needs a module script, so the
 * modification bundle is a sibling file of the launcher's own CDN directory, loaded with an
 * injected `<script src>` (same origin as the launcher, so one CSP allowance).
 */
function modificationUrl(): string {
  return new URL(MODIFICATION_BUNDLE, EnvConfig.getCdnLink()).href;
}

/**
 * contracts.md C-6.3: modification starts only when the Studio-inserted experience link tag is in
 * `document.head`. No opt-in. It also needs the token embed: a legacy `?key=` embed has no client
 * token to pass to `init`, so those pages stay tracker-only.
 */
export function startModificationIfLinked(): void {
  if (!findExperienceLink()) return;
  const script = findSdkScript();
  const token = script ? readEmbedToken(script.src) : null;
  if (!token) {
    log.debug('experience link present but the embed carries no client token');
    return;
  }
  const el = document.createElement('script');
  el.src = modificationUrl();
  el.async = true;
  const nonce = getSdkScriptNonce();
  if (nonce) el.nonce = nonce;
  el.onload = () => {
    const mod = (
      window as Window & { IntemptModification?: ModificationGlobal }
    ).IntemptModification;
    void mod?.init({ token });
  };
  el.onerror = () => log.warn('modification bundle failed to load');
  document.head.appendChild(el);
}
