import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));
vi.mock('../../src/guard/crawlerCheck.ts', () => ({
  isCrawlerPage: () => false,
}));
vi.mock('../../src/modification/stream.ts', () => ({
  startSession: () => ({ stop() {} }),
}));

import { TokenFlags } from '../../src/intemptJs/modules/flags/tokenFlags.ts';
import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';
import { applyFlags } from '../../src/modification/assignments.ts';
import { applyRefreshedPayload } from '../../src/modification/targetingRuntime.ts';
import {
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import {
  EXPOSURE_EVENT,
  listen,
} from '../../src/modification/shared/events.ts';
import { EnvConfig } from '../../src/shared/envConfig.ts';
import { init } from '../../src/entries/choose.ts';
import type {
  DomainPayload,
  PayloadExperience,
  PayloadVariant,
} from '../../src/modification/payload.types.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const served = (value: unknown, valueType: string) => ({
  value,
  valueType,
  variationId: 7,
  variant: 'on',
});

const variant = (over: Partial<PayloadVariant> = {}): PayloadVariant => ({
  id: '7',
  key: 'k1',
  split: 100,
  segmentId: -1,
  device: 'all',
  timeWindow: null,
  urlConditions: [],
  ...over,
});

const flag = (over: Partial<PayloadExperience> = {}): PayloadExperience => ({
  id: '1027',
  type: 'flag',
  priority: null,
  exclusionGroup: null,
  segmentId: -1,
  device: 'all',
  dateRange: null,
  timeWindow: null,
  urlConditions: ['/cart'],
  display: 'always',
  variants: [variant()],
  control: { split: 0 },
  key: 'seed_flag',
  valueType: 'boolean',
  ...over,
});

const payload = (experiences: PayloadExperience[]): DomainPayload => ({
  v: 1,
  sourceId: 's',
  orgTimezone: 'UTC',
  generatedAt: '2026-03-10T00:00:00Z',
  experiences,
});

async function initLauncher(experiences: PayloadExperience[]) {
  EnvConfig.initFromValues({
    VITE_CDN_LINK: 'https://cdn.example.com/v1/x.js',
  });
  getSharedStore().claimRole('tracker', '1.0.0');
  await init({ token: SHORT, payload: payload(experiences) });
}

describe('flag targeting from the CDN payload (plan item 194 split targeting)', () => {
  let seen: unknown[];
  let off: () => void;

  beforeEach(() => {
    window.localStorage.clear();
    delete (window as unknown as Record<string, unknown>).__intemptRoles;
    resetSharedStore();
    window.history.replaceState({}, '', '/');
    document.body.innerHTML = '';
    EnvConfig.initFromValues({
      VITE_CDN_LINK: 'https://cdn.example.com/v1/x.js',
    });
    seen = [];
    off = listen(EXPOSURE_EVENT, (d) => seen.push(d));
  });

  afterEach(() => {
    off();
    resetSharedStore();
    window.localStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('launcher path publishes flagTargets/flagDefs and evaluates URL targeting', async () => {
    await initLauncher([flag()]);
    const store = getSharedStore();
    expect(store.get('flagDefs')).toEqual({ seed_flag: 'boolean' });
    expect(Object.keys(store.get('flagTargets') ?? {})).toEqual(['seed_flag']);
    applyFlags(store, { seed_flag: served(true, 'boolean') });

    window.history.replaceState({}, '', '/cart');
    const d = await new TokenFlags(() => true).detail(
      'seed_flag',
      undefined,
      false,
    );
    expect(d).toMatchObject({ value: true, reason: 'targeted' });
    expect(seen).toHaveLength(1);

    window.history.replaceState({}, '', '/home');
    const notTargeted = await new TokenFlags(() => true).detail(
      'seed_flag',
      undefined,
      false,
    );
    expect(notTargeted).toMatchObject({
      value: false,
      reason: 'not_targeted',
    });
    expect(seen).toHaveLength(1);
  });

  it("serves a segment-targeted flag: segment membership is the server's call (F72)", async () => {
    await initLauncher([
      flag({ segmentId: 7, variants: [variant({ segmentId: 7 })] }),
    ]);
    applyFlags(getSharedStore(), { seed_flag: served(true, 'boolean') });
    window.history.replaceState({}, '', '/cart');
    const d = await new TokenFlags(() => true).detail(
      'seed_flag',
      undefined,
      false,
    );
    expect(d).toMatchObject({ value: true, reason: 'targeted' });
  });

  it('evaluates variant-level targeting for the served variationId', async () => {
    await initLauncher([
      flag({
        urlConditions: [],
        variants: [variant({ urlConditions: ['/other'] })],
      }),
    ]);
    const store = getSharedStore();
    applyFlags(store, { seed_flag: served(true, 'boolean') });

    window.history.replaceState({}, '', '/cart');
    const d = await new TokenFlags(() => true).detail(
      'seed_flag',
      undefined,
      false,
    );
    expect(d).toMatchObject({ value: false, reason: 'not_targeted' });
    expect(seen).toEqual([]);
  });

  it('has no targeting filter on the tracker-only path (no payload)', async () => {
    const store = getSharedStore();
    store.set('flagDefs', { seed_flag: 'boolean' });
    applyFlags(store, { seed_flag: served(true, 'boolean') });
    window.history.replaceState({}, '', '/home');
    const flags = new TokenFlags(() => true);
    expect(await flags.detail('seed_flag', undefined, false)).toMatchObject({
      value: true,
      reason: 'targeted',
    });
    expect({ ...(await flags.all()) }).toEqual({ seed_flag: true });
  });

  it('all omits flags whose payload targeting fails', async () => {
    await initLauncher([flag()]);
    const store = getSharedStore();
    applyFlags(store, { seed_flag: served(true, 'boolean') });
    window.history.replaceState({}, '', '/home');
    expect({ ...(await new TokenFlags(() => true).all()) }).toEqual({});
    window.history.replaceState({}, '', '/cart');
    expect({ ...(await new TokenFlags(() => true).all()) }).toEqual({
      seed_flag: true,
    });
  });

  it('does not serve a flag whose experience is missing from the loaded payload', async () => {
    await initLauncher([expWithoutKey()]);
    const store = getSharedStore();
    store.set('flagDefs', { seed_flag: 'boolean' });
    applyFlags(store, { seed_flag: served(true, 'boolean') });
    window.history.replaceState({}, '', '/home');
    expect(
      await new TokenFlags(() => true).detail('seed_flag', undefined, false),
    ).toMatchObject({ value: false, reason: 'off' });
    expect({ ...(await new TokenFlags(() => true).all()) }).toEqual({});
    expect(seen).toEqual([]);
  });

  it('fires onFlagsChange on live updates and variation reads the new value', async () => {
    await initLauncher([flag()]);
    const store = getSharedStore();
    window.history.replaceState({}, '', '/cart');
    const sdk = new IntemptJs({ token: SHORT, shopify: false, magento: false });
    const updates: Record<string, unknown>[] = [];
    const off = sdk.onFlagsChange((values) => updates.push(values));

    applyFlags(store, { seed_flag: served(true, 'boolean') });
    expect(updates.at(-1)).toEqual({ seed_flag: true });
    expect(await sdk.boolVariation('seed_flag', false)).toBe(true);

    applyFlags(store, { seed_flag: served(false, 'boolean') });
    expect(updates.at(-1)).toEqual({ seed_flag: false });
    expect(await sdk.boolVariation('seed_flag', true)).toBe(false);

    off();
    applyFlags(store, { seed_flag: served(true, 'boolean') });
    expect(updates).toHaveLength(2);
  });

  it('a refreshed payload re-evaluates flag targeting live', async () => {
    await initLauncher([flag({ urlConditions: ['/cart'] })]);
    const store = getSharedStore();
    applyFlags(store, { seed_flag: served(true, 'boolean') });
    window.history.replaceState({}, '', '/cart');
    const flags = new TokenFlags(() => true);
    expect(await flags.detail('seed_flag', undefined, false)).toMatchObject({
      value: true,
      reason: 'targeted',
    });

    applyRefreshedPayload(store, payload([flag({ urlConditions: ['/home'] })]));
    expect(await flags.detail('seed_flag', undefined, false)).toMatchObject({
      value: false,
      reason: 'not_targeted',
    });
  });

  it('evaluates a flag time window in the handshake project timezone', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-10T13:10:00Z')); // 09:10 New York, 13:10 UTC
    try {
      await initLauncher([
        flag({
          urlConditions: [],
          timeWindow: {
            days: '["TUESDAY"]',
            from: 9 * 3600,
            to: 10 * 3600,
          },
        }),
      ]);
      const store = getSharedStore();
      store.set('timezone', 'America/New_York');
      applyFlags(store, { seed_flag: served(true, 'boolean') });
      expect(
        await new TokenFlags(() => true).detail('seed_flag', undefined, false),
      ).toMatchObject({ value: true, reason: 'targeted' });

      store.remove('timezone'); // falls back to orgTimezone UTC: 13:10 is outside 09-10
      expect(
        await new TokenFlags(() => true).detail('seed_flag', undefined, false),
      ).toMatchObject({ value: false, reason: 'not_targeted' });
    } finally {
      vi.useRealTimers();
    }
  });
});

function expWithoutKey(): PayloadExperience {
  return {
    ...flag(),
    id: '1028',
    type: 'personalization',
    key: undefined,
    valueType: undefined,
  };
}
