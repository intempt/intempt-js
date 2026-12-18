import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VARIANT_TAG } from '../../src/modification/hideContract.ts';

// Constructable sheets are the strict-CSP path (style-src does not govern them). Where they are
// missing, the hide falls back to a <style> that must carry the page's nonce, or the CSP drops it.
describe('hide stub without constructable stylesheets', () => {
  const originalSheet = globalThis.CSSStyleSheet;

  beforeEach(() => {
    vi.resetModules();
    document.head.innerHTML = '';
    document.documentElement.removeAttribute('data-intempt-released');
    document.adoptedStyleSheets = [];
    document.head.appendChild(
      Object.assign(document.createElement('script'), {
        nonce: 'page-nonce-1',
      }),
    );
    // @ts-expect-error simulate a browser without constructable stylesheets
    delete globalThis.CSSStyleSheet;
  });

  afterEach(() => {
    globalThis.CSSStyleSheet = originalSheet;
  });

  it('puts the pending rule in a <style> with the page nonce', async () => {
    const stub = await import('../../src/modification/hideStub.ts');
    stub.hidePending();

    const style = document.head.querySelector('style');
    expect(style).not.toBeNull();
    // jsdom has no nonce IDL attribute: the `.nonce` property is what the browser CSP reads.
    expect(style?.nonce).toBe('page-nonce-1');
    expect(style?.textContent).toContain(
      `${VARIANT_TAG}:not(:defined)>*{display:none!important}`,
    );
  });

  it('puts the control-only rule in the same <style> after a release', async () => {
    const stub = await import('../../src/modification/hideStub.ts');
    stub.hideToControl();

    const style = document.head.querySelector('style');
    expect(style?.textContent).toContain('[variant]:not([variant="control"])');
    expect(document.documentElement.getAttribute('data-intempt-released')).toBe(
      '',
    );
  });
});
