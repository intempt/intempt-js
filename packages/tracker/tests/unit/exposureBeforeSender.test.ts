import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startExposureSender } from '../../src/modification/bridge.ts';
import { dispatchExposure } from '../../src/modification/shared/events.ts';
import { createStore } from '../../src/modification/shared/store.ts';

// CJS-EXPOSE4: in the npm app variant() releases a stored answer while choose's init is still
// awaiting the config fetch, so the exposure is raised before any sender listens.
describe('exposure raised before the sender attaches (CJS-EXPOSE4)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    delete (window as unknown as Record<string, unknown>)
      .__intemptExposurePending;
  });

  it('is sent once the sender starts', async () => {
    const store = createStore();
    store.set('ids', { profileId: 'p1', sessionId: 's1' });
    store.set('session', {
      token: 'sess',
      expiresAt: '2030-01-01T00:00:00Z',
      clientToken: 'abcdefghjkmnpqrstvwxyz01',
    });
    dispatchExposure({
      experienceId: 'e1',
      variantKey: 'a',
      variantId: '1',
      source: 'block',
    });
    const f = vi.fn(async () => new Response('{}', { status: 200 }));
    const stop = startExposureSender({
      store,
      api: 'https://api.test/v1',
      isOptedIn: () => true,
      fetchImpl: f as unknown as typeof fetch,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(f).toHaveBeenCalledTimes(1);
    const body = JSON.parse(
      (f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    );
    expect(body.exposures[0].experienceId).toBe('e1');
    stop();
  });

  it('is not sent twice when a sender was already listening', async () => {
    const store = createStore();
    store.set('ids', { profileId: 'p1', sessionId: 's1' });
    store.set('session', {
      token: 'sess',
      expiresAt: '2030-01-01T00:00:00Z',
      clientToken: 'abcdefghjkmnpqrstvwxyz01',
    });
    const f = vi.fn(async () => new Response('{}', { status: 200 }));
    const stop = startExposureSender({
      store,
      api: 'https://api.test/v1',
      isOptedIn: () => true,
      fetchImpl: f as unknown as typeof fetch,
    });
    dispatchExposure({ experienceId: 'e2', variantKey: null, source: 'block' });
    await vi.advanceTimersByTimeAsync(100);
    expect(f).toHaveBeenCalledTimes(1);
    stop();
  });
});
