import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';
import type { DeliveryFailure } from '../../src/shared/queue/requestBatcher.ts';

// Ro-bot mcp-1794592985-70 n3:rules:F1: the SDK is configured only from its script src, so
// a hook passed in IntemptConfig cannot be set by an integrator. The listeners are registered
// on the live instance instead, after the SDK has built every module that reports through them.

function sdk() {
  return new IntemptJs({
    token: 'abcdefghjkmnpqrstvwxyz01',
  } as never);
}

const respond = (status: number) =>
  vi.fn().mockResolvedValue({
    ok: status < 400,
    status,
    headers: { get: () => null },
    json: async () => ({}),
  });

beforeEach(() => {
  vi.stubGlobal('btoa', (s: string) =>
    Buffer.from(s, 'binary').toString('base64'),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('listeners registered on a live instance', () => {
  it('onDeliveryFailure(listener) receives a consent record the server rejected', async () => {
    const client = sdk();
    const fetchMock = respond(400);
    vi.stubGlobal('fetch', fetchMock);
    const failures: DeliveryFailure[] = [];
    client.onDeliveryFailure((f) => failures.push(f));

    client.consent({ action: 'accept', validUntil: Date.now() + 1000 });

    // The rejected track batch reports too; the consent record is the one with no event ids.
    const consentFailure = () => failures.find((f) => f.eventIds.length === 0);
    await vi.waitFor(() => expect(consentFailure()).toBeDefined());
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('consents')),
    ).toBe(true);
    expect(consentFailure()).toMatchObject({
      kind: 'terminal',
      status: 400,
      terminal: true,
      eventCount: 1,
      eventIds: [],
    });
  });

  it('a later registration replaces the earlier one, and null removes it', async () => {
    const fetchMock = respond(400);
    vi.stubGlobal('fetch', fetchMock);
    const client = sdk();
    const first = vi.fn();
    const second = vi.fn();

    client.onDeliveryFailure(first);
    client.onDeliveryFailure(second);
    client.consent({ action: 'accept', validUntil: Date.now() + 1000 });
    await vi.waitFor(() => expect(second).toHaveBeenCalled());
    const seenByThen = second.mock.calls.length;
    client.onDeliveryFailure(null);
    client.consent({ action: 'reject', validUntil: Date.now() + 1000 });
    await vi.waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([url]) =>
          String(url).includes('consents'),
        ),
      ).toHaveLength(2),
    );

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(seenByThen);
  });
});
