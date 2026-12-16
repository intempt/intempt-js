import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * K2 (INT-8032 T6.8) — the web editor is removed from the SDK.
 *
 * `src/main.ts` used to special-case pages opened by the editor
 * (`?openerOrigin=...&channel=...`): those loaded the editor host and never
 * initialised tracking (INT-3767). With the editor gone, every page is an
 * ordinary page: the tracking guard decides, and `SDK.init()` runs when it
 * allows. An opener query is inert — it neither loads an editor asset nor
 * skips the guard.
 *
 * The whole module is side effects at import time, so each case re-imports it
 * fresh under a different query string. The two collaborators are mocked
 * because what is under test is purely the guard-then-init decision.
 */

const mocks = vi.hoisted(() => ({
  sdkInit: vi.fn(),
  shouldBlockTracking: vi.fn(),
}));

vi.mock('../../src/loaders/sdkLoader.ts', () => ({
  SDK: { init: mocks.sdkInit },
}));

vi.mock('../../src/guard/trackingGuard.checker.ts', () => ({
  shouldBlockTracking: mocks.shouldBlockTracking,
}));

/** Loads `main.ts` against a given page URL and lets its async IIFE finish. */
async function bootWith(search: string) {
  window.history.replaceState({}, '', search);
  vi.resetModules();
  await import('../../src/main.ts');
  // The IIFE awaits the guard, so its tail runs a microtask or two after import.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const OPENER_QUERY =
  '/?openerOrigin=https%3A%2F%2Feditor.example.com&channel=nonce-1';

beforeEach(() => {
  mocks.sdkInit.mockClear();
  mocks.shouldBlockTracking.mockReset();
  mocks.shouldBlockTracking.mockResolvedValue(false);
});

afterEach(() => {
  window.history.replaceState({}, '', '/');
});

describe('main.ts bootstrap (K2: no editor branch)', () => {
  it('treats an opener-query page as ordinary: guard consulted, SDK starts when allowed', async () => {
    await bootWith(OPENER_QUERY);

    expect(mocks.shouldBlockTracking).toHaveBeenCalledTimes(1);
    expect(mocks.sdkInit).toHaveBeenCalledTimes(1);
    // No editor host is mounted on an opener page any more.
    expect(document.getElementById('intempt-root-host')).toBeNull();
  });

  it('does not initialise the SDK on an opener-query page the guard blocks', async () => {
    mocks.shouldBlockTracking.mockResolvedValue(true);

    await bootWith(OPENER_QUERY);

    expect(mocks.sdkInit).not.toHaveBeenCalled();
  });

  it('does not initialise the SDK on an ordinary page the guard blocks', async () => {
    mocks.shouldBlockTracking.mockResolvedValue(true);

    await bootWith('/');

    expect(mocks.sdkInit).not.toHaveBeenCalled();
  });

  it('initialises the SDK on an ordinary page the guard allows', async () => {
    await bootWith('/');

    expect(mocks.shouldBlockTracking).toHaveBeenCalledTimes(1);
    expect(mocks.sdkInit).toHaveBeenCalledTimes(1);
  });

  it('treats a half-specified opener query as an ordinary page', async () => {
    mocks.shouldBlockTracking.mockResolvedValue(true);

    await bootWith('/?openerOrigin=https%3A%2F%2Feditor.example.com');

    expect(mocks.shouldBlockTracking).toHaveBeenCalledTimes(1);
    expect(mocks.sdkInit).not.toHaveBeenCalled();
  });
});
