import { describe, expect, it } from 'vitest';
import {
  configIndexUrl,
  DEFAULT_CDN_HOST,
  experienceUrl,
  isConfigIndex,
  loadDomainPayload,
  resolveCdnHost,
} from '../../src/modification/shared/configUrl.ts';

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const E1 = {
  id: 'e1',
  type: 'web',
  segmentId: 1,
  device: 'all',
  timeWindow: null,
  urlConditions: [],
  priority: null,
  exclusionGroup: null,
  dateRange: null,
  display: 'always',
  variants: [],
  control: { split: 100 },
};
const E2 = { ...E1, id: 'e2' };
const INDEX = {
  v: 1 as const,
  orgTimezone: 'UTC',
  generatedAt: '2026-12-10T00:00:00Z',
  pagePatterns: [],
  flags: [{ kind: 'flag' as const, key: 'f', valueType: 'boolean' }],
  experiences: [{ id: 'e1', version: '2' }, { id: 'e2' }],
};

describe('config URLs (plan decision 121, amended: index + per experience)', () => {
  it('uses the default CDN host for the index', () => {
    expect(DEFAULT_CDN_HOST).toBe('https://cdn.intempt.com/');
    expect(configIndexUrl(TOKEN)).toBe(
      `https://cdn.intempt.com/${TOKEN}/experiences/index.json`,
    );
  });

  it('keeps a path prefix of the CDN base instead of resolving from the origin', () => {
    expect(configIndexUrl(TOKEN, 'https://x.test/cdn-local/')).toBe(
      `https://x.test/cdn-local/${TOKEN}/experiences/index.json`,
    );
    expect(experienceUrl(TOKEN, 'e1', 'https://x.test/cdn-local/')).toBe(
      `https://x.test/cdn-local/${TOKEN}/experiences/e1.json`,
    );
  });

  it('adds the trailing slash when the base omits it', () => {
    expect(configIndexUrl(TOKEN, 'https://x.test/cdn-local')).toBe(
      `https://x.test/cdn-local/${TOKEN}/experiences/index.json`,
    );
  });

  it('uses the staging host and appends the experience version', () => {
    expect(configIndexUrl(TOKEN, 'https://cdn.staging.intempt.com/')).toBe(
      `https://cdn.staging.intempt.com/${TOKEN}/experiences/index.json`,
    );
    expect(
      experienceUrl(TOKEN, 'e1', 'https://cdn.staging.intempt.com/', 'v 2'),
    ).toBe(
      `https://cdn.staging.intempt.com/${TOKEN}/experiences/e1.json?v=v+2`,
    );
  });

  it('returns null for a missing token so the caller fetches nothing', () => {
    expect(configIndexUrl('')).toBeNull();
    expect(configIndexUrl(undefined)).toBeNull();
    expect(experienceUrl('', 'e1')).toBeNull();
  });
});

describe('resolveCdnHost', () => {
  it('prefers the runtime option over the build-time script URL', () => {
    expect(
      resolveCdnHost(
        'https://cdn.staging.intempt.com/',
        'https://cdn.example.com/v1/intempt.min.js',
      ),
    ).toBe('https://cdn.staging.intempt.com/');
  });

  it('falls back to the origin of the build-time script URL', () => {
    expect(
      resolveCdnHost(undefined, 'https://cdn.example.com/v1/intempt.min.js'),
    ).toBe('https://cdn.example.com/');
  });

  it('falls back to the default when neither is usable', () => {
    expect(resolveCdnHost()).toBe(DEFAULT_CDN_HOST);
    expect(resolveCdnHost('http://insecure.test/', 'not a url')).toBe(
      DEFAULT_CDN_HOST,
    );
  });
});

describe('isConfigIndex', () => {
  it('accepts an index and an old-style empty payload', () => {
    expect(isConfigIndex(INDEX)).toBe(true);
    expect(
      isConfigIndex({
        v: 1,
        sourceId: 's',
        orgTimezone: 'UTC',
        experiences: [],
      }),
    ).toBe(true);
  });

  it('rejects a wrong version or a non-reference entry', () => {
    expect(isConfigIndex({ v: 2, experiences: [] })).toBe(false);
    expect(isConfigIndex({ v: 1, experiences: [{}] })).toBe(false);
    expect(isConfigIndex(null)).toBe(false);
  });
});

describe('loadDomainPayload (index, then experience files in parallel)', () => {
  it('fetches the index first, then every listed experience file', async () => {
    const seen: string[] = [];
    let bothRequestedBeforeAnyResolve = false;
    const payload = await loadDomainPayload({
      token: TOKEN,
      cdnHost: 'https://x.test/cdn-local/',
      fetchConfig: async (url) => {
        seen.push(url);
        if (url.endsWith('/index.json')) return INDEX;
        if (seen.filter((u) => u.includes('/experiences/e')).length === 2) {
          bothRequestedBeforeAnyResolve = true;
        }
        return url.includes('/e1.json') ? E1 : E2;
      },
    });

    expect(seen[0]).toBe(
      `https://x.test/cdn-local/${TOKEN}/experiences/index.json`,
    );
    expect(seen.slice(1).sort()).toEqual([
      `https://x.test/cdn-local/${TOKEN}/experiences/e1.json?v=2`,
      `https://x.test/cdn-local/${TOKEN}/experiences/e2.json`,
    ]);
    expect(bothRequestedBeforeAnyResolve).toBe(true);
    expect(payload).toEqual({
      v: 1,
      sourceId: '',
      orgTimezone: 'UTC',
      generatedAt: '2026-12-10T00:00:00Z',
      experiences: [E1, E2],
      experienceVersions: { e1: '2' },
      pagePatterns: [],
      flags: [{ kind: 'flag', key: 'f', valueType: 'boolean' }],
    });
  });

  it('skips an experience file that fails or does not match the index id', async () => {
    const payload = await loadDomainPayload({
      token: TOKEN,
      fetchConfig: async (url) => {
        if (url.endsWith('/index.json')) return INDEX;
        if (url.includes('/e1.json')) return { ...E1, id: 'other' };
        throw new Error('offline');
      },
    });

    expect(payload?.experiences).toEqual([]);
  });

  it('returns null when the index is missing or invalid, or the token is missing', async () => {
    expect(
      await loadDomainPayload({
        token: TOKEN,
        fetchConfig: async () => null,
      }),
    ).toBeNull();
    expect(
      await loadDomainPayload({
        token: TOKEN,
        fetchConfig: async () => ({ v: 2, experiences: [] }),
      }),
    ).toBeNull();
    expect(
      await loadDomainPayload({ token: '', fetchConfig: async () => INDEX }),
    ).toBeNull();
  });

  it('omits an experience dropped from the index or whose file is 404/null', async () => {
    const droppedFromIndex = await loadDomainPayload({
      token: TOKEN,
      fetchConfig: async (url) => {
        if (url.endsWith('/index.json')) {
          return { ...INDEX, experiences: [{ id: 'e2' }] };
        }
        return E2;
      },
    });
    expect(droppedFromIndex?.experiences).toEqual([E2]);

    const file404 = await loadDomainPayload({
      token: TOKEN,
      fetchConfig: async (url) => {
        if (url.endsWith('/index.json')) return INDEX;
        if (url.includes('/e1.json')) return null;
        return E2;
      },
    });
    expect(file404?.experiences).toEqual([E2]);

    const fileThrew = await loadDomainPayload({
      token: TOKEN,
      fetchConfig: async (url) => {
        if (url.endsWith('/index.json')) return INDEX;
        if (url.includes('/e2.json')) throw new Error('404');
        return E1;
      },
    });
    expect(fileThrew?.experiences).toEqual([E1]);
  });
});

describe('loadDomainPayload one index call (ALL removed, plan item 194)', () => {
  const PROJECT_TOKEN = 'abcdefghjkmnpqrstvwxyz02';
  const BASE = 'https://x.test/cdn-local/';
  const SOURCE_INDEX_URL = configIndexUrl(TOKEN, BASE) as string;
  const PROJECT_INDEX_URL = configIndexUrl(PROJECT_TOKEN, BASE) as string;
  const SOURCE_WITH_POINTER = { ...INDEX, projectToken: PROJECT_TOKEN };

  it('performs one index fetch and no project fetch even when the source index carries a legacy projectToken', async () => {
    const seen: string[] = [];
    const payload = await loadDomainPayload({
      token: TOKEN,
      cdnHost: BASE,
      fetchConfig: async (url) => {
        seen.push(url);
        if (url === SOURCE_INDEX_URL) return SOURCE_WITH_POINTER;
        if (url === PROJECT_INDEX_URL) {
          return {
            v: 1,
            orgTimezone: 'UTC',
            experiences: [{ id: 'a1' }],
          };
        }
        if (url.includes('/a1.json')) return { ...E1, id: 'a1' };
        return url.includes('/e1.json') ? E1 : E2;
      },
    });

    expect(
      seen.filter((url) => url.endsWith('/experiences/index.json')),
    ).toEqual([SOURCE_INDEX_URL]);
    expect(seen.some((url) => url.includes(PROJECT_TOKEN))).toBe(false);
    expect([...seen].sort()).toEqual(
      [
        SOURCE_INDEX_URL,
        experienceUrl(TOKEN, 'e1', BASE, '2') as string,
        experienceUrl(TOKEN, 'e2', BASE) as string,
      ].sort(),
    );
    expect(payload?.experiences).toEqual([E1, E2]);
  });

  it('treats a legacy projectToken field as an ignored extra index field', () => {
    expect(isConfigIndex(SOURCE_WITH_POINTER)).toBe(true);
  });
});

describe('loadDomainPayload source section (plan 236: pagePatterns read from index.source)', () => {
  const PATTERN = { pattern: '^/p/[^/]+$', kind: 'product', idFrom: 'path:id' };
  const serve = (index: unknown) => async (url: string) => {
    if (url.endsWith('/index.json')) return index;
    return url.includes('/e1.json') ? E1 : E2;
  };
  const load = (index: unknown) =>
    loadDomainPayload({ token: TOKEN, fetchConfig: serve(index) });

  it('takes the pagePatterns from the source section', async () => {
    const payload = await load({
      v: 1,
      experiences: [{ id: 'e1', version: '2' }],
      source: { pagePatterns: [PATTERN] },
    });
    expect(payload?.pagePatterns).toEqual([PATTERN]);
    expect(payload?.experiences).toEqual([E1]);
  });

  it('reads the top-level pagePatterns of an index written before the source section', async () => {
    const payload = await load({
      v: 1,
      experiences: [],
      pagePatterns: [PATTERN],
    });
    expect(payload?.pagePatterns).toEqual([PATTERN]);
  });

  it('a malformed source section keeps the payload and falls back to the top-level patterns', async () => {
    const payload = await load({
      v: 1,
      experiences: [],
      pagePatterns: [PATTERN],
      source: { pagePatterns: 'not-a-list' },
    });
    expect(payload).not.toBeNull();
    expect(payload?.pagePatterns).toEqual([PATTERN]);
  });

  it('an empty source section gives a payload without pagePatterns', async () => {
    const payload = await load({ v: 1, experiences: [], source: {} });
    expect(payload).not.toBeNull();
    expect(payload?.pagePatterns).toBeUndefined();
  });

  it('an index with a source section is still a valid index for the older validator', () => {
    expect(
      isConfigIndex({
        v: 1,
        experiences: [],
        source: { pagePatterns: [PATTERN] },
      }),
    ).toBe(true);
  });
});
