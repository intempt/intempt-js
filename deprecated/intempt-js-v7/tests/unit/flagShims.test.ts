import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';

/**
 * INT-9178. Flag reads were removed from this SDK, but customer pages still call them. Each
 * method must keep existing and answer its default, with no request.
 */

const CONFIG = {
  organization: 'acme',
  sourceId: 'src-1',
  project: 'proj-1',
  writeKey: 'user.pass',
  shopify: false,
  magento: false,
};

const CTX = { userId: 'u-1' };
const OPTS = { disableExposure: true };

describe('flag methods kept as shims (INT-9178)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  let sdk: IntemptJs;

  beforeEach(() => {
    fetchSpy = vi.fn(async (_url: unknown, _init?: unknown) => ({
      ok: true,
      status: 200,
      json: async () => ({}),
      text: async () => '',
    }));
    vi.stubGlobal('fetch', fetchSpy);
    sdk = new IntemptJs({ ...CONFIG });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('variation returns the default for both call shapes', async () => {
    await expect(sdk.variation('checkout', 'dflt')).resolves.toBe('dflt');
    await expect(sdk.variation('checkout', CTX, 7, OPTS)).resolves.toBe(7);
    await expect(sdk.variation('checkout', undefined, null)).resolves.toBeNull();
  });

  it('variationDetail returns the default with an unserved reason, for both call shapes', async () => {
    await expect(sdk.variationDetail('checkout', false)).resolves.toEqual({
      value: false,
      reason: 'error',
      errorCode: 'FLAG_NOT_FOUND',
    });
    await expect(
      sdk.variationDetail('checkout', CTX, 'dflt', OPTS),
    ).resolves.toMatchObject({ value: 'dflt', reason: 'error' });
  });

  it('the typed reads return their defaults', async () => {
    await expect(sdk.boolVariation('on', true)).resolves.toBe(true);
    await expect(sdk.boolVariation('on', CTX, false, OPTS)).resolves.toBe(false);
    await expect(sdk.stringVariation('color', 'red')).resolves.toBe('red');
    await expect(sdk.stringVariation('color', CTX, 'blue')).resolves.toBe('blue');
    await expect(sdk.numberVariation('count', 3)).resolves.toBe(3);
    await expect(sdk.numberVariation('count', CTX, 4, OPTS)).resolves.toBe(4);
    await expect(sdk.jsonVariation('cfg', { a: 1 })).resolves.toEqual({ a: 1 });
    await expect(sdk.jsonVariation('cfg', CTX, [2])).resolves.toEqual([2]);
  });

  it('allFlags returns an empty record', async () => {
    await expect(sdk.allFlags()).resolves.toEqual({});
    await expect(sdk.allFlags(CTX)).resolves.toEqual({});
  });

  it('waitForInitialization resolves at once, with or without a timeout', async () => {
    await expect(sdk.waitForInitialization()).resolves.toBeUndefined();
    await expect(sdk.waitForInitialization(50)).resolves.toBeUndefined();
  });

  it('onFlagError accepts a listener and never calls it, and accepts null', async () => {
    const onError = vi.fn();
    expect(() => sdk.onFlagError(onError)).not.toThrow();
    await sdk.variation('checkout', 'dflt');
    expect(onError).not.toHaveBeenCalled();
    expect(() => sdk.onFlagError(null)).not.toThrow();
  });

  it('no flag method sends a request', async () => {
    await sdk.variation('a', 1);
    await sdk.variationDetail('a', 1);
    await sdk.boolVariation('a', false);
    await sdk.allFlags(CTX);
    await sdk.waitForInitialization();

    const flagCalls = fetchSpy.mock.calls.filter(([url]) =>
      /choose-web|\/flags\//.test(String(url)),
    );
    expect(flagCalls).toEqual([]);
  });
});
