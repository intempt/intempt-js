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
vi.mock('../../src/modification/variant.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/modification/variant.ts')>();
  return { ...actual, startRelease: vi.fn(actual.startRelease) };
});

import { EnvConfig } from '../../src/shared/envConfig.ts';
import { getLoadedPayload, init } from '../../src/entries/choose.ts';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import type {
  DomainPayload,
  PayloadExperience,
} from '../../src/modification/payload.types.ts';
import { startRelease } from '../../src/modification/variant.ts';
import { resetExposureDedupe } from '../../src/modification/exposure.ts';
import {
  EXPOSURE_EVENT,
  listen,
  type ExperienceExposureDetail,
} from '../../src/modification/shared/events.ts';
import { resetElementHold } from '../../src/modification/variantElement.ts';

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

const E1: PayloadExperience = {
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
};
const PAYLOAD: DomainPayload = {
  v: 1,
  sourceId: 's',
  orgTimezone: 'UTC',
  generatedAt: 'g',
  experiences: [E1],
};
const INDEX = {
  v: 1,
  sourceId: 's',
  orgTimezone: 'UTC',
  generatedAt: 'g',
  experiences: [{ id: 'e1' }],
};

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

/** Holds the index reply until the returned function runs; the experience file answers at once. */
function gateConfig(): () => void {
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('index.json')) {
        await gate;
        return json(INDEX);
      }
      return json(E1);
    }),
  );
  return open;
}

function seedPendingAnswer(): void {
  getSharedStore().set('pendingAssignments', {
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
}

/** An answer already in the store, as a page that loaded earlier would leave it. */
function seedAnswer(): void {
  getSharedStore().set('answers', {
    e1: { variantKey: 'k1', at: 10 },
  });
}

function mountSlot(): HTMLElement {
  const slot = document.createElement('intempt-variant');
  slot.setAttribute('experience-id', 'e1');
  slot.innerHTML = '<div variant="control">C</div><div variant="k1">V</div>';
  document.body.append(slot);
  return slot;
}

const hiddenPair = (slot: Element): boolean[] =>
  Array.from(slot.children).map((child) => (child as HTMLElement).hidden);

describe('<intempt-variant> is held until the first reconcile (UC-099-R1)', () => {
  let exposures: ExperienceExposureDetail[] = [];
  let unlisten: (() => void) | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    reset();
    resetElementHold();
    resetExposureDedupe();
    getSharedStore().claimRole('tracker', '1.0.0');
    exposures = [];
    unlisten = listen<ExperienceExposureDetail>(EXPOSURE_EVENT, (d) =>
      exposures.push(d),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    unlisten?.();
    unlisten = null;
    resetExposureDedupe();
    resetElementHold();
    document.body.innerHTML = '';
  });

  it('<intempt-variant> is hidden while the config is still loading', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    );
    const slot = mountSlot();
    void init({ token: TOKEN });
    expect(hiddenPair(slot)).toEqual([true, true]);
  });

  it('<intempt-variant> with a stored answer does not expose before the first reconcile', () => {
    gateConfig();
    seedAnswer();
    void init({ token: TOKEN });
    const slot = mountSlot();
    expect(hiddenPair(slot)).toEqual([true, true]);
    expect(exposures).toHaveLength(0);
  });

  it('<intempt-variant> is control after the cap while the config is pending', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    );
    seedAnswer();
    void init({ token: TOKEN });
    const slot = mountSlot();
    vi.advanceTimersByTime(1000);
    expect(hiddenPair(slot)).toEqual([false, true]);
    expect(exposures).toEqual([]);
  });

  it('a missing config releases held elements to control without exposure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ v: 2 })),
    );
    seedAnswer();
    const done = init({ token: TOKEN });
    const slot = mountSlot();
    await done;
    expect(hiddenPair(slot)).toEqual([false, true]);
    expect(exposures).toEqual([]);
  });

  it('<intempt-variant> shows the answer and exposes once when the config resolves', async () => {
    const open = gateConfig();
    seedPendingAnswer();
    const slot = mountSlot();
    const done = init({ token: TOKEN });
    open();
    await done;
    expect(hiddenPair(slot)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
  });

  it('a slot released at the cap stays on control when the config arrives later', async () => {
    const open = gateConfig();
    seedPendingAnswer();
    const slot = mountSlot();
    const done = init({ token: TOKEN });
    vi.advanceTimersByTime(1000);
    open();
    await done;
    expect(hiddenPair(slot)).toEqual([false, true]);
    expect(exposures).toEqual([]);
  });

  it('a payload passed in directly renders the answer with one exposure', async () => {
    seedPendingAnswer();
    const slot = mountSlot();
    await init({ token: TOKEN, payload: PAYLOAD });
    expect(hiddenPair(slot)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
  });

  it('a throw after the define releases held elements to control', async () => {
    vi.mocked(startRelease).mockImplementationOnce(() => {
      throw new Error('startRelease failed');
    });
    seedPendingAnswer();
    const slot = mountSlot();
    await init({ token: TOKEN, payload: PAYLOAD });
    expect(hiddenPair(slot)).toEqual([false, true]);
    expect(exposures).toEqual([]);
  });

  it('a slot removed while held is not revealed by the config', async () => {
    const open = gateConfig();
    seedPendingAnswer();
    const slot = mountSlot();
    const done = init({ token: TOKEN });
    slot.remove();
    open();
    await done;
    expect(hiddenPair(slot)).toEqual([true, true]);
  });
});
