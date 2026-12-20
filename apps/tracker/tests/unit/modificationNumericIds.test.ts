import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyHandshake,
  type Assignment,
} from '../../src/modification/assignments.ts';
import {
  clearVariantRegistry,
  startRelease,
  variant,
} from '../../src/modification/variant.ts';
import { resetExposureDedupe } from '../../src/modification/exposure.ts';
import {
  EXPOSURE_EVENT,
  listen,
  type ExperienceExposureDetail,
} from '../../src/modification/shared/events.ts';
import {
  createStore,
  type RawAssignment,
  type Store,
} from '../../src/modification/shared/store.ts';
import type {
  DomainPayload,
  PayloadExperience,
  PayloadVariant,
} from '../../src/modification/payload.types.ts';
import {
  promotePending,
  reconcile,
  resetTargetingRuntime,
  setRuntimePayload,
} from '../../src/modification/targetingRuntime.ts';
import {
  attachStream,
  type StreamLike,
} from '../../src/modification/stream.ts';
import { startExposureSender } from '../../src/modification/bridge.ts';
import { dispatchExposure } from '../../src/modification/shared/events.ts';

function newStore(): Store {
  delete (window as unknown as Record<string, unknown>).__intemptRoles;
  const store = createStore({ onWarn: () => {} });
  store.claimRole('tracker', '1.0.0');
  return store;
}

const variantOf = (
  id: string,
  key: string,
  over: Partial<PayloadVariant> = {},
): PayloadVariant => ({
  id,
  key,
  split: 100,
  segmentId: -1,
  device: 'all',
  timeWindow: null,
  urlConditions: [],
  ...over,
});

const exp = (
  id: string,
  over: Partial<PayloadExperience> = {},
): PayloadExperience => ({
  id,
  type: 'personalization',
  priority: null,
  exclusionGroup: null,
  segmentId: -1,
  device: 'all',
  dateRange: null,
  timeWindow: null,
  urlConditions: [],
  display: 'always',
  variants: [variantOf(`v-${id}`, 'k1')],
  control: { split: 50 },
  ...over,
});

const payload = (experiences: PayloadExperience[]): DomainPayload => ({
  v: 1,
  sourceId: 's',
  orgTimezone: 'UTC',
  generatedAt: '2026-03-10T00:00:00Z',
  experiences,
});

const numeric = (
  experienceId: number,
  variantId: number | null,
  variantKey: string | null,
): Assignment => ({
  experienceId: experienceId as unknown as string,
  variantId: variantId as unknown as string | null,
  variantKey,
  control: variantKey === null,
  stored: false,
});

function fakeStream(): StreamLike & {
  emit: (type: string, data: unknown) => void;
} {
  const handlers = new Map<string, (e: MessageEvent) => void>();
  return {
    readyState: 1,
    close() {},
    onerror: null,
    addEventListener(type: string, cb: (e: MessageEvent) => void) {
      handlers.set(type, cb);
    },
    emit(type: string, data: unknown) {
      handlers.get(type)?.({ data: JSON.stringify(data) } as MessageEvent);
    },
  };
}

let stopRelease: (() => void) | null = null;
let stopListen: (() => void) | null = null;
let exposures: ExperienceExposureDetail[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-03-10T12:00:00Z'));
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  delete (window as unknown as Record<string, unknown>)
    .__intemptExposurePending;
  clearVariantRegistry();
  resetExposureDedupe();
  resetTargetingRuntime();
  exposures = [];
  stopListen = listen<ExperienceExposureDetail>(EXPOSURE_EVENT, (d) =>
    exposures.push(d),
  );
});

afterEach(() => {
  stopRelease?.();
  stopRelease = null;
  stopListen?.();
  stopListen = null;
  resetExposureDedupe();
  clearVariantRegistry();
  resetTargetingRuntime();
  delete (window as unknown as Record<string, unknown>)
    .__intemptExposurePending;
  window.history.replaceState({}, '', '/');
  vi.useRealTimers();
  localStorage.clear();
});

describe('numeric handshake/SSE IDs against string payload IDs (real server shape)', () => {
  it('reconciles numeric handshake IDs into string answers/arms/answerOrder keys', () => {
    const store = newStore();
    setRuntimePayload(
      store,
      payload([
        exp('1028', {
          variants: [variantOf('1022', 'seedpers01')],
        }),
      ]),
    );
    applyHandshake(
      store,
      {
        token: 't',
        expiresAt: 'x',
        segments: [],
        timezone: 'UTC',
        assignments: [numeric(1028, 1022, 'seedpers01')],
      },
      100,
    );
    expect(store.get('answers')).toEqual({
      '1028': { variantKey: 'seedpers01', at: 100 },
    });
    expect(store.get('arms')).toEqual({ '1028': '1022' });
    expect(store.get('answerOrder')).toEqual(['1028']);
  });

  it('keeps numeric IDs safe without a payload and releases in priority order', () => {
    const store = newStore();
    const order: string[] = [];
    setRuntimePayload(
      store,
      payload([
        exp('1028', {
          priority: 2,
          variants: [variantOf('1022', 'seedpers01')],
        }),
        exp('1029', {
          priority: 0,
          variants: [variantOf('1023', 'seedexpv01')],
        }),
      ]),
    );
    variant('1028', 'seedpers01', () => {
      order.push('1028');
    });
    variant('1029', 'seedexpv01', () => {
      order.push('1029');
    });
    stopRelease = startRelease(store);
    applyHandshake(
      store,
      {
        token: 't',
        expiresAt: 'x',
        segments: [],
        timezone: 'UTC',
        assignments: [
          numeric(1028, 1022, 'seedpers01'),
          numeric(1029, 1023, 'seedexpv01'),
        ],
      },
      100,
    );
    expect(order).toEqual(['1029', '1028']);
    expect(exposures.map((e) => e.experienceId)).toEqual(['1029', '1028']);

    const noPayload = newStore();
    applyHandshake(
      noPayload,
      {
        token: 't',
        expiresAt: 'x',
        segments: [],
        timezone: 'UTC',
        assignments: [
          numeric(1028, 1022, 'seedpers01'),
          numeric(1029, 1023, 'seedexpv01'),
        ],
      },
      100,
    );
    expect(Object.keys(noPayload.get('answers') ?? {})).toEqual([
      '1028',
      '1029',
    ]);
    expect(noPayload.get('answerOrder')).toEqual(['1028', '1029']);
  });

  it('stages numeric SSE arms with string keys and applies them after promote', () => {
    const store = newStore();
    setRuntimePayload(
      store,
      payload([
        exp('1028', {
          variants: [variantOf('1022', 'seedpers01')],
        }),
      ]),
    );
    const s = fakeStream();
    attachStream(s, store, () => 7);
    s.emit('segments', {
      segments: [3],
      arms: [numeric(1028, 1022, 'seedpers01')],
      ts: 7,
    });
    expect(Object.keys(store.get('pendingAssignments') ?? {})).toEqual([
      '1028',
    ]);
    expect(store.get('pendingAssignments')?.['1028']?.variantId).toBe('1022');
    expect(store.get('answers')).toBeNull();
    promotePending(store);
    reconcile(store);
    expect(store.get('answers')?.['1028']?.variantKey).toBe('seedpers01');
    expect(store.get('arms')?.['1028']).toBe('1022');
  });

  it('stages a numeric adopted arm from the expose response', async () => {
    vi.useRealTimers();
    const store = createStore({ onWarn: () => {} });
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('session', {
      token: 'sess',
      expiresAt: 'x',
      clientToken: 'abcdefghjkmnpqrstvwxyz01',
    });
    store.set('assignments', {
      '1028': {
        experienceId: '1028',
        variantId: '1022',
        variantKey: 'seedpers01',
        control: false,
        stored: false,
        priority: null,
        at: 1,
      } satisfies RawAssignment,
    });
    setRuntimePayload(
      store,
      payload([
        exp('1028', {
          variants: [
            variantOf('1022', 'seedpers01'),
            variantOf('1025', 'seedpers02'),
          ],
        }),
      ]),
    );
    reconcile(store);
    const f = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                index: 0,
                status: 'deduped',
                arm: { variantId: 1025, variantKey: 'seedpers02' },
              },
            ],
          }),
          { status: 200 },
        ),
    );
    const stop = startExposureSender({
      store,
      api: 'https://api.test/v1',
      isOptedIn: () => true,
      fetchImpl: f as unknown as typeof fetch,
      now: () => 42,
    });
    try {
      dispatchExposure({
        experienceId: 1028 as unknown as string,
        variantKey: 'seedpers01',
        variantId: '1022',
        source: 'block',
      });
      await vi.waitFor(() => {
        expect(store.get('pendingAssignments')?.['1028']?.variantId).toBe(
          '1025',
        );
      });
      expect(store.get('answers')?.['1028']?.variantKey).toBe('seedpers01');
      promotePending(store);
      reconcile(store);
      expect(store.get('answers')?.['1028']?.variantKey).toBe('seedpers02');
      expect(store.get('arms')?.['1028']).toBe('1025');
    } finally {
      stop();
    }
  });
});
