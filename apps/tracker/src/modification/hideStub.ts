import { getSdkScriptNonce } from '../shared/cspNonce.ts';
import { RELEASED_ATTR, VARIANT_TAG } from './hideContract.ts';

// Constructed sheets are not governed by style-src, so the hide also holds under a strict CSP.
// The <style> fallback needs the page nonce; without a nonce and without constructable sheets the
// hide is absent (the visitor sees every child until the element is defined).
const PENDING_CSS = `${VARIANT_TAG}:not(:defined)>*{display:none!important}`;
const RELEASED_CSS = `${VARIANT_TAG}:not(:defined)>[variant]:not([variant="control"]){display:none!important}`;

let sheet: CSSStyleSheet | null = null;
let style: HTMLStyleElement | null = null;

function write(css: string): void {
  try {
    if (!sheet) {
      const created = new CSSStyleSheet();
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, created];
      sheet = created;
    }
    sheet.replaceSync(css);
    return;
  } catch {
    // No constructable sheets: fall through to the nonce'd <style>.
  }
  if (!style) {
    style = document.createElement('style');
    const nonce = getSdkScriptNonce();
    if (nonce) style.nonce = nonce;
    (document.head ?? document.documentElement).appendChild(style);
  }
  style.textContent = css;
}

export function isVariantDefined(): boolean {
  return (
    typeof customElements !== 'undefined' && !!customElements.get(VARIANT_TAG)
  );
}

export function hidePending(): void {
  write(PENDING_CSS);
}

/** Control only, for a page where no element will be defined (no attribute: nothing to guard). */
export function controlOnly(): void {
  write(RELEASED_CSS);
}

/** Control only, and the attribute so that a late define keeps its slots on control. */
export function hideToControl(): void {
  document.documentElement.setAttribute(RELEASED_ATTR, '');
  controlOnly();
}

export function clearHide(): void {
  if (sheet || style) write('');
}
