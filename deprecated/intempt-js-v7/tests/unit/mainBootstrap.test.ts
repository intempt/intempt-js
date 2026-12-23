import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `src/main.ts` is the bundle's entry point: an IIFE that decides, once per page
 * load, whether this SDK starts. The web editor is gone (INT-9178-R3), so the
 * `?openerOrigin=...&channel=...` query is ignored: such a page goes through the
 * tracking guard like any other page, and nothing editor-related loads.
 *
 * The whole module is side effects at import time, so each case re-imports it
 * fresh under a different query string. The SDK and the guard are mocked because
 * what is under test is the bootstrap decision, not what they do.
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

const EDITOR_ORIGIN = 'https://editor.example.com';
const OPENER_QUERY =
  `/?openerOrigin=${encodeURIComponent(EDITOR_ORIGIN)}&channel=nonce-1`;

beforeEach(() => {
  mocks.sdkInit.mockClear();
  mocks.shouldBlockTracking.mockReset();
  mocks.shouldBlockTracking.mockResolvedValue(false);
});

afterEach(() => {
  window.history.replaceState({}, '', '/');
  vi.unstubAllGlobals();
});

describe('main.ts bootstrap with the editor query (INT-9178-R3)', () => {
  it('loads no editor: no message listener, no host element, no CSS fetch', async () => {
    const addListener = vi.spyOn(window, 'addEventListener');
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => '',
    }));
    vi.stubGlobal('fetch', fetchSpy);

    await bootWith(OPENER_QUERY);

    window.dispatchEvent(
      new MessageEvent('message', {
        origin: EDITOR_ORIGIN,
        data: {
          type: 'INIT',
          channel: 'nonce-1',
          payload: {
            organization: 'org',
            project: 'proj',
            experience: {},
            variantId: 'v1',
            token: 't',
            view: 'control',
          },
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(addListener.mock.calls.map((c) => c[0])).not.toContain('message');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(document.getElementById('intempt-root-host')).toBeNull();
  });

  it('treats the page like any other: the guard decides and the SDK starts', async () => {
    await bootWith(OPENER_QUERY);

    expect(mocks.shouldBlockTracking).toHaveBeenCalledTimes(1);
    expect(mocks.sdkInit).toHaveBeenCalledTimes(1);
  });

  it('does not start the SDK when the guard blocks the page', async () => {
    mocks.shouldBlockTracking.mockResolvedValue(true);

    await bootWith(OPENER_QUERY);

    expect(mocks.shouldBlockTracking).toHaveBeenCalledTimes(1);
    expect(mocks.sdkInit).not.toHaveBeenCalled();
  });
});

describe('main.ts bootstrap on an ordinary page', () => {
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
});
