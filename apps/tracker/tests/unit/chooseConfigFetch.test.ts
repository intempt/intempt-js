import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom's origin is localhost, which the tracker refuses (plan 111).
vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));
vi.mock('../../src/guard/crawlerCheck.ts', () => ({
  isCrawlerPage: () => false,
}));
vi.mock('../../src/modification/stream.ts', () => ({
  startSession: () => ({ stop() {} }),
}));

import { EnvConfig } from '../../src/shared/envConfig.ts';
import { getLoadedPayload, init } from '../../src/entries/choose.ts';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import type { DomainPayload } from '../../src/modification/payload.types.ts';

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const CDN_LINK = 'https://cdn.example.com/v1/intempt.min.js';
const CONFIG = {
  v: 1 as const,
  sourceId: 's',
  orgTimezone: 'UTC',
  generatedAt: 'x',
  experiences: [],
};

function reset(): void {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  document.head.innerHTML = '';
}

beforeEach(() => {
  EnvConfig.initFromValues({ VITE_CDN_LINK: CDN_LINK });
  reset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  reset();
});

describe('choose init Content-Type guard (decision 123 D4)', () => {
  it.each([
    ['text/html', 'text/html'],
    ['text/plain default', undefined],
  ])(
    'ignores a 200 config reply with %s Content-Type',
    async (_name, contentType) => {
      const fetchMock = vi.fn(
        async () =>
          new Response(JSON.stringify(CONFIG), {
            status: 200,
            ...(contentType
              ? { headers: { 'content-type': contentType } }
              : {}),
          }),
      );
      vi.stubGlobal('fetch', fetchMock);
      await init({ token: TOKEN });
      expect(getLoadedPayload()).toBeNull();
    },
  );

  it('promotes persisted pending push state on page load before release', async () => {
    reset();
    const store = getSharedStore();
    store.set('pendingSegments', { ids: [4], at: 9 });
    store.set('pendingAssignments', {
      e1: {
        experienceId: 'e1',
        variantId: 'v1',
        variantKey: 'k1',
        control: false,
        stored: false,
        priority: null,
        at: 10,
      },
    });
    const payload: DomainPayload = {
      v: 1,
      sourceId: 's',
      orgTimezone: 'UTC',
      generatedAt: 'g',
      experiences: [
        {
          id: 'e1',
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
              id: 'v1',
              key: 'k1',
              split: 100,
              segmentId: -1,
              device: 'all',
              timeWindow: null,
              urlConditions: [],
              display: 'always',
              priority: null,
            },
          ],
          control: { split: 100 },
        },
      ],
    };
    await init({ token: TOKEN, payload });
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(store.get('segments')).toEqual({ ids: [4], at: 9 });
    expect(store.get('pendingAssignments')).toBeNull();
  });

  it('replaces flagDefs with an empty map when a new payload has no flags', async () => {
    reset();
    const store = getSharedStore();
    const withFlag: DomainPayload = {
      ...CONFIG,
      experiences: [
        {
          id: '1027',
          type: 'flag',
          priority: null,
          exclusionGroup: null,
          segmentId: -1,
          device: 'all',
          dateRange: null,
          timeWindow: null,
          urlConditions: [],
          display: 'always',
          variants: [],
          control: { split: 0 },
          key: 'seed_flag',
          valueType: 'boolean',
        },
      ],
    };
    await init({ token: TOKEN, payload: withFlag });
    expect(store.get('flagDefs')).toEqual({ seed_flag: 'boolean' });
    await init({ token: TOKEN, payload: CONFIG });
    expect(store.get('flagDefs')).toEqual({});
  });
});
