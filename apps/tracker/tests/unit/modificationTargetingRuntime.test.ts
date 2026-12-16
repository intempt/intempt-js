import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyHandshake,
  replaceStagedAssignments,
  type Assignment,
} from '../../src/modification/assignments.ts';
import {
  clearVariantRegistry,
  loadVariant,
  registerVariant,
  startRelease,
  variant,
} from '../../src/modification/variant.ts';
import {
  defineVariantElement,
  VARIANT_ELEMENT,
} from '../../src/modification/variantElement.ts';
import {
  exposeRendered,
  resetExposureDedupe,
} from '../../src/modification/exposure.ts';
import {
  EXPOSURE_EVENT,
  listen,
  type ExperienceExposureDetail,
} from '../../src/modification/shared/events.ts';
import {
  createStore,
  getSharedStore,
  resetSharedStore,
  type RawAssignment,
  type Store,
} from '../../src/modification/shared/store.ts';
import type {
  DomainPayload,
  PayloadExperience,
  PayloadVariant,
} from '../../src/modification/payload.types.ts';
import {
  gatePendingFor,
  onHandshakeApplied,
  promotePending,
  reconcile,
  resetTargetingRuntime,
  seedFromStoredAnswers,
  setRuntimePayload,
  waitForTargetingGates,
} from '../../src/modification/targetingRuntime.ts';

function newStore(): Store {
  delete (window as unknown as Record<string, unknown>).__intemptRoles;
  const store = createStore({ onWarn: () => {} });
  store.claimRole('tracker', '1.0.0');
  return store;
}

/** `<intempt-variant>` reads the shared store; use it for those element tests. */
function useSharedStore(): Store {
  delete (window as unknown as Record<string, unknown>).__intemptRoles;
  resetSharedStore();
  const store = getSharedStore();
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

const a = (
  id: string,
  key: string | null = 'k1',
  vid: string | null = null,
): Assignment => ({
  experienceId: id,
  variantKey: key,
  variantId: vid ?? (key === null ? null : `v-${id}`),
  control: key === null,
  stored: false,
});

const raw = (
  id: string,
  key: string | null = 'k1',
  priority: number | null = null,
): RawAssignment => ({
  experienceId: id,
  variantId: key === null ? null : `v-${id}`,
  variantKey: key,
  control: key === null,
  stored: false,
  priority,
  at: 10,
});

const handshake = (
  store: Store,
  assignments: Assignment[],
  over: { timezone?: string; frequency?: { displayableId: string; once?: boolean; perVisit?: boolean }[] } = {},
) =>
  applyHandshake(
    store,
    {
      token: 't',
      expiresAt: 'x',
      segments: [],
      assignments,
      timezone: over.timezone ?? 'UTC',
      frequency: over.frequency,
    },
    100,
  );

let stopRelease: (() => void) | null = null;
let stopListen: (() => void) | null = null;
let exposures: ExperienceExposureDetail[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-03-10T12:00:00Z'));
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  delete window.__intemptPreview;
  delete (window as unknown as Record<string, unknown>).__intemptRoles;
  resetSharedStore();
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
  resetSharedStore();
  document.body.innerHTML = '';
  delete window.__intemptPreview;
  window.history.replaceState({}, '', '/');
  vi.useRealTimers();
  localStorage.clear();
});

describe('SDK targeting runtime (plan split targeting)', () => {
  it('evaluates URL targeting on load and common SPA navigation', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/home');
    setRuntimePayload(store, payload([exp('e1', { urlConditions: ['/cart$'] })]));
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});

    window.history.replaceState({}, '', '/cart');
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
  });

  it('evaluates device targeting and honours the preview device override', () => {
    const store = newStore();
    setRuntimePayload(store, payload([exp('e1', { device: 'mobile' })]));
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();

    window.__intemptPreview = { device: 'mobile' };
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
  });

  it('releases blocks in priority order even with integer-like experience ids', () => {
    const store = newStore();
    const order: string[] = [];
    setRuntimePayload(
      store,
      payload([
        exp('1028', { priority: 2 }),
        exp('1029', { priority: 0 }),
        exp('1030', { priority: null }),
      ]),
    );
    variant('1028', 'k1', () => {
      order.push('1028');
    });
    variant('1029', 'k1', () => {
      order.push('1029');
    });
    variant('1030', 'k1', () => {
      order.push('1030');
    });
    stopRelease = startRelease(store);
    handshake(store, [a('1028'), a('1029'), a('1030')]);
    expect(order).toEqual(['1029', '1028', '1030']);
  });

  it('re-evaluates on locationchange, cleans up ineligible blocks and sends no exposure', () => {
    const store = newStore();
    const cleanup = vi.fn();
    const block = vi.fn(() => cleanup);
    window.history.replaceState({}, '', '/cart');
    setRuntimePayload(store, payload([exp('e1', { urlConditions: ['/cart$'] })]));
    variant('e1', 'k1', block);
    stopRelease = startRelease(store);
    handshake(store, [a('e1')]);
    expect(block).toHaveBeenCalledTimes(1);
    expect(exposures).toHaveLength(1);

    window.history.replaceState({}, '', '/home');
    window.dispatchEvent(new Event('locationchange'));
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(exposures).toHaveLength(2);

    window.history.replaceState({}, '', '/cart');
    window.dispatchEvent(new Event('locationchange'));
    expect(block).toHaveBeenCalledTimes(2);
  });

  it('withholds time-window answers until the handshake project timezone arrives', () => {
    const store = newStore();
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          timeWindow: { days: '["TUESDAY"]', from: 9 * 3600, to: 10 * 3600 },
        }),
      ]),
    );
    vi.setSystemTime(new Date('2026-03-10T13:10:00Z')); // 09:10 New York, 13:10 UTC
    reconcile(store);
    expect(store.get('answers')).toEqual({});

    onHandshakeApplied(store, 'America/New_York');
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
  });

  it('falls back to the payload orgTimezone after the 3 s timezone wait', () => {
    const store = newStore();
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    vi.setSystemTime(new Date('2026-03-10T13:10:00Z'));
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          timeWindow: { days: '["TUESDAY"]', from: 13 * 3600, to: 14 * 3600 },
        }),
      ]),
    );
    reconcile(store);
    expect(store.get('answers')).toEqual({});
    vi.advanceTimersByTime(3000);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
  });

  it('withholds a once-gated answer until frequency state settles, then marks after render', () => {
    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    const cleanup = vi.fn();
    const block = vi.fn(() => cleanup);
    setRuntimePayload(store, payload([exp('e1', { display: 'once' })]));
    variant('e1', 'k1', block);
    stopRelease = startRelease(store);
    reconcile(store);
    expect(store.get('answers')).toEqual({});

    vi.advanceTimersByTime(3000);
    expect(block).toHaveBeenCalledTimes(1);
    expect(exposures).toHaveLength(1);
    expect(store.get('display')?.['ed:e1']).toEqual({ once: true });

    window.dispatchEvent(new Event('locationchange'));
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(store.get('answers')).toEqual({});
    expect(exposures).toHaveLength(1);
  });

  it('suppresses a once experience already shown in the handshake frequency state', () => {
    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    setRuntimePayload(store, payload([exp('e1', { display: 'once' })]));
    handshake(store, [a('e1')], {
      frequency: [{ displayableId: 'ed:e1', once: true }],
    });
    expect(store.get('answers')).toEqual({});
    expect(store.get('display')?.['ed:e1']).toEqual({ once: true });
  });

  it('loadVariant awaits the frequency gate and renders once readiness settles', async () => {
    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(store, payload([exp('e1', { display: 'once' })]));
    reconcile(store);
    registerVariant('e1', 'k1', async () => ({ ok: true }));
    const pending = loadVariant('e1', { store, timeoutMs: 3000 });
    handshake(store, [a('e1')]);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(exposures).toHaveLength(1);
  });

  it('<intempt-variant> stays hidden while the gate waits, then releases', () => {
    const store = useSharedStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(store, payload([exp('e1', { display: 'once' })]));
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    expect(children.map((c) => c.hidden)).toEqual([true, true]);
    reconcile(store);
    expect(children.map((c) => c.hidden)).toEqual([true, true]);
    expect(exposures).toEqual([]);

    handshake(store, [a('e1')]);
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
  });

  it('<intempt-variant> releases when the gate falls back after 3 s', () => {
    const store = useSharedStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(store, payload([exp('e1', { display: 'once' })]));
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    reconcile(store);
    const children = Array.from(el.children) as HTMLElement[];
    expect(children.map((c) => c.hidden)).toEqual([true, true]);
    vi.advanceTimersByTime(3000);
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
  });

  it('stages SSE pending state until promoted and reapplied', () => {
    const store = newStore();
    setRuntimePayload(store, payload([exp('e1')]));
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');

    store.set('pendingAssignments', {
      e1: { ...raw('e1', 'k9'), variantId: 'v-e1' },
    });
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    promotePending(store);
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBe('k9');
  });

  it('seeds stored answers and promotes pending state on page load', () => {
    const store = newStore();
    store.set('answers', { e1: { variantKey: 'k1', at: 5 } });
    store.set('arms', { e1: 'v-e1' });
    seedFromStoredAnswers(store);
    expect(store.get('assignments')?.e1?.variantKey).toBe('k1');
    store.set('pendingAssignments', { e2: raw('e2') });
    store.set('pendingSegments', { ids: [4], at: 9 });
    store.set('pendingTimezone', 'Asia/Tbilisi');
    expect(promotePending(store)).toBe(true);
    expect(store.get('assignments')?.e2?.variantKey).toBe('k1');
    expect(store.get('segments')).toEqual({ ids: [4], at: 9 });
    expect(store.get('timezone')).toBe('Asia/Tbilisi');
  });

  it('renders control when the served variant fails its own targeting', () => {
    const store = newStore();
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: [variantOf('v-e1', 'k1', { device: 'mobile' })],
        }),
      ]),
    );
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
  });

  it('treats a missing variant display as always (old payload compatibility)', () => {
    const store = newStore();
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          display: 'always',
          variants: [variantOf('v-e1', 'k1')],
        }),
      ]),
    );
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
  });

  it('forces the preview variant even without a payload entry', () => {
    const store = newStore();
    setRuntimePayload(store, payload([]));
    store.set('assignments', { e1: raw('e1') });
    window.__intemptPreview = { experienceId: 'e1', variantKey: 'forced' };
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBe('forced');
  });

  it('promotePending wakes gate waiters and marks frequency ready', async () => {
    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(store, payload([exp('e1', { display: 'once' })]));
    reconcile(store);
    let settled = false;
    const pending = waitForTargetingGates(store, 'e1', 3000).then(() => {
      settled = true;
    });
    store.set('pendingFrequency', []);
    promotePending(store);
    reconcile(store);
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(true);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    await pending;
  });

  it('resetTargetingRuntime releases gate waiters', async () => {
    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(store, payload([exp('e1', { display: 'once' })]));
    reconcile(store);
    let settled = false;
    const pending = waitForTargetingGates(store, 'e1', 3000).then(() => {
      settled = true;
    });
    resetTargetingRuntime(store);
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(true);
    await pending;
  });

  it('does not report a gate pending when the served variant already fails targeting', async () => {
    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          display: 'once',
          variants: [variantOf('v-e1', 'k1', { device: 'mobile' })],
        }),
      ]),
    );
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(gatePendingFor(store, 'e1')).toBe(false);
    expect(await loadVariant('e1', { store, timeoutMs: 3000 })).toBeNull();
  });

  it('does not report a gate pending when the experience itself fails targeting', async () => {
    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(
      store,
      payload([exp('e1', { display: 'once', device: 'mobile' })]),
    );
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(gatePendingFor(store, 'e1')).toBe(false);
    let settled = false;
    const pending = loadVariant('e1', { store, timeoutMs: 3000 }).then((v) => {
      settled = true;
      return v;
    });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(settled).toBe(true);
    expect(await pending).toBeNull();
  });

  it.each([
    ['device', { device: 'mobile' as const }],
    ['URL', { urlConditions: ['/cart$'] }],
    ['segment', { segmentId: 7 }],
    ['date range', { dateRange: { start: 1, end: 2 } }],
  ])(
    'shows control when a frequency-gated once experience fails %s targeting',
    (_name, over) => {
      const store = useSharedStore();
      store.set('ids', { profileId: 'p', sessionId: 's' });
      store.set('orgTimezone', 'UTC');
      setRuntimePayload(
        store,
        payload([exp('e1', { display: 'once', ...over })]),
      );
      defineVariantElement();
      const el = document.createElement(VARIANT_ELEMENT);
      el.setAttribute('experience-id', 'e1');
      el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
      document.body.appendChild(el);
      const children = Array.from(el.children) as HTMLElement[];
      expect(children.map((c) => c.hidden)).toEqual([true, true]);

      handshake(store, [a('e1')]);
      expect(children.map((c) => c.hidden)).toEqual([false, true]);
    },
  );

  it('releases the control block when a frequency-gated once experience fails targeting', () => {
    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    setRuntimePayload(
      store,
      payload([
        exp('e1', { display: 'once', urlConditions: ['/cart$'] }),
      ]),
    );
    const control = vi.fn();
    variant('e1', 'control', control);
    stopRelease = startRelease(store);
    handshake(store, [a('e1')]);
    expect(control).toHaveBeenCalledTimes(1);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
  });

  it('<intempt-variant> stays hidden before any effective answer exists', () => {
    const store = useSharedStore();
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    expect(children.map((c) => c.hidden)).toEqual([true, true]);

    store.set('answers', { e1: { variantKey: null, at: 1 } });
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
  });

  it('exposeRendered marks display once, after dedupe, and never without a tracker', () => {
    const noTracker = createStore({ onWarn: () => {} });
    noTracker.set('orgTimezone', 'UTC');
    setRuntimePayload(noTracker, payload([exp('e1', { display: 'once' })]));
    handshake(noTracker, [a('e1')]);
    expect(exposeRendered('e1', 'block', noTracker)).toBe(false);
    expect(noTracker.get('display')).toBeNull();

    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    setRuntimePayload(store, payload([exp('e1', { display: 'once' })]));
    handshake(store, [a('e1')]);
    let displayWrites = 0;
    store.subscribe('display', () => {
      displayWrites += 1;
    });
    expect(exposeRendered('e1', 'block', store)).toBe(true);
    expect(exposeRendered('e1', 'block', store)).toBe(false);
    expect(displayWrites).toBe(1);
    expect(store.get('display')?.['ed:e1']).toEqual({ once: true });
  });
});

describe('full SSE set replaces assignments (S3)', () => {
  it('a dropped experience leaves no raw assignment and no answer after promotion', () => {
    const store = newStore();
    setRuntimePayload(store, payload([exp('e1'), exp('e2')]));
    handshake(store, [a('e1'), a('e2')]);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');

    // The server's full set after e1 dropped: e2 only, no e1 arm.
    replaceStagedAssignments(store, [a('e2')], 200);
    promotePending(store);
    reconcile(store);

    expect(store.get('assignments')?.e1).toBeUndefined();
    expect(store.get('answers')?.e1).toBeUndefined();
    expect(store.get('answers')?.e2?.variantKey).toBe('k1');
  });

  it('a stale arm on a segmentId:-1 variant does not render after the drop', () => {
    const store = newStore();
    // Default exp(): experience and variant both segmentId -1 (ALL), so no
    // variant-level re-check can save a stale raw assignment — the drop
    // itself must remove it (PROOF-S3-1216 harmful shape).
    setRuntimePayload(store, payload([exp('e1')]));
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');

    replaceStagedAssignments(store, [], 200);
    promotePending(store);
    reconcile(store);

    expect(store.get('assignments')?.e1).toBeUndefined();
    expect(store.get('answers')?.e1).toBeUndefined();
  });
});
