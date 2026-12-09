import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoTrackerConsent } from '../../src/intemptJs/modules/autoTracker/autoTracker.consent.ts';
import type { IntemptConfig } from '../../src/intemptJs/types/intemptJs.types.ts';

const API = 'https://api.example.com/v1';
const BARE = '0123456789abcdefghjkmnpq';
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
  it('posts to the short /v1 route with the Source token', async () => {
    const c = new AutoTrackerConsent(
      { shopify: false, magento: false, token: BARE } as IntemptConfig,
      API,
    );
    await c.sendConsentRecord({
      type: 'consent',
      action: 'accept',
      validUntil: 1,
    } as never);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${API}/consents/data`);
  });
});
