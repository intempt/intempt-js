import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvConfig } from '../../src/shared/envConfig.ts';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import { claimTrackerRole } from '../../src/entries/tracker.ts';
import { getLoadedPayload, init } from '../../src/entries/modification.ts';
import { startModificationIfLinked } from '../../src/entries/launcher.ts';

const b64 = (v: unknown) =>
  btoa(JSON.stringify(v))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const TOKEN = `${b64({ alg: 'ES256' })}.${b64({ org: 'acme', project: 'shop', source: '1841503112918048768' })}.sig`;
const CDN_LINK = 'https://cdn.example.com/v1/intempt.min.js';
const PAYLOAD = {
  v: 1,
  sourceId: '1841503112918048768',
  orgTimezone: 'UTC',
  generatedAt: '2026-12-01T00:00:00Z',
  experiences: [],
};

function addLink(): void {
  const l = document.createElement('link');
  l.rel = 'preload';
  l.setAttribute('as', 'fetch');
  l.href = `https://cdn.example.com/experiences/${TOKEN}.json`;
  document.head.appendChild(l);
}

function reset(): void {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  delete (window as unknown as Record<string, unknown>).IntemptModification;
}

beforeEach(() => {
  EnvConfig.initFromValues({ VITE_CDN_LINK: CDN_LINK });
  reset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  reset();
});

describe('tracker entry', () => {
  it('claims the tracker role once; a second claimant stands down', () => {
    expect(claimTrackerRole()).toBe(true);
    expect(getSharedStore().ownsRole('tracker')).toBe(true);
    resetSharedStore();
    expect(claimTrackerRole()).toBe(false);
  });
});

describe('modification init (C-6.3)', () => {
  it('loads the payload from the link tag and claims its role', async () => {
    claimTrackerRole();
    addLink();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => PAYLOAD })),
    );
    await init({ token: TOKEN });
    expect(getLoadedPayload()).toEqual(PAYLOAD);
    expect(getSharedStore().ownsRole('modification')).toBe(true);
  });

  it('does nothing without a link tag, and releases the role', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await init({ token: TOKEN });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSharedStore().hasRole('modification')).toBe(false);
  });

  it('refuses a value that is not a token, before any request', async () => {
    addLink();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await init({ token: 'not-a-token' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSharedStore().hasRole('modification')).toBe(false);
  });

  it('never throws when the payload request fails', async () => {
    addLink();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    await expect(init({ token: TOKEN })).resolves.toBeUndefined();
  });
});

describe('launcher (C-6.3: link tag is the only switch)', () => {
  function embed(src: string): void {
    const s = document.createElement('script');
    s.src = src;
    document.body.appendChild(s);
  }
  const injected = () =>
    Array.from(document.head.querySelectorAll('script')).map((s) => s.src);

  it('injects the sibling modification bundle when link + token embed exist', () => {
    embed(`https://cdn.example.com/${TOKEN}`);
    addLink();
    startModificationIfLinked();
    expect(injected()).toEqual([
      'https://cdn.example.com/v1/modification.min.js',
    ]);
  });

  it('loads nothing without the link tag', () => {
    embed(`https://cdn.example.com/${TOKEN}`);
    startModificationIfLinked();
    expect(injected()).toEqual([]);
  });

  it('loads nothing for a legacy ?key= embed even with the link', () => {
    embed(`${CDN_LINK}?organization=acme&key=a.b`);
    addLink();
    startModificationIfLinked();
    expect(injected()).toEqual([]);
  });

  it('calls init with the embed token once the bundle loads', () => {
    embed(`https://cdn.example.com/${TOKEN}`);
    addLink();
    const initMock = vi.fn(async () => {});
    (window as unknown as Record<string, unknown>).IntemptModification = {
      init: initMock,
    };
    startModificationIfLinked();
    const el = document.head.querySelector('script') as HTMLScriptElement;
    el.onload?.(new Event('load'));
    expect(initMock).toHaveBeenCalledWith({ token: TOKEN });
  });
});
