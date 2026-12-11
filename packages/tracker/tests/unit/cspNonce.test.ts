import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * INT-2483: the SDK captures the page's CSP nonce once at bundle load and
 * exposes it for inline scripts. The nonce is read once, so each case
 * re-imports the module with a fresh registry.
 */

afterEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

function addScript(nonce?: string, parent: HTMLElement = document.head) {
  const s = document.createElement('script');
  if (nonce) s.setAttribute('nonce', nonce);
  parent.appendChild(s);
  return s;
}

async function loadNonce() {
  return (await import('../../src/shared/cspNonce.ts')).getSdkScriptNonce();
}

describe('getSdkScriptNonce (INT-2483)', () => {
  it("uses the SDK's own <script> nonce (document.currentScript)", async () => {
    addScript('page-other');
    const own = addScript('sdk-own');
    vi.spyOn(document, 'currentScript', 'get').mockReturnValue(own);

    expect(await loadNonce()).toBe('sdk-own');
  });

  it('falls back to the first nonce on the page (the loader snippet)', async () => {
    addScript();
    addScript('snippet-nonce');
    vi.spyOn(document, 'currentScript', 'get').mockReturnValue(null);

    expect(await loadNonce()).toBe('snippet-nonce');
  });

  it('is undefined when the page has no nonce (no CSP)', async () => {
    addScript();
    vi.spyOn(document, 'currentScript', 'get').mockReturnValue(null);

    expect(await loadNonce()).toBeUndefined();
  });

  it('is captured at load, not re-read later', async () => {
    vi.spyOn(document, 'currentScript', 'get').mockReturnValue(null);
    const get = await import('../../src/shared/cspNonce.ts');
    addScript('added-after-load');

    expect(get.getSdkScriptNonce()).toBeUndefined();
  });
});

describe('readPageScriptNonce (INT-2483)', () => {
  it('reads the nonce attribute when the property is empty (older engine)', async () => {
    const fake = {
      nonce: '',
      getAttribute: (name: string) => (name === 'nonce' ? 'attr-nonce' : null),
    };
    vi.spyOn(document, 'currentScript', 'get').mockReturnValue(
      fake as unknown as HTMLScriptElement,
    );

    const { readPageScriptNonce } =
      await import('../../src/shared/cspNonce.ts');

    expect(readPageScriptNonce()).toBe('attr-nonce');
  });

  it('returns undefined when the attribute is empty', async () => {
    const fake = { nonce: '', getAttribute: () => '' };
    vi.spyOn(document, 'currentScript', 'get').mockReturnValue(
      fake as unknown as HTMLScriptElement,
    );

    const { readPageScriptNonce } =
      await import('../../src/shared/cspNonce.ts');

    expect(readPageScriptNonce()).toBeUndefined();
  });

  it('skips script tags without a nonce and finds a later one', async () => {
    addScript();
    addScript();
    addScript('later-nonce');
    vi.spyOn(document, 'currentScript', 'get').mockReturnValue(null);

    const { readPageScriptNonce } =
      await import('../../src/shared/cspNonce.ts');

    expect(readPageScriptNonce()).toBe('later-nonce');
  });

  it('returns undefined when document is not defined', async () => {
    const { readPageScriptNonce } =
      await import('../../src/shared/cspNonce.ts');
    vi.stubGlobal('document', undefined);

    expect(readPageScriptNonce()).toBeUndefined();
  });

  it('treats a query failure as no nonce (best effort)', async () => {
    vi.spyOn(document, 'currentScript', 'get').mockReturnValue(null);
    vi.spyOn(document, 'querySelectorAll').mockImplementation(() => {
      throw new Error('boom');
    });

    const { readPageScriptNonce } =
      await import('../../src/shared/cspNonce.ts');

    expect(readPageScriptNonce()).toBeUndefined();
  });
});
