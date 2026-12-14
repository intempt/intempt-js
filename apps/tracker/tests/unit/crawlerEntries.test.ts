import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom's origin is localhost, which the tracker now refuses (plan 111); localhostGuard.test.ts covers it.
vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));

vi.mock('../../src/intemptJs/intemptJs.ts', () => ({ IntemptJs: vi.fn() }));

import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';
import { EnvConfig } from '../../src/shared/envConfig.ts';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import { initTracker } from '../../src/entries/tracker.ts';
import { getLoadedPayload, init } from '../../src/entries/choose.ts';
import type { IntemptConfig } from '../../src/intemptJs/types/intemptJs.types.ts';

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const CDN_LINK = 'https://cdn.example.com/v1/intempt.min.js';
const PAYLOAD = {
  v: 1,
  sourceId: '1841503112918048768',
  orgTimezone: 'UTC',
  generatedAt: '2026-12-01T00:00:00Z',
  experiences: [],
};
const BROWSER =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CRAWLERS = [
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
  'Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)',
  'Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)',
];

const asUserAgent = (userAgent: string) =>
  vi.stubGlobal('navigator', { userAgent });

function addLink(): void {
  const l = document.createElement('link');
  l.rel = 'preload';
  l.setAttribute('as', 'fetch');
  l.href = `https://cdn.example.com/experiences/${TOKEN}.json`;
  document.head.appendChild(l);
}

function reset(): void {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  document.head.innerHTML = '';
}

beforeEach(() => {
  EnvConfig.initFromValues({ VITE_CDN_LINK: CDN_LINK });
  reset();
  vi.mocked(IntemptJs).mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  reset();
});

describe('npm tracker entry and crawlers', () => {
  it.each(CRAWLERS)('starts nothing for %s', (ua) => {
    asUserAgent(ua);
    expect(initTracker({} as IntemptConfig)).toBeNull();
    expect(IntemptJs).not.toHaveBeenCalled();
    expect(getSharedStore().hasRole('tracker')).toBe(false);
  });

  it('starts the tracker for a normal browser', () => {
    asUserAgent(BROWSER);
    expect(initTracker({} as IntemptConfig)).not.toBeNull();
    expect(IntemptJs).toHaveBeenCalledTimes(1);
    expect(getSharedStore().ownsRole('tracker')).toBe(true);
  });
});

describe('modification init and crawlers', () => {
  it.each(CRAWLERS)('makes no network call for %s', async (ua) => {
    asUserAgent(ua);
    addLink();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await init({ token: TOKEN });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getLoadedPayload()).toBeNull();
    expect(getSharedStore().hasRole('modification')).toBe(false);
  });

  it('loads the payload for a normal browser', async () => {
    asUserAgent(BROWSER);
    addLink();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => PAYLOAD,
    }));
    vi.stubGlobal('fetch', fetchMock);
    await init({ token: TOKEN });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getLoadedPayload()).not.toBeNull();
  });
});
