import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';

/**
 * INT-9178. This SDK is kept only for the customers who still load it, so starting it must
 * make no flag or experience request, and tracking must still send its events.
 */

const CONFIG = {
  organization: 'acme',
  sourceId: 'src-1',
  project: 'proj-1',
  writeKey: 'user.pass',
  shopify: false,
  magento: false,
};

const FLAG_OR_CHOICE_URL = /choose-web|\/flags\/all|\/flags\/stream/;

type Sent = { url: string; body: string };

describe('v7 SDK keeps only tracking (INT-9178)', () => {
  let sent: Sent[];
  let eventSourceCount: number;

  beforeEach(() => {
    sent = [];
    eventSourceCount = 0;
    const record = (url: unknown, body: unknown) => {
      sent.push({
        url: String(url),
        body: typeof body === 'string' ? body : JSON.stringify(body ?? null),
      });
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: { body?: unknown }) => {
        record(url, init?.body);
        return {
          ok: true,
          status: 200,
          json: async () => (String(url).includes('/flags/all') ? { flags: {} } : {}),
          text: async () => '',
        };
      }),
    );

    class FakeXhr {
      url = '';
      open(_method: string, url: string) {
        this.url = url;
      }
      setRequestHeader() {}
      send(body: unknown) {
        record(this.url, body);
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr);

    vi.stubGlobal(
      'EventSource',
      class {
        constructor() {
          eventSourceCount++;
        }
        close() {}
      },
    );

    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: vi.fn((url: unknown, body: unknown) => {
        record(url, body);
        return true;
      }),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('starting the SDK requests no choose-web, flags/all or flags/stream and opens no EventSource', async () => {
    const sdk = new IntemptJs({ ...CONFIG });
    expect(sdk.isUserOptIn()).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(sent.filter((s) => FLAG_OR_CHOICE_URL.test(s.url))).toEqual([]);
    expect(eventSourceCount).toBe(0);
  });

  it('reading a flag sends no flag request', async () => {
    const sdk = new IntemptJs({ ...CONFIG });
    void sdk.boolVariation('new-checkout', false);

    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(sent.filter((s) => FLAG_OR_CHOICE_URL.test(s.url))).toEqual([]);
  });

  it('tracking still sends its events', async () => {
    const sdk = new IntemptJs({ ...CONFIG });

    sdk.track({ eventTitle: 'INT-9178 probe', data: { a: 1 } } as never);

    await vi.waitFor(
      () => {
        expect(sent.some((s) => s.body.includes('INT-9178 probe'))).toBe(true);
      },
      { timeout: 5000 },
    );
  });
});
