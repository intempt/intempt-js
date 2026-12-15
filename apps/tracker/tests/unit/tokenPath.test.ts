import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';
import { init } from '../../src/entries/tracker.ts';
import {
  ROLE_REGISTRY_KEY,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';

// jsdom's origin is localhost, which the tracker now refuses (plan 111); localhostGuard.test.ts covers it.
vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
let urls: string[] = [];

beforeEach(() => {
  urls = [];
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [] }),
      text: async () => '',
    };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as { intempt?: unknown }).intempt;
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
});

describe('short-token path (CJS-6)', () => {
  it('never calls choose-web or the flags route with legacy empty org/project URLs', async () => {
    new IntemptJs({
      token: SHORT,
      shopify: false,
      magento: false,
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(urls.filter((u) => /choose-web|\/flags\//.test(u))).toEqual([]);
  });

  it('init({ token }) exposes the instance as window.intempt (track, consent)', () => {
    const instance = init({ token: SHORT });
    expect(window.intempt).toBe(instance);
    expect(typeof window.intempt?.track).toBe('function');
    expect(typeof window.intempt?.consent).toBe('function');
  });
});

describe('stub queue on the token path (CJS-7)', () => {
  it('replays calls queued by the snippet stub before init, in order', () => {
    const queue = [
      { method: 'identify', args: [{ userId: 'u1' }] },
      { method: 'optOut', args: [] },
    ];
    (window as { intempt?: unknown }).intempt = { _queue: queue };
    const identify = vi.spyOn(IntemptJs.prototype, 'identify');
    const optOut = vi.spyOn(IntemptJs.prototype, 'optOut');
    init({ token: SHORT });
    expect(identify).toHaveBeenCalledWith({ userId: 'u1' });
    expect(optOut).toHaveBeenCalledTimes(1);
    expect(identify.mock.invocationCallOrder[0]).toBeLessThan(
      optOut.mock.invocationCallOrder[0],
    );
    expect(queue).toHaveLength(0);
  });
});
