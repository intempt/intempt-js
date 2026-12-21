import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));
vi.mock('../../src/guard/crawlerCheck.ts', () => ({
  isCrawlerPage: () => false,
}));

let sessionDeps: { refreshConfig?: () => Promise<void> } | null = null;
vi.mock('../../src/modification/stream.ts', () => ({
  startSession: (deps: { refreshConfig?: () => Promise<void> }) => {
    sessionDeps = deps;
    return { stop() {} };
  },
}));

import { init, getLoadedPayload } from '../../src/entries/choose.ts';
import { applyHandshake } from '../../src/modification/assignments.ts';
import { resetTargetingRuntime } from '../../src/modification/targetingRuntime.ts';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import { EnvConfig } from '../../src/shared/envConfig.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const CDN_HOST = 'https://cdn.example.com/';

const experience = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  type: 'personalization',
  priority: null,
  exclusionGroup: null,
  segmentId: -1,
  device: 'all',
  dateRange: null,
  timeWindow: null,
  urlConditions: [],
  display: 'always',
  variants: [
    {
      id: `v-${id}`,
      key: 'k1',
      split: 100,
      segmentId: -1,
      device: 'all',
      timeWindow: null,
      urlConditions: [],
    },
  ],
  control: { split: 0 },
  ...over,
});

const index = (ids: string[]) => ({
  v: 1,
  sourceId: 's',
  orgTimezone: 'UTC',
  generatedAt: 'g',
  experiences: ids.map((id) => ({ id })),
});

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('choose init refreshConfig wiring (live CDN payload refresh, plan 402)', () => {
  let files: Record<string, unknown>;
  let currentIndex: unknown;

  beforeEach(() => {
    window.localStorage.clear();
    delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
    resetSharedStore();
    resetTargetingRuntime();
    window.history.replaceState({}, '', '/');
    sessionDeps = null;
    EnvConfig.initFromValues({
      VITE_CDN_LINK: 'https://cdn.example.com/v1/x.js',
    });
    files = {};
    currentIndex = index([]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.includes('/experiences/index.json')) return json(currentIndex);
        const match = /\/experiences\/([^/?]+)\.json/.exec(u);
        if (match) {
          const file = files[match[1]!];
          return file ? json(file) : json(null, 404);
        }
        return json({});
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetSharedStore();
    resetTargetingRuntime();
    window.localStorage.clear();
  });

  it('refetches the CDN config on the live signal and applies targeting and drops live', async () => {
    currentIndex = index(['e1']);
    files = { e1: experience('e1') };
    const store = getSharedStore();
    store.claimRole('tracker', '1.0.0');
    store.set('ids', { profileId: 'p', sessionId: 's' });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/experiences/index.json')) return json(currentIndex);
      const match = /\/experiences\/([^/?]+)\.json/.exec(u);
      if (match) {
        const file = files[match[1]!];
        return file ? json(file) : json(null, 404);
      }
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await init({ token: SHORT, cdnHost: CDN_HOST });
    expect(getLoadedPayload()?.experiences.map((e) => e.id)).toEqual(['e1']);
    expect(typeof sessionDeps?.refreshConfig).toBe('function');

    applyHandshake(
      store,
      {
        token: 't',
        expiresAt: 'x',
        segments: [],
        assignments: [
          {
            experienceId: 'e1',
            variantId: 'v-e1',
            variantKey: 'k1',
            control: false,
            stored: false,
          },
        ],
      },
      100,
    );
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');

    // The refreshed payload targets e1 only on /b: the open page renders control live.
    files = { e1: experience('e1', { urlConditions: ['/b'] }) };
    await sessionDeps!.refreshConfig!();
    expect(store.get('answers')?.e1?.variantKey).toBeNull();

    // Back to everyone: the same stored assignment renders again live.
    files = { e1: experience('e1') };
    await sessionDeps!.refreshConfig!();
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');

    // Dropped from index: pruned from raw assignments and answers.
    currentIndex = index([]);
    await sessionDeps!.refreshConfig!();
    expect(store.get('answers')?.e1).toBeUndefined();
    expect(store.get('assignments')?.e1).toBeUndefined();
  });

  it('rebuilds flagDefs and flagTargets from the refreshed payload', async () => {
    currentIndex = index(['f0']);
    files = { f0: experience('f0') };
    const store = getSharedStore();
    store.claimRole('tracker', '1.0.0');
    store.set('ids', { profileId: 'p', sessionId: 's' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.includes('/experiences/index.json')) return json(currentIndex);
        const match = /\/experiences\/([^/?]+)\.json/.exec(u);
        if (match) {
          const file = files[match[1]!];
          return file ? json(file) : json(null, 404);
        }
        return json({});
      }),
    );

    await init({ token: SHORT, cdnHost: CDN_HOST });
    expect(store.get('flagDefs')).toEqual({});

    currentIndex = {
      ...index(['f1']),
      flags: [{ kind: 'flag', key: 'new-nav', valueType: 'boolean' }],
    };
    files = {
      f1: experience('f1', {
        type: 'flag',
        key: 'new-nav',
        valueType: 'boolean',
        variants: [],
      }),
    };
    await sessionDeps!.refreshConfig!();

    expect(store.get('flagDefs')?.['new-nav']).toBe('boolean');
    expect(store.get('flagTargets')?.['new-nav']?.id).toBe('f1');
  });
});
