import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoTrackerEventPool } from '../../src/intemptJs/modules/autoTracker/autoTracker.eventPool.ts';
import { AutoTrackerTransport } from '../../src/intemptJs/modules/autoTracker/autoTracker.transport.ts';
import { withNoEnrich } from '../../src/intemptJs/modules/autoTracker/autoTracker.noEnrich.ts';
import { IntemptConfig } from '../../src/intemptJs/types/intemptJs.types.ts';

type NoEnrichGlobal = { __intemptNoEnrich?: unknown };

const CONFIG = {
  organization: 'org',
  sourceId: 'src',
  project: 'proj',
  writeKey: 'user.pass',
} as IntemptConfig;

const EVENTS = [
  { eventId: 'e1', eventTitle: 'pageview', data: { url: '/' } },
  { eventId: 'e2', eventTitle: 'autocapture_click' },
];

function sentTrack(fetchMock: ReturnType<typeof vi.fn>): unknown[] {
  const init = fetchMock.mock.calls[0]?.[1] as { body: string };
  return (JSON.parse(init.body) as { track: unknown[] }).track;
}

describe('SITE-DEANON-010 noEnrich on every outgoing event', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    delete (globalThis as NoEnrichGlobal).__intemptNoEnrich;
    vi.unstubAllGlobals();
  });

  it('SITE-DEANON-010 the batch transport stamps noEnrich on every event when the page opted out', async () => {
    (globalThis as NoEnrichGlobal).__intemptNoEnrich = true;
    const transport = new AutoTrackerTransport(CONFIG, 'https://api.example.com');
    const send = (
      transport as unknown as {
        _sendBatchRequest: (data: unknown[], options: object) => Promise<unknown>;
      }
    )._sendBatchRequest;
    await send.call(transport, EVENTS, {});
    expect(sentTrack(fetchMock)).toEqual([
      { eventId: 'e1', eventTitle: 'pageview', data: { url: '/', noEnrich: true }, noEnrich: true },
      { eventId: 'e2', eventTitle: 'autocapture_click', noEnrich: true },
    ]);
  });

  it('SITE-DEANON-010 the fallback event pool stamps noEnrich on every event when the page opted out', async () => {
    (globalThis as NoEnrichGlobal).__intemptNoEnrich = true;
    const pool = new AutoTrackerEventPool(CONFIG, 'https://api.example.com');
    const post = (
      pool as unknown as { _post: (events: unknown[], keepalive?: boolean) => Promise<void> }
    )._post;
    await post.call(pool, EVENTS, true);
    expect(sentTrack(fetchMock).every((event) => (event as { noEnrich?: unknown }).noEnrich === true)).toBe(true);
  });

  it('SITE-DEANON-010 events are sent unchanged when the page did not opt out', async () => {
    const transport = new AutoTrackerTransport(CONFIG, 'https://api.example.com');
    const send = (
      transport as unknown as {
        _sendBatchRequest: (data: unknown[], options: object) => Promise<unknown>;
      }
    )._sendBatchRequest;
    await send.call(transport, EVENTS, {});
    expect(sentTrack(fetchMock)).toEqual(EVENTS);
    (globalThis as NoEnrichGlobal).__intemptNoEnrich = 'yes';
    expect(withNoEnrich(EVENTS)).toBe(EVENTS);
  });
});
