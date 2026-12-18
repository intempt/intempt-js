import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHOOSE_CONTRACT_VERSION,
  CHOOSE_FILE,
  CHOOSE_GLOBAL,
} from '../../src/modification/hideContract.ts';

const { initTracker, initChoose } = vi.hoisted(() => ({
  initTracker: vi.fn(() => ({})),
  initChoose: vi.fn(async () => {}),
}));

// The launcher entry's job is token resolution, the config fetch and starting the tracker +
// choose entries. The entries themselves are mocked so these tests do not depend on the
// tracker/choose runtime guards (isLocalHost/crawler/roles); those have their own suites.
vi.mock('../../src/entries/tracker.ts', () => ({ init: initTracker }));
vi.mock('../../src/entries/choose.ts', () => ({ init: initChoose }));

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const CDN_LINK = 'https://cdn.example.com/v1/intempt.min.js';
const CDN_HOST = 'https://cdn.example.com/';

const jsonResponse = (body: unknown) => ({
  ok: true,
  headers: new Headers({ 'content-type': 'application/json' }),
  json: async (): Promise<unknown> => body,
});

async function loadLauncher(setupGlobals: () => void): Promise<void> {
  vi.resetModules();
  const { EnvConfig } = await import('../../src/shared/envConfig.ts');
  EnvConfig.initFromValues({ VITE_CDN_LINK: CDN_LINK });
  setupGlobals();
  await import('../../src/entries/launcher.iife.ts');
}

// choose is a separate lazy file: the launcher injects it and takes its entry on load. jsdom does
// not run injected scripts, so the test plays that file: it leaves the entry and fires load.
function playChooseFile(): void {
  const script = document.head.querySelector(
    `script[src$="${CHOOSE_FILE}"]`,
  ) as HTMLScriptElement | null;
  if (!script) throw new Error('choose file was not injected');
  (window as unknown as Record<string, unknown>)[CHOOSE_GLOBAL] = {
    version: CHOOSE_CONTRACT_VERSION,
    init: initChoose,
    release: () => {},
  };
  script.dispatchEvent(new Event('load'));
}

beforeEach(() => {
  initTracker.mockClear();
  initChoose.mockClear();
  document.head.innerHTML = '';
  delete (window as unknown as Record<string, unknown>)[CHOOSE_GLOBAL];
  delete (window as unknown as Record<string, unknown>).__INTEMPT_TOKEN__;
  delete (window as unknown as Record<string, unknown>).__intemptSource;
  Object.defineProperty(document, 'currentScript', {
    value: null,
    configurable: true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).__INTEMPT_TOKEN__;
  delete (window as unknown as Record<string, unknown>).__intemptSource;
  Object.defineProperty(document, 'currentScript', {
    value: null,
    configurable: true,
  });
});

describe('launcher IIFE (published script entry)', () => {
  it('fetches <token>/experiences/index.json, then each experience file with ?v=, and starts tracker + choose', async () => {
    const index = {
      v: 1,
      sourceId: 'src-1',
      orgTimezone: 'UTC',
      generatedAt: '2026-12-15T00:00:00Z',
      experiences: [{ id: 'e1', version: 'v1abc' }],
    };
    const experience = { id: 'e1', type: 'web', variants: [] };
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u === `${CDN_HOST}${TOKEN}/experiences/index.json`) {
        return jsonResponse(index);
      }
      if (u === `${CDN_HOST}${TOKEN}/experiences/e1.json?v=v1abc`) {
        return jsonResponse(experience);
      }
      return { ok: false, json: async (): Promise<null> => null };
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadLauncher(() => {
      (window as unknown as Record<string, unknown>).__INTEMPT_TOKEN__ = TOKEN;
    });
    playChooseFile();
    await vi.waitFor(() => expect(initChoose).toHaveBeenCalled());

    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls).toEqual([
      `${CDN_HOST}${TOKEN}/experiences/index.json`,
      `${CDN_HOST}${TOKEN}/experiences/e1.json?v=v1abc`,
    ]);
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toEqual({
      credentials: 'omit',
    });
    expect(initTracker).toHaveBeenCalledWith({ token: TOKEN, shopify: false });
    expect(initChoose).toHaveBeenCalledWith({
      token: TOKEN,
      shopify: false,
      payload: {
        v: 1,
        sourceId: 'src-1',
        orgTimezone: 'UTC',
        generatedAt: '2026-12-15T00:00:00Z',
        experiences: [experience],
      },
    });
    expect(
      (window as unknown as Record<string, unknown>).__INTEMPT_TOKEN__,
    ).toBeUndefined();
  });

  it('reads the token from its own script URL when no global is set', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        v: 1,
        orgTimezone: 'UTC',
        generatedAt: '',
        experiences: [],
        flags: [{ kind: 'flag', key: 'checkout_copy', valueType: 'string' }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await loadLauncher(() => {
      Object.defineProperty(document, 'currentScript', {
        value: { src: `${CDN_HOST}v1/${TOKEN}` },
        configurable: true,
      });
    });
    playChooseFile();
    await vi.waitFor(() => expect(initChoose).toHaveBeenCalled());

    expect(initTracker).toHaveBeenCalledWith({ token: TOKEN, shopify: false });
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe(
      `${CDN_HOST}${TOKEN}/experiences/index.json`,
    );
  });

  it('starts from the legacy window.__intemptSource.token and removes the global', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        v: 1,
        orgTimezone: 'UTC',
        generatedAt: '',
        experiences: [],
        flags: [{ kind: 'flag', key: 'checkout_copy', valueType: 'string' }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await loadLauncher(() => {
      (window as unknown as Record<string, unknown>).__intemptSource = {
        token: TOKEN,
        extra: { shopify: true },
      };
    });
    playChooseFile();
    await vi.waitFor(() => expect(initChoose).toHaveBeenCalled());

    expect(initTracker).toHaveBeenCalledWith({ token: TOKEN, shopify: true });
    expect(initChoose).toHaveBeenCalledWith({
      token: TOKEN,
      shopify: true,
      payload: expect.objectContaining({ v: 1, experiences: [] }),
    });
    expect(
      (window as unknown as Record<string, unknown>).__intemptSource,
    ).toBeUndefined();
  });

  it('starts the tracker but not choose when the config has no experiences and no flags (K1)', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        v: 1,
        orgTimezone: 'UTC',
        generatedAt: '',
        experiences: [],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await loadLauncher(() => {
      (window as unknown as Record<string, unknown>).__INTEMPT_TOKEN__ = TOKEN;
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(initTracker).toHaveBeenCalledWith({ token: TOKEN, shopify: false });
    expect(initChoose).not.toHaveBeenCalled();
  });

  it('does nothing and does not throw for a malformed legacy __intemptSource', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await loadLauncher(() => {
      (window as unknown as Record<string, unknown>).__intemptSource = {
        token: 'bad',
        organization: 'o',
        project: 'p',
        source: 's',
        key: 'k',
      };
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(initTracker).not.toHaveBeenCalled();
    expect(initChoose).not.toHaveBeenCalled();
    expect(
      (window as unknown as Record<string, unknown>).__intemptSource,
    ).toBeUndefined();
  });
});
