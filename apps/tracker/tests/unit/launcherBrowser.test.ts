import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvConfig } from '../../src/shared/envConfig.ts';
import { browserDeps } from '../../src/entries/launcher.ts';
import {
  ROLE_REGISTRY_KEY,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';

const CDN = 'https://cdn.example.com/v1/intempt.min.js';

function reset() {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  document.head.innerHTML = '';
}
beforeEach(() => {
  EnvConfig.initFromValues({ VITE_CDN_LINK: CDN });
  reset();
});
afterEach(reset);

describe('browserDeps', () => {
  it('reads the CDN base and starts choose through the bundled entry', () => {
    const d = browserDeps();
    expect(d.cdnHost).toBe('https://cdn.example.com/');
    expect(typeof d.startChoose).toBe('function');
  });

  it('fetchConfig returns the parsed body, and null for a failed or unparsable answer', async () => {
    const d = browserDeps();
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
});
