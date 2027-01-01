import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PiiScrubberOptions } from '../../src/shared/privacy/piiScrubber.ts';
import type { SearchParams } from '../../src/intemptJs/types/intemptJs.types.ts';
import type { TrackModel } from '../../src/intemptJs/models/track.model.ts';

vi.mock(
  '../../src/intemptJs/modules/autoTracker/autoTracker.module.ts',
  () => ({
    AutoTrackerModule: class {
      doNotTrack = false;
      init = vi.fn();
      getProfileId = () => 'profile-1';
      getSessionId = () => 'session-1';
      getPageId = () => 'page-1';
      touchSession = vi.fn();
      publishIds = vi.fn();
      forgetVisitor = vi.fn();
    },
  }),
);

const { IntemptJs } = await import('../../src/intemptJs/intemptJs.ts');

const answer = { products: [], count: 7, facets: {}, warnings: [] };

describe('search with PII masking on (INT-10829)', () => {
  const fetchSpy = vi.fn(async () => ({ ok: true, json: async () => answer }));
  const searched: TrackModel[] = [];
  const listener = (event: Event) =>
    searched.push((event as CustomEvent<{ event: TrackModel }>).detail.event);

  const sdk = (piiScrubbing: boolean | PiiScrubberOptions = true) =>
    new IntemptJs({
      token: 'abcdefghjkmnpqrstvwxyz01',
      shopify: false,
      magento: false,
      piiScrubbing,
    });

  const sent = async (params?: SearchParams, masking?: boolean) => {
    fetchSpy.mockClear();
    await sdk(masking).search(params);
    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    return JSON.parse(init.body as string);
  };

  beforeEach(() => {
    searched.length = 0;
    vi.stubGlobal('fetch', fetchSpy);
    window.addEventListener('intempt:event', listener);
  });

  afterEach(() => {
    window.removeEventListener('intempt:event', listener);
    vi.unstubAllGlobals();
  });

  it('sends the query without the address', async () => {
    expect(await sent({ query: 'shoes a@x.test' })).toEqual({
      query: 'shoes',
    });
    expect(await sent({ like: { text: 'boots a%40x.test' } })).toEqual({
      like: { text: 'boots' },
    });
  });

  it('sends the leftover word as it is', async () => {
    expect(await sent({ query: 'for a@x.test' })).toEqual({ query: 'for' });
  });

  it("answers the server's empty shape with the requested facets", async () => {
    fetchSpy.mockClear();

    const result = await sdk().search({
      query: ' a@x.test ',
      facets: ['color', 'color', 'size'],
    });

    expect(result).toEqual({
      products: [],
      count: 0,
      facets: {
        category: [],
        brand: [],
        priceRange: { min: null, max: null },
        properties: {
          color: { values: [], min: null, max: null },
          size: { values: [], min: null, max: null },
        },
      },
      warnings: [],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(searched).toHaveLength(1);
    expect(searched[0]!.name).toBe('Searched');
    expect(searched[0]!.payload[0]!.data).toEqual({
      query: 'a@x.test',
      results_count: 0,
    });
  });

  it('masks category, brand, attribute and where values, not property names', async () => {
    const params: SearchParams = {
      filters: {
        category: ['a@x.test', 'hats'],
        brand: ['a@x.test'],
        attributes: { mobile: 'yes', 'a@x.test': 'a@x.test' },
        where: {
          any: [
            { property: 'a@x.test', op: 'is', value: 'a@x.test' },
            { all: [{ property: 'n', op: 'in', value: ['a@x.test', 2] }] },
          ],
        },
      },
      facets: ['a@x.test'],
    };
    const original = structuredClone(params);

    expect(await sent(params)).toEqual({
      filters: {
        category: ['[REDACTED]', 'hats'],
        brand: ['[REDACTED]'],
        attributes: { mobile: 'yes', 'a@x.test': '[REDACTED]' },
        where: {
          any: [
            { property: 'a@x.test', op: 'is', value: '[REDACTED]' },
            { all: [{ property: 'n', op: 'in', value: ['[REDACTED]', 2] }] },
          ],
        },
      },
      facets: ['a@x.test'],
    });
    expect(params).toEqual(original);
  });

  it.each([
    ['***', '***'],
    ['', '[REDACTED]'],
    ['  ', '[REDACTED]'],
  ])(
    'keeps a filter when the redaction text is %o',
    async (redaction, value) => {
      fetchSpy.mockClear();
      await sdk({ redaction }).search({ filters: { brand: ['a@x.test'] } });
      const [, init] = fetchSpy.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];

      expect(JSON.parse(init.body as string)).toEqual({
        filters: { brand: [value] },
      });
    },
  );

  it.each<SearchParams | undefined>([
    undefined,
    { query: '' },
    { query: '  ' },
    { filters: { inStock: true } },
    { like: { productId: '42' } },
  ])('sends %o unchanged', async (params) => {
    expect(await sent(params)).toEqual(params ?? {});
  });

  it('leaves phone numbers and barcodes in a search readable', async () => {
    for (const query of ['4006381000093', '555-123-4567']) {
      expect(await sent({ query })).toEqual({ query });
    }
  });

  it('leaves the body as it is with masking off', async () => {
    const params = { query: 'a@x.test', filters: { brand: ['a@x.test'] } };

    expect(await sent(params, false)).toEqual(params);
  });
});
