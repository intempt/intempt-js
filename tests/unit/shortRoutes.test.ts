import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRouteUrl } from '../../src/intemptJs/modules/autoTracker/autoTracker.url.ts';
import { AutoTrackerConsent } from '../../src/intemptJs/modules/autoTracker/autoTracker.consent.ts';
import type { IntemptConfig } from '../../src/intemptJs/types/intemptJs.types.ts';

const API = 'https://api.example.com/v1';
const BARE = '0123456789abcdefghjkmnpq';
const base = { organization: 'acme', project: 'proj-1', sourceId: 'src-1' };
const cfg = (over: Partial<IntemptConfig>) =>
  ({ ...base, ...over }) as IntemptConfig;

describe('buildRouteUrl (C-7.2b short /v1 routes)', () => {
  it('uses the short route for a bare source token', () => {
    expect(buildRouteUrl(API, cfg({ token: BARE }), '/consents/data')).toBe(
      `${API}/consents/data`,
    );
  });
  it('keeps the org/project path for a long token and for the legacy write key', () => {
    expect(
      buildRouteUrl(API, cfg({ token: 'pk.claims.secret' }), '/consents/data'),
    ).toBe(`${API}/acme/projects/proj-1/consents/data`);
    expect(buildRouteUrl(API, cfg({ writeKey: 'u.p' }), '/feeds/7/data')).toBe(
      `${API}/acme/projects/proj-1/feeds/7/data`,
    );
  });
});

describe('consent delivery route', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  it.each([
    [{ token: BARE }, `${API}/consents/data`],
    [{ writeKey: 'u.p' }, `${API}/acme/projects/proj-1/consents/data`],
  ])('posts %j to %s', async (credentials, url) => {
    const c = new AutoTrackerConsent(
      {
        ...base,
        shopify: false,
        magento: false,
        ...credentials,
      } as IntemptConfig,
      API,
    );
    await c.sendConsentRecord({
      type: 'consent',
      action: 'accept',
      validUntil: 1,
    } as never);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(url);
  });
});
