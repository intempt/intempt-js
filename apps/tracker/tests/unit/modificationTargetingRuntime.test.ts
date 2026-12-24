import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modificationDevice } from '../../src/modification/device.ts';
import {
  applyAssignmentSetLive,
  applyHandshake,
  applyFlags,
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
  applyPayloadMetadata,
  applyRefreshedPayload,
  gatePendingFor,
  hasListedExperience,
  hasListedFlag,
  markRendered,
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
  over: {
    timezone?: string;
    frequency?: { displayableId: string; once?: boolean; perVisit?: boolean }[];
  } = {},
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
    setRuntimePayload(
      store,
      payload([exp('e1', { urlConditions: ['/cart$'] })]),
    );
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
    setRuntimePayload(
      store,
      payload([exp('e1', { urlConditions: ['/cart$'] })]),
    );
    variant('e1', 'k1', block);
    stopRelease = startRelease(store);
    handshake(store, [a('e1')]);
    expect(block).toHaveBeenCalledTimes(1);
    expect(exposures).toHaveLength(1);

    window.history.replaceState({}, '', '/home');
    window.dispatchEvent(new Event('locationchange'));
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(exposures).toHaveLength(1);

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

    window.history.replaceState({}, '', '/next');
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

  it('RED loadVariant shares one 1 s budget between the gate wait and the loader hang', async () => {
    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(store, payload([exp('e1', { display: 'once' })]));
    reconcile(store);
    registerVariant('e1', 'k1', () => new Promise(() => {}));
    let done = false;
    const p = loadVariant('e1', { store }).then((v) => {
      done = true;
      return v;
    });
    await vi.advanceTimersByTimeAsync(600);
    handshake(store, [a('e1')]);
    await vi.advanceTimersByTimeAsync(399);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toBeNull();
    expect(exposures).toEqual([]);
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

  it('<intempt-variant> releases to control at 1 s while the gate waits; the gate fallback at 3 s shows the answer once (decision row 95)', () => {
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
    vi.advanceTimersByTime(999);
    expect(children.map((c) => c.hidden)).toEqual([true, true]);
    vi.advanceTimersByTime(1);
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
    expect(exposures).toEqual([]);
    vi.advanceTimersByTime(2000);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
  });

  it('<intempt-variant> hides a changing slot at most 1 s', () => {
    useSharedStore();
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    vi.advanceTimersByTime(999);
    expect(children.map((c) => c.hidden)).toEqual([true, true]);
    expect(exposures).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
    expect(exposures).toEqual([]);
  });

  it('<intempt-variant> releases to control 1 s after connect when no answer arrives', () => {
    const store = useSharedStore();
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    vi.advanceTimersByTime(999);
    expect(children.map((c) => c.hidden)).toEqual([true, true]);
    vi.advanceTimersByTime(1);
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
    expect(exposures).toEqual([]);
    expect(store.get('answers')).toBeNull();
  });

  it('<intempt-variant> an answer that disappears after render shows control, not a blank slot', () => {
    const store = useSharedStore();
    store.set('answers', { e1: { variantKey: 'k1', at: 1 } });
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);

    store.set('answers', {});
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
    expect(exposures).toHaveLength(1);

    store.set('answers', { e1: { variantKey: 'k1', at: 2 } });
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
  });

  it('<intempt-variant> a late answer after the 1 s release replaces control and is exposed once (decision row 95)', () => {
    const store = useSharedStore();
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    vi.advanceTimersByTime(1500);
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
    store.set('answers', { e1: { variantKey: 'k1', at: 1 } });
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
  });

  it('<intempt-variant> a late CONTROL answer after the 1 s release stays on control and is exposed once as control (decision row 95)', () => {
    const store = useSharedStore();
    stopRelease = startRelease(store);
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    vi.advanceTimersByTime(1500);
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
    store.set('answers', { e1: { variantKey: null, at: 1 } });
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
    expect(exposures).toHaveLength(1);
  });

  it('<intempt-variant> a reconnect keeps the 1 s budget from the first connect', () => {
    useSharedStore();
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    vi.advanceTimersByTime(500);
    el.remove();
    document.body.appendChild(el);
    expect(children.map((c) => c.hidden)).toEqual([true, true]);
    vi.advanceTimersByTime(499);
    expect(children.map((c) => c.hidden)).toEqual([true, true]);
    vi.advanceTimersByTime(1);
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
  });

  it('<intempt-variant> clears the release timer on disconnect', () => {
    useSharedStore();
    defineVariantElement();
    const before = vi.getTimerCount();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    expect(vi.getTimerCount()).toBe(before + 1);
    el.remove();
    expect(vi.getTimerCount()).toBe(before);
  });

  it('<intempt-variant> an answer before 1 s renders it once and the release never swaps it', () => {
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
    reconcile(store);
    vi.advanceTimersByTime(500);
    handshake(store, [a('e1')]);
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
    vi.advanceTimersByTime(1500);
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
  });

  it('<intempt-variant> GUARD a served control answer before 1 s shows control and records its exposure', () => {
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
    reconcile(store);
    handshake(store, [a('e1', null)]);
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
    expect(exposures).toHaveLength(1);
  });

  it('<intempt-variant> an SPA navigation after release shows the answer promoted on that navigation', () => {
    const store = useSharedStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    setRuntimePayload(store, payload([exp('e1')]));
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    stopRelease = startRelease(store);
    vi.advanceTimersByTime(3000);
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
    store.set('pendingAssignments', { e1: raw('e1') });
    store.set('pendingAssignmentsFull', true);
    window.history.replaceState({}, '', '/cart');
    window.dispatchEvent(new Event('locationchange'));
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
  });

  it('<intempt-variant> a late k1 answer in the same view replaces control once', () => {
    const store = useSharedStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    setRuntimePayload(store, payload([exp('e1')]));
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    stopRelease = startRelease(store);
    vi.advanceTimersByTime(3000);
    handshake(store, [a('e1')]);
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
  });

  it('<intempt-variant> an SPA navigation with no answer keeps a released slot on control', () => {
    const store = useSharedStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    setRuntimePayload(store, payload([exp('e1')]));
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    stopRelease = startRelease(store);
    vi.advanceTimersByTime(3000);
    window.dispatchEvent(new Event('locationchange'));
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
    expect(exposures).toEqual([]);
  });

  it('<intempt-variant> a late answer in the view after a navigation with no answer replaces control once', async () => {
    const store = useSharedStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    setRuntimePayload(store, payload([exp('e1')]));
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    stopRelease = startRelease(store);
    vi.advanceTimersByTime(3000);
    window.dispatchEvent(new Event('locationchange'));
    await Promise.resolve();
    handshake(store, [a('e1')]);
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
  });

  it('<intempt-variant> an SPA navigation after a rendered answer with none left shows control', () => {
    const store = useSharedStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(store, payload([exp('e1')]));
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    reconcile(store);
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(1);
    stopRelease = startRelease(store);
    store.set('assignments', {});
    window.dispatchEvent(new Event('locationchange'));
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
    expect(exposures).toHaveLength(1);
  });

  it('<intempt-variant> a rendered answer records one exposure per page view', () => {
    const store = useSharedStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(store, payload([exp('e1')]));
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    reconcile(store);
    stopRelease = startRelease(store);
    window.dispatchEvent(new Event('locationchange'));
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
    expect(exposures).toHaveLength(2);
  });

  it('<intempt-variant> an SPA navigation while pending does not release early', () => {
    const store = useSharedStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    setRuntimePayload(store, payload([exp('e1')]));
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    stopRelease = startRelease(store);
    vi.advanceTimersByTime(500);
    window.dispatchEvent(new Event('locationchange'));
    expect(children.map((c) => c.hidden)).toEqual([true, true]);
    vi.advanceTimersByTime(499);
    expect(children.map((c) => c.hidden)).toEqual([true, true]);
    vi.advanceTimersByTime(1);
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
  });

  it('<intempt-variant> a removed element ignores later navigation', () => {
    const store = useSharedStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(store, payload([exp('e1')]));
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    reconcile(store);
    stopRelease = startRelease(store);
    el.remove();
    store.set('assignments', {});
    window.dispatchEvent(new Event('locationchange'));
    expect(children.map((c) => c.hidden)).toEqual([true, false]);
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
    store.set('pendingTimezone', 'Asia/Tbilisi');
    expect(promotePending(store)).toBe(true);
    expect(store.get('assignments')?.e2?.variantKey).toBe('k1');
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
      payload([exp('e1', { display: 'once', urlConditions: ['/cart$'] })]),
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

describe("segment targeting is the server's call (F72)", () => {
  const segmentOnly = () =>
    exp('e1', {
      segmentId: 7,
      variants: [variantOf('v-e1', 'k1', { segmentId: 7 })],
    });

  it('renders an assigned segment-targeted arm with no segment ids', () => {
    const store = newStore();
    setRuntimePayload(store, payload([segmentOnly()]));
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(store.get('arms')).toEqual({ e1: 'v-e1' });
  });

  it('removes it once the server set no longer lists it', () => {
    const store = newStore();
    setRuntimePayload(store, payload([segmentOnly()]));
    handshake(store, [a('e1')]);
    applyAssignmentSetLive(store, []);
    expect(store.get('answers')?.e1).toBeUndefined();
    expect(store.get('arms')).toEqual({});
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

describe('personalization fall-through resolves to control (row 61 / MAP-BODY-61-R1 4.7)', () => {
  const otherDevice = () =>
    modificationDevice() === 'mobile' ? 'desktop' : 'mobile';
  // V1 (the server's pick) is '/b'-only; V2 is '/a'-only. On /a, V1 fails and V2 would apply,
  // but the server rendered only the served arm's body, so the effective answer is control.
  const pair = (
    v1: Partial<PayloadVariant> = {},
    v2: Partial<PayloadVariant> = {},
  ) => [
    variantOf('v-e1', 'k1', { priority: 1, urlConditions: ['/b'], ...v1 }),
    variantOf('v-e1-2', 'k2', { priority: 2, urlConditions: ['/a'], ...v2 }),
  ];

  it('resolves to control when the assigned variant fails its URL', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(store, payload([exp('e1', { variants: pair() })]));
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
  });

  it('keeps the assigned variant when it applies', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/b');
    setRuntimePayload(store, payload([exp('e1', { variants: pair() })]));
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(store.get('arms')).toEqual({ e1: 'v-e1' });
  });

  it('resolves to control when the assigned variant is on another device', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    const device = otherDevice();
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: pair({ urlConditions: [], device }, { urlConditions: [] }),
        }),
      ]),
    );
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
  });

  it('resolves to control when the assigned variant is outside its window', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: pair(
            {
              urlConditions: [],
              timeWindow: { days: null, from: 15 * 3600, to: 16 * 3600 },
            },
            { urlConditions: [] },
          ),
        }),
      ]),
    );
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
  });

  it('resolves to control instead of choosing the lowest-priority fallback', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: [
            ...pair({}, { urlConditions: ['/c'] }),
            variantOf('v-e1-3', 'k3', { priority: 3, urlConditions: [] }),
            variantOf('v-e1-4', 'k4', { priority: 2, urlConditions: [] }),
          ],
        }),
      ]),
    );
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
  });

  it('resolves to control instead of breaking equal fallback priorities by id', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: [
            variantOf('v-e1', 'k1', { priority: 1, urlConditions: ['/b'] }),
            variantOf('v-e1-10', 'k10', { priority: 2, urlConditions: [] }),
            variantOf('v-e1-9', 'k9', { priority: 2, urlConditions: [] }),
          ],
        }),
      ]),
    );
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
  });

  it('renders control when no variant applies', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(
      store,
      payload([exp('e1', { variants: pair({}, { urlConditions: ['/c'] }) })]),
    );
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
  });

  it('keeps a server control answer as control even when a variant would apply', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(store, payload([exp('e1', { variants: pair() })]));
    handshake(store, [a('e1', null)]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
  });

  it('resolves to control when the only fallback is segment-ineligible', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: [
            ...pair({}, { urlConditions: ['/c'] }),
            variantOf('v-e1-5', 'k5', {
              priority: 2,
              urlConditions: [],
              segmentId: 5,
            }),
            variantOf('v-e1-3', 'k3', { priority: 3, urlConditions: [] }),
          ],
        }),
      ]),
    );
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
  });

  it('resolves to control when the fallback candidates are null-key or keyed', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: [
            ...pair({}, { urlConditions: ['/c'] }),
            {
              ...variantOf('v-e1-3', 'k3', { priority: 2, urlConditions: [] }),
              key: null,
            },
            variantOf('v-e1-4', 'k4', { priority: 3, urlConditions: [] }),
          ],
        }),
      ]),
    );
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
  });

  it('renders control when any variant lacks a priority (old payload file)', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: [
            ...pair(),
            variantOf('v-e1-2', 'k2', { urlConditions: [] }),
          ],
        }),
      ]),
    );
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
  });

  it('renders control when any variant has a null priority', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: [
            ...pair(),
            variantOf('v-e1-2', 'k2', { priority: null, urlConditions: [] }),
          ],
        }),
      ]),
    );
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
  });

  it('never falls through for an experiment: the sticky arm renders control', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(
      store,
      payload([exp('e1', { type: 'experiment', variants: pair() })]),
    );
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
  });

  it('never exposes the fall-through arm; a non-applicable served arm stays control with no exposure', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(store, payload([exp('e1', { variants: pair() })]));
    handshake(store, [a('e1')]);
    expect(exposeRendered('e1', 'block', store)).toBe(false);
    expect(exposures).toEqual([]);
  });

  it('a fall-through to a windowed variant resolves to control without waiting for the timezone', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: pair(
            {},
            { timeWindow: { days: null, from: 9 * 3600, to: 14 * 3600 } },
          ),
        }),
      ]),
    );
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(gatePendingFor(store, 'e1')).toBe(false);
  });

  it('a fall-through to a once variant resolves to control without waiting for frequency state', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(
      store,
      payload([exp('e1', { variants: pair({}, { display: 'once' }) })]),
    );
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(gatePendingFor(store, 'e1')).toBe(false);
  });

  it('gates on the chosen variant display, not the assigned one', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: pair({ display: 'once' }, { display: 'always' }),
        }),
      ]),
    );
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
  });
});

describe('experiment arm renders only where it applies (EXPURL)', () => {
  const twoArms = (id: string) => [
    variantOf(`${id}-a`, 'k1', { urlConditions: ['/a'] }),
    variantOf(`${id}-b`, 'k2', { urlConditions: ['/b'] }),
  ];

  it('an experiment arm missing from the payload renders control and records no exposure', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/c');
    const control = vi.fn();
    const block = vi.fn();
    setRuntimePayload(
      store,
      payload([exp('e1', { type: 'experiment', variants: twoArms('e1') })]),
    );
    variant('e1', { control, k1: block });
    stopRelease = startRelease(store);
    handshake(store, [a('e1', 'k2', 'v-missing')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
    expect(block).not.toHaveBeenCalled();
    expect(exposures).toEqual([]);
  });

  it('an experiment arm whose URL does not apply renders control on that page, for arm A and arm B', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/c');
    const blockA = vi.fn();
    const blockB = vi.fn();
    setRuntimePayload(
      store,
      payload([
        exp('e1', { type: 'experiment', variants: twoArms('e1') }),
        exp('e2', { type: 'experiment', variants: twoArms('e2') }),
      ]),
    );
    variant('e1', 'k1', blockA);
    variant('e2', 'k2', blockB);
    stopRelease = startRelease(store);
    handshake(store, [a('e1', 'k1', 'e1-a'), a('e2', 'k2', 'e2-b')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('answers')?.e2?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
    expect(blockA).not.toHaveBeenCalled();
    expect(blockB).not.toHaveBeenCalled();
    expect(exposures).toEqual([]);
  });

  it('a non-applying experiment with a served control records no exposure on its block path', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/c');
    const control = vi.fn();
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          type: 'experiment',
          urlConditions: ['/a'],
          variants: [variantOf('v-e1', 'k1')],
        }),
      ]),
    );
    variant('e1', { control, k1: vi.fn() });
    stopRelease = startRelease(store);
    handshake(store, [a('e1', null)]);
    expect(control).toHaveBeenCalledTimes(1);
    expect(exposures).toEqual([]);
  });

  it('<intempt-variant> a served control on a non-applying experiment records no exposure while its element is present', () => {
    const store = useSharedStore();
    window.history.replaceState({}, '', '/c');
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          type: 'experiment',
          urlConditions: ['/a'],
          variants: [variantOf('v-e1', 'k1')],
        }),
      ]),
    );
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'e1');
    el.innerHTML = '<p variant="control"></p><p variant="k1"></p>';
    document.body.appendChild(el);
    const children = Array.from(el.children) as HTMLElement[];
    handshake(store, [a('e1', null)]);
    expect(children.map((c) => c.hidden)).toEqual([false, true]);
    expect(exposures).toEqual([]);
  });

  it('loadVariant on a served control for a non-applying experiment returns null and records no exposure', async () => {
    const store = newStore();
    window.history.replaceState({}, '', '/c');
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          type: 'experiment',
          urlConditions: ['/a'],
          variants: [variantOf('v-e1', 'k1')],
        }),
      ]),
    );
    handshake(store, [a('e1', null)]);
    expect(await loadVariant('e1', { store })).toBeNull();
    expect(exposures).toEqual([]);
  });

  it('a personalization with no applicable variant renders control and records no exposure', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/c');
    const control = vi.fn();
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: [
            variantOf('v-e1', 'k1', { priority: 1, urlConditions: ['/a'] }),
            variantOf('v-e1-2', 'k2', { priority: 2, urlConditions: ['/b'] }),
          ],
        }),
      ]),
    );
    variant('e1', { control, k1: vi.fn() });
    stopRelease = startRelease(store);
    handshake(store, [a('e1', 'k1')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(control).toHaveBeenCalledTimes(1);
    expect(exposures).toEqual([]);
  });

  it('a split control on an applying experiment still exposes control', () => {
    const store = newStore();
    const control = vi.fn();
    setRuntimePayload(
      store,
      payload([
        exp('e1', { type: 'experiment', variants: [variantOf('v-e1', 'k1')] }),
      ]),
    );
    variant('e1', { control, k1: vi.fn() });
    stopRelease = startRelease(store);
    handshake(store, [a('e1', null)]);
    expect(control).toHaveBeenCalledTimes(1);
    expect(exposures).toEqual([
      expect.objectContaining({ experienceId: 'e1', variantKey: null }),
    ]);
  });

  it('a personalization whose served variant is missing from the payload resolves to control', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          variants: [
            variantOf('v-e1', 'k1', { priority: 1, urlConditions: ['/b'] }),
            variantOf('v-e1-2', 'k2', { priority: 2, urlConditions: ['/a'] }),
          ],
        }),
      ]),
    );
    handshake(store, [a('e1', 'k9', 'v-missing')]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')).toEqual({});
  });

  it('a suppressed exposure does not swallow a later applicable exposure on the same page view', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/c');
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          type: 'experiment',
          urlConditions: ['/a'],
          variants: [variantOf('v-e1', 'k1')],
        }),
      ]),
    );
    handshake(store, [a('e1', 'k1')]);
    expect(exposeRendered('e1', 'block', store)).toBe(false);
    expect(exposures).toEqual([]);

    window.history.replaceState({}, '', '/a');
    reconcile(store);
    expect(exposeRendered('e1', 'block', store)).toBe(true);
    expect(exposures).toEqual([
      expect.objectContaining({ experienceId: 'e1', variantKey: 'k1' }),
    ]);
  });

  it('navigating from a non-applying page to an applying one exposes the variant arm and the control arm', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/c');
    setRuntimePayload(
      store,
      payload([
        exp('e1', {
          type: 'experiment',
          urlConditions: ['/a'],
          variants: [variantOf('v-e1', 'k1')],
        }),
        exp('e2', {
          type: 'experiment',
          urlConditions: ['/a'],
          variants: [variantOf('v-e2', 'k1')],
        }),
      ]),
    );
    variant('e1', 'k1', vi.fn());
    variant('e2', 'k1', vi.fn());
    stopRelease = startRelease(store);
    handshake(store, [a('e1', 'k1'), a('e2', null)]);
    expect(exposures).toEqual([]);

    window.history.replaceState({}, '', '/a');
    window.dispatchEvent(new Event('locationchange'));
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(store.get('answers')?.e2?.variantKey).toBeNull();
    expect(exposures).toHaveLength(2);
    expect(exposures).toContainEqual(
      expect.objectContaining({ experienceId: 'e1', variantKey: 'k1' }),
    );
    expect(exposures).toContainEqual(
      expect.objectContaining({ experienceId: 'e2', variantKey: null }),
    );
  });
});

describe('CDN payload guard and live payload refresh (plan 400 / 402)', () => {
  it('drops a handshake assignment missing from the loaded payload: no answer, arm, release or exposure', () => {
    const store = newStore();
    const blockE2 = vi.fn();
    const controlE2 = vi.fn();
    variant('e1', 'k1', vi.fn());
    variant('e2', { control: controlE2, k1: blockE2 });
    setRuntimePayload(store, payload([exp('e1')]));
    stopRelease = startRelease(store);
    handshake(store, [a('e1'), a('e2')]);

    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(store.get('answers')?.e2).toBeUndefined();
    expect(store.get('arms')?.e2).toBeUndefined();
    expect(store.get('assignments')?.e2).toBeUndefined();
    expect(blockE2).not.toHaveBeenCalled();
    expect(controlE2).not.toHaveBeenCalled();
    expect(exposures.filter((e) => e.experienceId === 'e2')).toEqual([]);
  });

  it('does not render a killed experience missing from the loaded payload', () => {
    const store = newStore();
    setRuntimePayload(store, payload([exp('e1')]));
    handshake(store, [a('e1'), a('e2')]);

    reconcile(store, 100, new Set(['e2']));

    expect(store.get('answers')?.e2).toBeUndefined();
    expect(store.get('arms')?.e2).toBeUndefined();
  });

  it('keeps legacy handshake answers when no payload was loaded', () => {
    const store = newStore();
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(store.get('assignments')?.e1?.variantKey).toBe('k1');
  });

  it('a refreshed payload retargets an answer live and prunes entries dropped from the CDN', () => {
    const store = newStore();
    window.history.replaceState({}, '', '/a');
    setRuntimePayload(
      store,
      payload([exp('e1', { urlConditions: ['/a'] }), exp('e2')]),
    );
    handshake(store, [a('e1'), a('e2')]);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(store.get('answers')?.e2?.variantKey).toBe('k1');

    applyRefreshedPayload(
      store,
      payload([exp('e1', { urlConditions: ['/b'] })]),
    );
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('answers')?.e2).toBeUndefined();
    expect(store.get('assignments')?.e2).toBeUndefined();
    expect(store.get('arms')?.e2).toBeUndefined();

    applyRefreshedPayload(
      store,
      payload([exp('e1', { urlConditions: ['/a'] })]),
    );
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
  });

  it('drops stored flags for keys missing from the loaded payload', () => {
    const store = newStore();
    setRuntimePayload(
      store,
      payload([
        exp('f1', { type: 'flag', key: 'listed', valueType: 'boolean' }),
      ]),
    );
    applyFlags(store, {
      listed: { value: true, valueType: 'boolean', experienceId: 7 },
      gone: { value: true, valueType: 'boolean', experienceId: 8 },
    });
    expect(store.get('flags')?.listed).toBeDefined();
    expect(store.get('flags')?.gone).toBeUndefined();
  });

  it('keeps the handshake project timezone across a live payload refresh and clears stale page patterns', () => {
    const store = newStore();
    applyPayloadMetadata(store, payload([exp('e1')]));
    onHandshakeApplied(store, 'America/New_York');
    applyRefreshedPayload(store, {
      ...payload([exp('e1')]),
      orgTimezone: '',
      pagePatterns: [],
    });
    expect(store.get('timezone')).toBe('America/New_York');
    expect(store.get('orgTimezone')).toBe('UTC');
    expect(store.get('pagePatterns')).toEqual([]);

    applyRefreshedPayload(store, {
      ...payload([exp('e1')]),
      orgTimezone: 'Europe/Paris',
    });
    expect(store.get('timezone')).toBe('America/New_York');
    expect(store.get('orgTimezone')).toBe('Europe/Paris');
    expect(store.get('pagePatterns')).toBeNull();

    applyRefreshedPayload(store, {
      ...payload([exp('e1')]),
      orgTimezone: '',
    });
    expect(store.get('timezone')).toBe('America/New_York');
    expect(store.get('orgTimezone')).toBe('Europe/Paris');
  });

  it('lists a flag declared only in the payload flags list', () => {
    const store = newStore();
    applyPayloadMetadata(store, {
      ...payload([]),
      flags: [{ kind: 'flag', key: 'declared', valueType: 'string' }],
    });
    expect(hasListedFlag(store, 'declared')).toBe(true);
    expect(hasListedFlag(store, 'missing')).toBe(false);
    expect(hasListedExperience(store, 'declared')).toBe(false);
  });

  it('rebuilds flagDefs and flagTargets from a refreshed payload', () => {
    const store = newStore();
    setRuntimePayload(store, payload([]));
    applyRefreshedPayload(store, {
      ...payload([
        exp('f1', { type: 'flag', key: 'new-nav', valueType: 'boolean' }),
      ]),
      flags: [{ kind: 'flag', key: 'declared', valueType: 'string' }],
    });
    expect(store.get('flagDefs')).toEqual({
      'new-nav': 'boolean',
      declared: 'string',
    });
    expect(store.get('flagTargets')?.['new-nav']?.key).toBe('new-nav');
  });
});

describe('a frequency gate does not drop what this view rendered (P1)', () => {
  const twoArms = [variantOf('v-e1', 'k1'), variantOf('v2-e1', 'k2')];
  const second = a('e1', 'k2', 'v2-e1');

  function rendered(
    over: Partial<PayloadExperience> = { display: 'once' },
    assignment: Assignment = a('e1'),
  ): Store {
    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    setRuntimePayload(store, payload([exp('e1', over)]));
    handshake(store, [assignment]);
    markRendered(store, 'e1', assignment.variantKey!);
    return store;
  }

  it.each(['once', 'once_per_visit'] as const)(
    'a %s arm stays after a state push',
    (display) => {
      const store = rendered({ display });
      reconcile(store);
      expect(store.get('arms')?.e1).toBe('v-e1');
    },
  );

  it('a variant-level once arm stays after a state push', () => {
    const store = rendered({
      variants: [variantOf('v-e1', 'k1', { display: 'once' })],
    });
    reconcile(store);
    expect(store.get('arms')?.e1).toBe('v-e1');
  });

  it('a re-assignment still applies live, and back again', () => {
    const store = rendered({ display: 'once', variants: twoArms });
    handshake(store, [second]);
    expect(store.get('answers')?.e1?.variantKey).toBe('k2');
    markRendered(store, 'e1', 'k2');
    handshake(store, [a('e1')]);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
  });

  it('a re-assignment to a variant spent on an earlier view shows control', () => {
    const variants = [
      variantOf('v-e1', 'k1'),
      variantOf('v2-e1', 'k2', { display: 'once' }),
    ];
    const store = rendered({ variants });
    store.set('display', { 'vd:v2-e1': { once: true } });
    handshake(store, [second]);
    expect(store.get('answers')?.e1).toBeUndefined();
  });

  it('an edited body of the rendered arm applies live', () => {
    const store = rendered();
    const body = { html: '<p>edited</p>' };
    handshake(store, [{ ...a('e1'), body }]);
    expect(store.get('variantBodies')?.e1?.body).toEqual(body);
  });

  it.each(['/next', '/?page=2', '/#/next', '/#!next'])(
    'after a navigation to %s a once experience shows control',
    (url) => {
      const store = rendered();
      window.history.replaceState({}, '', url);
      reconcile(store);
      expect(store.get('answers')).toEqual({});
    },
  );

  it('returning to the first URL does not revive the arm', () => {
    const store = rendered();
    window.history.replaceState({}, '', '/next');
    reconcile(store);
    window.history.replaceState({}, '', '/');
    reconcile(store);
    expect(store.get('answers')).toEqual({});
  });

  it.each(['/', '/#section'])('%s is the same view: the arm stays', (url) => {
    const store = rendered();
    window.history.replaceState({}, '', url);
    reconcile(store);
    expect(store.get('arms')?.e1).toBe('v-e1');
  });

  it('a same-URL replaceState re-renders a once arm without a second exposure', () => {
    const store = newStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    store.set('orgTimezone', 'UTC');
    store.set('assignments', { e1: raw('e1') });
    const block = vi.fn(() => vi.fn());
    setRuntimePayload(store, payload([exp('e1', { display: 'once' })]));
    variant('e1', 'k1', block);
    stopRelease = startRelease(store);
    reconcile(store);
    vi.advanceTimersByTime(3000);
    expect(exposures).toHaveLength(1);

    window.history.replaceState({}, '', '/');
    window.dispatchEvent(new Event('locationchange'));
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
    expect(block).toHaveBeenCalledTimes(2);
    expect(exposures).toHaveLength(1);
  });

  it('a killed arm is still removed, and returns on restore in the same view', () => {
    const store = rendered();
    reconcile(store, 100, new Set(['e1']));
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    reconcile(store);
    expect(store.get('answers')?.e1?.variantKey).toBe('k1');
  });
});
