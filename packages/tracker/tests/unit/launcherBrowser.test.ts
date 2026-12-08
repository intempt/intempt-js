import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvConfig } from '../../src/shared/envConfig.ts';
import { browserDeps } from '../../src/entries/launcher.ts';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import { findExperienceLink } from '../../src/modification/shared/experienceLink.ts';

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

  it('reads the CDN link, the claim, the link tag and the modification global', () => {
    const d = browserDeps(undefined);
    expect(d.cdnLink).toBe(CDN);
    expect(d.hasExperienceLink()).toBe(false);
    const l = document.createElement('link');
    l.rel = 'preload';
    l.setAttribute('as', 'fetch');
    l.href = 'https://cdn.example.com/experiences/abc.json';
    document.head.appendChild(l);
    expect(d.hasExperienceLink()).toBe(true);
    expect(d.claimTracker()).toBe(true);
    expect(d.modification()).toBeUndefined();
    const g = { init: vi.fn() };
    (window as unknown as Record<string, unknown>).IntemptModification = g;
    expect(d.modification()).toBe(g);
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

  it('finds no experience link without a head', () => {
    expect(
      findExperienceLink({ head: null } as unknown as Document),
    ).toBeNull();
  });
});
