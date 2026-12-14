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
});

describe('loadDomainPayload project-index chain (decision 127c)', () => {
  const PROJECT_TOKEN = 'abcdefghjkmnpqrstvwxyz02';
  const BASE = 'https://x.test/cdn-local/';
  const SOURCE_INDEX_URL = configIndexUrl(TOKEN, BASE) as string;
  const PROJECT_INDEX_URL = configIndexUrl(PROJECT_TOKEN, BASE) as string;
  const SOURCE_WITH_POINTER = { ...INDEX, projectToken: PROJECT_TOKEN };
  const PROJECT_INDEX = {
    v: 1 as const,
    orgTimezone: 'UTC',
    generatedAt: '2026-12-10T00:00:00Z',
    experiences: [{ id: 'a1', version: '9' }],
  };
  const A1 = { ...E1, id: 'a1' };

  it('fetches the project index and appends its ALL experiences after the source ones', async () => {
    const seen: string[] = [];
    const payload = await loadDomainPayload({
      token: TOKEN,
      cdnHost: BASE,
      fetchConfig: async (url) => {
        seen.push(url);
        if (url === SOURCE_INDEX_URL) return SOURCE_WITH_POINTER;
        if (url === PROJECT_INDEX_URL) return PROJECT_INDEX;
        if (url.includes('/a1.json')) return A1;
        return url.includes('/e1.json') ? E1 : E2;
      },
    });

    expect(seen[0]).toBe(SOURCE_INDEX_URL);
    expect(seen).toContain(PROJECT_INDEX_URL);
    expect(seen).toContain(experienceUrl(PROJECT_TOKEN, 'a1', BASE, '9'));
    expect(payload?.experiences).toEqual([E1, E2, A1]);
  });

  it('starts the source files before the project-index request (127c latency ordering)', async () => {
    const seen: string[] = [];
    await loadDomainPayload({
      token: TOKEN,
      cdnHost: BASE,
      fetchConfig: async (url) => {
        seen.push(url);
        if (url === SOURCE_INDEX_URL) return SOURCE_WITH_POINTER;
        if (url === PROJECT_INDEX_URL) return PROJECT_INDEX;
        if (url.includes('/a1.json')) return A1;
        return url.includes('/e1.json') ? E1 : E2;
      },
    });

    const sourceFileUrl = experienceUrl(TOKEN, 'e2', BASE) as string;
    expect(seen.indexOf(sourceFileUrl)).toBeGreaterThanOrEqual(0);
    expect(seen.indexOf(sourceFileUrl)).toBeLessThan(
      seen.indexOf(PROJECT_INDEX_URL),
    );
  });

  it('dedupes by experience id, keeping the source copy first', async () => {
    const sourceE1 = { ...E1, type: 'web' };
    const projectE1 = { ...E1, type: 'api' };
    const payload = await loadDomainPayload({
      token: TOKEN,
      cdnHost: BASE,
      fetchConfig: async (url) => {
        if (url === SOURCE_INDEX_URL) {
          return {
            v: 1,
            orgTimezone: 'UTC',
            projectToken: PROJECT_TOKEN,
            experiences: [{ id: 'e1' }],
          };
        }
        if (url === PROJECT_INDEX_URL) {
          return {
            v: 1,
            orgTimezone: 'UTC',
            experiences: [{ id: 'e1' }, { id: 'a1' }],
          };
        }
        if (url.includes(`/${PROJECT_TOKEN}/experiences/e1.json`)) {
          return projectE1;
        }
        if (url.includes('/a1.json')) return A1;
        return sourceE1;
      },
    });

    expect(payload?.experiences.map((experience) => experience.id)).toEqual([
      'e1',
      'a1',
    ]);
    expect(payload?.experiences[0]).toEqual(sourceE1);
  });

  it('keeps the source experiences when the project index is missing, invalid or throws', async () => {
    const variants: Array<unknown | Error> = [
      null,
      { v: 2, experiences: [] },
      new Error('offline'),
    ];
    for (const projectIndex of variants) {
      const payload = await loadDomainPayload({
        token: TOKEN,
        cdnHost: BASE,
        fetchConfig: async (url) => {
          if (url === SOURCE_INDEX_URL) return SOURCE_WITH_POINTER;
          if (url === PROJECT_INDEX_URL) {
            if (projectIndex instanceof Error) throw projectIndex;
            return projectIndex;
          }
          return url.includes('/e1.json') ? E1 : E2;
        },
      });
      expect(payload?.experiences).toEqual([E1, E2]);
    }
  });

  it('does not fetch a project index when the pointer is missing or malformed', async () => {
    for (const projectToken of [
      undefined,
      'not-a-short-token',
      'short.but.dotted',
    ]) {
      const seen: string[] = [];
      const payload = await loadDomainPayload({
        token: TOKEN,
        cdnHost: BASE,
        fetchConfig: async (url) => {
          seen.push(url);
          if (url === SOURCE_INDEX_URL) return { ...INDEX, projectToken };
          return url.includes('/e1.json') ? E1 : E2;
        },
      });
      expect(seen.filter((url) => url.endsWith('/experiences/index.json'))).toEqual(
        [SOURCE_INDEX_URL],
      );
      expect(payload?.experiences).toEqual([E1, E2]);
    }
  });
});
