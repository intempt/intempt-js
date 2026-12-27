import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/** A View Page that waits for its title, up to the request: a real `IntemptJs` with only `fetch` stubbed. */

const { IntemptJs } = await import('../../src/intemptJs/intemptJs.ts');

type WireEvent = {
  name: string;
  payload: { timestamp: number; data?: { url?: string } }[];
};

const bodies: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sent = (name: string, path = '') =>
  bodies
    .flatMap((body) => (JSON.parse(body).track ?? []) as WireEvent[])
    .filter((e) => e.name === name)
    .flatMap((e) => e.payload)
    .filter((p) => (p.data?.url ?? '').endsWith(path));

function setVisibility(state: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
}

describe('View Page delivery after a click inside a site', () => {
  let sdk: InstanceType<typeof IntemptJs>;

  beforeAll(async () => {
    window.history.replaceState({}, '', 'http://localhost:3000/a');
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (typeof init?.body === 'string') bodies.push(init.body);
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({}),
      };
    });
    sdk = new IntemptJs({
      token: 'abcdefghjkmnpqrstvwxyz01',
      shopify: false,
      magento: false,
    });
    await sleep(100);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('goes out when the tab is hidden before the title is there', async () => {
    window.history.pushState({}, '', '/hidden');
    setVisibility('hidden');
    await sleep(100);

    expect(sent('View Page', '/hidden')).toHaveLength(1);
    setVisibility('visible');
    await sleep(500);
    setVisibility('hidden');
    await sleep(100);
    expect(sent('View Page', '/hidden')).toHaveLength(1);
    setVisibility('visible');
  });

  it('is not later than an event the new page tracks at once', async () => {
    window.history.pushState({}, '', '/product');
    await sleep(20);
    sdk.track({ eventTitle: 'Opened', data: { n: 1 } });
    await sleep(550);
    setVisibility('hidden');
    await sleep(100);

    const [view] = sent('View Page', '/product');
    const [opened] = sent('Opened');
    expect(view!.timestamp).toBeLessThanOrEqual(opened!.timestamp);
  });
});
