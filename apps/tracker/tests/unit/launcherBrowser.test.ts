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

  it('fetchConfig fetches with credentials omit and returns the parsed application/json body', async () => {
    const d = browserDeps();
    const f = vi.fn(
      async () =>
        new Response('{"v":1}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', f);
    expect(await d.fetchConfig('https://x.test/c.json')).toEqual({ v: 1 });
    expect(f).toHaveBeenCalledWith('https://x.test/c.json', {
      credentials: 'omit',
    });
    vi.unstubAllGlobals();
  });

  it('fetchConfig rejects a non-JSON Content-Type even when the body is JSON (123 D4)', async () => {
    const d = browserDeps();
    const responses = [
      () =>
        new Response('{"v":1}', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      () =>
        new Response('{"v":1}', {
          status: 200,
          headers: { 'content-type': 'text/plain;charset=UTF-8' },
        }),
      // No explicit Content-Type: Response defaults to text/plain.
      () => new Response('{"v":1}', { status: 200 }),
    ];
    for (const make of responses) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => make()),
      );
      expect(await d.fetchConfig('https://x.test/c.json')).toBeNull();
    }
    vi.unstubAllGlobals();
  });

  it('fetchConfig accepts application/json with a charset parameter', async () => {
    const d = browserDeps();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('{"v":1}', {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          }),
      ),
    );
    expect(await d.fetchConfig('https://x.test/c.json')).toEqual({ v: 1 });
    vi.unstubAllGlobals();
  });

  it('fetchConfig returns null for application/json with an unparseable body', async () => {
    const d = browserDeps();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('not json', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    expect(await d.fetchConfig('https://x.test/c.json')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('fetchConfig returns null for a non-ok response', async () => {
    const d = browserDeps();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('x', {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    expect(await d.fetchConfig('https://x.test/c.json')).toBeNull();
    vi.unstubAllGlobals();
  });
});
