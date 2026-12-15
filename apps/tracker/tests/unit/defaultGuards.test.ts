import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sdkInitSrc: vi.fn(),
  webEditorInitSrc: vi.fn(),
  sdkInitFrozen: vi.fn(),
  webEditorInitFrozen: vi.fn(),
}));

vi.mock('../../src/loaders/sdkLoader.ts', () => ({
  SDK: { init: mocks.sdkInitSrc },
}));
vi.mock('../../src/loaders/webEditorLoader.ts', () => ({
  WEB_EDITOR: { init: mocks.webEditorInitSrc },
}));
vi.mock('../../frozen/src/loaders/sdkLoader.ts', () => ({
  SDK: { init: mocks.sdkInitFrozen },
}));
vi.mock('../../frozen/src/loaders/webEditorLoader.ts', () => ({
  WEB_EDITOR: { init: mocks.webEditorInitFrozen },
}));

import type { GuardContext } from '../../src/guard/trackingGuard.types.ts';
import type { TrackingGuardManager } from '../../src/guard/trackingGuard.manager.ts';

const CDN_LINK = 'https://cdn.example.com/v1/intempt.min.js';
const BROWSER =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CRAWLER =
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

function contextFor(overrides: Partial<GuardContext> = {}): GuardContext {
  return {
    url: 'http://localhost:5173/',
    hostname: 'localhost',
    pathname: '/',
    userAgent: BROWSER,
    referrer: '',
    timestamp: 1_700_000_000_000,
    searchParams: new URLSearchParams(),
    ...overrides,
  };
}

function manager(): TrackingGuardManager {
  return (
    window as unknown as {
      __intemptGuardManager: TrackingGuardManager;
    }
  ).__intemptGuardManager;
}

// import.meta.glob so tsc does not pull the frozen fork (its own IntemptJs/globals)
// into the same program as src/; Vite/Vitest resolves it at runtime.
const frozenMain = (
  import.meta as unknown as {
    glob: (pattern: string) => Record<string, () => Promise<unknown>>;
  }
).glob('../../frozen/src/main.ts');
const loadFrozenMain = (): Promise<unknown> => {
  const load = Object.values(frozenMain)[0];
  if (!load) throw new Error('frozen/src/main.ts not found');
  return load();
};

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  mocks.sdkInitSrc.mockClear();
  mocks.webEditorInitSrc.mockClear();
  mocks.sdkInitFrozen.mockClear();
  mocks.webEditorInitFrozen.mockClear();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  window.history.replaceState({}, '', '/');
  vi.stubGlobal('navigator', { userAgent: BROWSER });
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('default guards of src/main.ts', () => {
  it('does not register block-localhost and starts the SDK on localhost', async () => {
    const { EnvConfig } = await import('../../src/shared/envConfig.ts');
    EnvConfig.initFromValues({
      VITE_ENV: 'production',
      VITE_CDN_LINK: CDN_LINK,
    });

    await import('../../src/main.ts');
    await flush();

    const m = manager();
    expect(m.hasGuard('block-localhost')).toBe(false);
    expect(m.hasGuard('block-crawler-bots')).toBe(true);

    for (const hostname of [
      'localhost',
      '127.0.0.1',
      '[::1]',
      'app.localhost',
    ]) {
      expect(await m.evaluate(contextFor({ hostname }))).toEqual({
        blocked: false,
      });
    }
    expect(mocks.sdkInitSrc).toHaveBeenCalledTimes(1);
  });

  it('keeps the crawler/bot guard and ?allow_bots unchanged', async () => {
    const { EnvConfig } = await import('../../src/shared/envConfig.ts');
    EnvConfig.initFromValues({
      VITE_ENV: 'production',
      VITE_CDN_LINK: CDN_LINK,
    });
    vi.stubGlobal('navigator', { userAgent: CRAWLER });

    await import('../../src/main.ts');
    await flush();

    const result = await manager().evaluate(contextFor({ userAgent: CRAWLER }));
    expect(result.blocked).toBe(true);
    expect(result.guardId).toBe('block-crawler-bots');
    expect(mocks.sdkInitSrc).not.toHaveBeenCalled();
  });

  it('registers an enabled bot guard unless ?allow_bots disables it', async () => {
    const script = document.createElement('script');
    script.src = `${CDN_LINK}?allow_bots=1`;
    document.body.appendChild(script);
    const { EnvConfig } = await import('../../src/shared/envConfig.ts');
    EnvConfig.initFromValues({
      VITE_ENV: 'production',
      VITE_CDN_LINK: CDN_LINK,
    });

    await import('../../src/main.ts');
    await flush();

    expect(
      await manager().evaluate(contextFor({ userAgent: CRAWLER })),
    ).toEqual({ blocked: false });
    expect(mocks.sdkInitSrc).toHaveBeenCalledTimes(1);
  });
});

describe('default guards of frozen/src/main.ts', () => {
  it('does not register block-localhost and starts the SDK on localhost', async () => {
    const { EnvConfig } = await import('../../frozen/src/shared/envConfig.ts');
    EnvConfig.initFromValues({
      VITE_ENV: 'production',
      VITE_CDN_LINK: CDN_LINK,
    });

    await loadFrozenMain();
    await flush();

    const m = manager();
    expect(m.hasGuard('block-localhost')).toBe(false);
    expect(m.hasGuard('block-crawler-bots')).toBe(true);

    for (const hostname of [
      'localhost',
      '127.0.0.1',
      '[::1]',
      'app.localhost',
    ]) {
      expect(await m.evaluate(contextFor({ hostname }))).toEqual({
        blocked: false,
      });
    }
    expect(mocks.sdkInitFrozen).toHaveBeenCalledTimes(1);
  });

  it('keeps the crawler/bot guard and ?allow_bots unchanged', async () => {
    const { EnvConfig } = await import('../../frozen/src/shared/envConfig.ts');
    EnvConfig.initFromValues({
      VITE_ENV: 'production',
      VITE_CDN_LINK: CDN_LINK,
    });
    vi.stubGlobal('navigator', { userAgent: CRAWLER });

    await loadFrozenMain();
    await flush();

    const result = await manager().evaluate(contextFor({ userAgent: CRAWLER }));
    expect(result.blocked).toBe(true);
    expect(result.guardId).toBe('block-crawler-bots');
    expect(mocks.sdkInitFrozen).not.toHaveBeenCalled();
  });

  it('registers an enabled bot guard unless ?allow_bots disables it', async () => {
    const script = document.createElement('script');
    script.src = `${CDN_LINK}?allow_bots=1`;
    document.body.appendChild(script);
    const { EnvConfig } = await import('../../frozen/src/shared/envConfig.ts');
    EnvConfig.initFromValues({
      VITE_ENV: 'production',
      VITE_CDN_LINK: CDN_LINK,
    });

    await loadFrozenMain();
    await flush();

    expect(
      await manager().evaluate(contextFor({ userAgent: CRAWLER })),
    ).toEqual({ blocked: false });
    expect(mocks.sdkInitFrozen).toHaveBeenCalledTimes(1);
  });
});
