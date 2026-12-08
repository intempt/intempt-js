import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvConfig } from '../../src/shared/envConfig.ts';
import { browserDeps } from '../../src/entries/launcher.ts';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';

const CDN = 'https://cdn.example.com/v1/intempt.min.js';

function reset() {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  delete (window as unknown as Record<string, unknown>).IntemptModification;
  resetSharedStore();
  document.head.innerHTML = '';
}
beforeEach(() => {
  EnvConfig.initFromValues({ VITE_CDN_LINK: CDN });
  reset();
});
afterEach(reset);

describe('browserDeps', () => {
  it('injects an async script into head with the nonce and onload', () => {
    const onLoad = vi.fn();
    browserDeps('n0nce').inject('https://x.test/a.js', onLoad);
    const el = document.head.querySelector('script') as HTMLScriptElement;
    expect(el.src).toBe('https://x.test/a.js');
    expect(el.async).toBe(true);
    expect(el.nonce).toBe('n0nce');
    expect(el.onload).toBe(onLoad);
  });

  it('sets no nonce or onload when none is given', () => {
    browserDeps(undefined).inject('https://x.test/a.js');
    const el = document.head.querySelector('script') as HTMLScriptElement;
    expect(el.nonce).toBe('');
    expect(el.onload).toBeNull();
  });

  it('reads the CDN link, the claim and the modification global', () => {
    const d = browserDeps(undefined);
    expect(d.cdnLink).toBe(CDN);
    expect(d.claimTracker()).toBe(true);
    expect(d.modification()).toBeUndefined();
    const g = { init: vi.fn() };
    (window as unknown as Record<string, unknown>).IntemptModification = g;
    expect(d.modification()).toBe(g);
  });

  it('fetchConfig returns the parsed body, and null for a failed or unparsable answer', async () => {
    const d = browserDeps(undefined);
    const f = vi.fn(async () => new Response('{"v":1}', { status: 200 }));
    vi.stubGlobal('fetch', f);
    expect(await d.fetchConfig('https://x.test/c.json')).toEqual({ v: 1 });
    expect(f).toHaveBeenCalledWith('https://x.test/c.json', {
      credentials: 'omit',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('x', { status: 404 })),
    );
    expect(await d.fetchConfig('https://x.test/c.json')).toBeNull();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not json', { status: 200 })),
    );
    expect(await d.fetchConfig('https://x.test/c.json')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('syncIds publishes the core cookie ids to the shared store', () => {
    document.cookie = 'profileId=p1; path=/';
    document.cookie = `intempt_session=${encodeURIComponent(JSON.stringify({ id: 's1' }))}; path=/`;
    browserDeps(undefined).syncIds();
    expect(getSharedStore().get('ids')).toEqual({
      profileId: 'p1',
      sessionId: 's1',
    });
    document.cookie = 'profileId=; Max-Age=0; path=/';
    document.cookie = 'intempt_session=; Max-Age=0; path=/';
  });
});
