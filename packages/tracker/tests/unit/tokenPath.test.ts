import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';
import { init } from '../../src/entries/tracker.ts';
import { resetSharedStore } from '../../src/modification/shared/store.ts';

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
  resetSharedStore();
});

describe('short-token path (CJS-6)', () => {
  it('never calls choose-web or the flags route with legacy empty org/project URLs', async () => {
    new IntemptJs({
      token: SHORT,
      organization: '',
      project: '',
      sourceId: '',
      writeKey: '',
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
