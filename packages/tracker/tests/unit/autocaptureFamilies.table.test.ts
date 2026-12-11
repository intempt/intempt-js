import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Each case reloads the module so the assertion runs against a freshly
 * initialized ALL_VALUES/NONE_VALUES table. Stryker marks module-initializer
 * mutants "static"; without a fresh load here it runs only the tests that
 * first imported the module and miss the value-specific assertions.
 */
beforeEach(() => {
  vi.resetModules();
});

async function parse(query: string) {
  const { parseAutocaptureParam } =
    await import('../../src/shared/autocaptureFamilies.ts');
  return parseAutocaptureParam(new URLSearchParams(query));
}

describe('autocapture parameter table (fresh module per case)', () => {
  it.each(['', 'true', '1', 'yes', 'all'])(
    'reads autocapture=%s as every family on',
    async (value) => {
      expect(await parse(`autocapture=${value}`)).toEqual({
        setting: true,
        unknown: [],
      });
    },
  );

  it.each(['false', '0', 'no', 'none', 'off'])(
    'reads autocapture=%s as every family off',
    async (value) => {
      expect(await parse(`autocapture=${value}`)).toEqual({
        setting: false,
        unknown: [],
      });
    },
  );

  it('trims surrounding whitespace before matching the table', async () => {
    expect(await parse('autocapture=%20true%20')).toEqual({
      setting: true,
      unknown: [],
    });
  });

  it('deduplicates unknown family names', async () => {
    expect(await parse('autocapture=clicks,clicks,CLICKS')).toEqual({
      setting: [],
      unknown: ['clicks'],
    });
  });
});
