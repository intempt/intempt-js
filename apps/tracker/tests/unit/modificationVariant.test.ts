import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyHandshake,
  mergeAssignments,
} from '../../src/modification/assignments.ts';
import {
  exposeRendered,
  resetExposureDedupe,
} from '../../src/modification/exposure.ts';
import {
  clearVariantRegistry,
  getVariant,
  loadVariant,
  onVariant,
  registerVariant,
  silenceExposure,
  startRelease,
  variant,
} from '../../src/modification/variant.ts';
import {
  defineVariantElement,
  holdElements,
  markElementsReady,
  showMatching,
} from '../../src/modification/variantElement.ts';
import { HIDE_CAP_MS } from '../../src/modification/hideContract.ts';
import {
  EXPOSURE_EVENT,
  VARIANT_EVENT,
  listen,
  type ExperienceExposureDetail,
  type VariantDetail,
} from '../../src/modification/shared/events.ts';
import {
  configureLogger,
  resetLogger,
  type DiagnosticRecord,
} from '../../src/shared/logger/logger.ts';
import {
  createStore,
  getSharedStore,
  resetSharedStore,
  type Store,
} from '../../src/modification/shared/store.ts';

let store: Store;
let exposures: ExperienceExposureDetail[];
let stop: () => void;

const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

const handshake = () =>
  applyHandshake(store, {
    token: 't',
    expiresAt: 'x',
    segments: [],
    assignments: [
      {
        experienceId: 'e1',
        variantKey: 'k1',
        variantId: 'v1',
        control: false,
        stored: false,
      },
      {
        experienceId: 'e2',
        variantKey: null,
        variantId: null,
        control: true,
        stored: false,
      },
    ],
  });

beforeEach(() => {
  delete (window as unknown as Record<string, unknown>).__intemptRoles;
  store = createStore({ onWarn: () => {} });
  store.claimRole('tracker', '1.0.0');
  resetExposureDedupe();
  clearVariantRegistry();
  exposures = [];
  stop = listen<ExperienceExposureDetail>(EXPOSURE_EVENT, (d) =>
    exposures.push(d),
  );
});

afterEach(() => {
  resetLogger();
  stop();
  vi.useRealTimers();
  delete window.__intemptPreview;
});

describe('exposeRendered', () => {
  it('sends the assigned variant with both key and id', () => {
    handshake();
    expect(exposeRendered('e1', 'block', store)).toBe(true);
    expect(exposures).toEqual([
      {
        contract: 1,
        experienceId: 'e1',
        variantKey: 'k1',
        variantId: 'v1',
        source: 'block',
      },
    ]);
  });

  it('sends control with a null key and no variantId', () => {
    handshake();
    exposeRendered('e2', 'block', store);
    expect(exposures).toHaveLength(1);
    expect(exposures[0].variantKey).toBeNull();
    expect('variantId' in exposures[0]).toBe(false);
  });

  it('no assignment at all is exposed as control', () => {
    exposeRendered('e3', 'block', store);
    expect(exposures[0].variantKey).toBeNull();
  });

  it('sends exactly one exposure per experience per page view', () => {
    handshake();
    exposeRendered('e1', 'block', store);
    expect(exposeRendered('e1', 'block', store)).toBe(false);
    expect(exposures).toHaveLength(1);
    window.dispatchEvent(new Event('locationchange'));
    exposeRendered('e1', 'block', store);
    expect(exposures).toHaveLength(2);
  });

  it('a navigation lifts the exposure silence of an earlier page view', async () => {
    const stopRel = startRelease(store);
    variant('e1', 'k1', () => {});
    silenceExposure('e1');
    handshake();
    await flushMicrotasks();
    expect(exposures).toHaveLength(0);
    window.dispatchEvent(new Event('locationchange'));
    await flushMicrotasks();
    expect(exposures).toHaveLength(1);
    expect(exposures[0]?.variantKey).toBe('k1');
    stopRel();
  });

  it('silence still holds within the same page view', async () => {
    const stopRel = startRelease(store);
    variant('e1', 'k1', () => {});
    silenceExposure('e1');
    handshake();
    await flushMicrotasks();
    store.set('answers', { e1: { variantKey: 'k1', at: 2 } });
    await flushMicrotasks();
    expect(exposures).toHaveLength(0);
    stopRel();
  });

  it('sends nothing without a tracker', () => {
    delete (window as unknown as Record<string, unknown>).__intemptRoles;
    const alone = createStore({ onWarn: () => {} });
    expect(exposeRendered('e1', 'block', alone)).toBe(false);
    expect(exposures).toHaveLength(0);
  });

  it('sends nothing for a previewed experience', () => {
    window.__intemptPreview = { experienceId: 'e1', variantKey: 'k1' };
    expect(exposeRendered('e1', 'block', store)).toBe(false);
    expect(exposures).toHaveLength(0);
  });
});

describe('getVariant and onVariant', () => {
  it('reads the stored answer synchronously', () => {
    handshake();
    expect(getVariant('e1', store)).toBe('k1');
    expect(getVariant('e2', store)).toBeNull();
    expect(getVariant('missing', store)).toBeNull();
  });

  it('a preview overrides the stored answer for its experience only', () => {
    handshake();
    window.__intemptPreview = { experienceId: 'e1', variantKey: 'forced' };
    expect(getVariant('e1', store)).toBe('forced');
    expect(getVariant('e2', store)).toBeNull();
  });

  it('is null on the server (inert store)', () => {
    const ssr = createStore({ win: null, onWarn: () => {} });
    expect(getVariant('e1', ssr)).toBeNull();
  });

  it('onVariant fires now, then only when this experience answer changes', () => {
    handshake();
    const cb = vi.fn();
    const off = onVariant('e1', cb, store);
    expect(cb).toHaveBeenCalledWith('k1');
    mergeAssignments(store, [
      {
        experienceId: 'e2',
        variantKey: 'x',
        variantId: 'vx',
        control: false,
        stored: false,
      },
    ]);
    expect(cb).toHaveBeenCalledTimes(1);
    mergeAssignments(store, [
      {
        experienceId: 'e1',
        variantKey: 'k9',
        variantId: 'v9',
        control: false,
        stored: false,
      },
    ]);
    expect(cb).toHaveBeenLastCalledWith('k9');
    off();
    mergeAssignments(store, [
      {
        experienceId: 'e1',
        variantKey: null,
        variantId: null,
        control: true,
        stored: false,
      },
    ]);
    expect(cb).toHaveBeenCalledTimes(2);
  });
});

describe('loadVariant', () => {
  it('returns the module and sends one exposure for a rendered variant', async () => {
    handshake();
    registerVariant('e1', 'k1', async () => ({ ok: true }));
    expect(await loadVariant('e1', { store })).toEqual({ ok: true });
    expect(exposures).toHaveLength(1);
    expect(exposures[0].variantKey).toBe('k1');
  });

  it('control: returns null and sends one control exposure', async () => {
    handshake();
    expect(await loadVariant('e2', { store })).toBeNull();
    expect(exposures).toHaveLength(1);
    expect(exposures[0].variantKey).toBeNull();
  });

  it('a served key with no registered code renders control, warns, sends no exposure', async () => {
    handshake();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await loadVariant('e1', { store })).toBeNull();
    expect(exposures).toHaveLength(0);
    warn.mockRestore();
  });

  it('a hang falls back after the timeout and sends no exposure', async () => {
    vi.useFakeTimers();
    handshake();
    registerVariant('e1', 'k1', () => new Promise(() => {}));
    const p = loadVariant('e1', { store, timeoutMs: 3000 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toBeNull();
    expect(exposures).toHaveLength(0);
  });

  it('a rejecting loader renders control without throwing', async () => {
    handshake();
    registerVariant('e1', 'k1', async () => {
      throw new Error('chunk 404');
    });
    expect(await loadVariant('e1', { store })).toBeNull();
    expect(exposures).toHaveLength(0);
  });
});

describe('<intempt-variant>', () => {
  it('showMatching keeps only the visitor child', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p variant="k1"></p><p variant="control"></p><p></p>';
    showMatching(root, 'k1');
    expect(
      Array.from(root.children).map((c) => (c as HTMLElement).hidden),
    ).toEqual([false, true, true]);
    showMatching(root, null);
    expect(
      Array.from(root.children).map((c) => (c as HTMLElement).hidden),
    ).toEqual([true, false, false]);
  });

  it('defines once and exposes on connect only when the shared store holds an answer', () => {
    resetSharedStore();
    getSharedStore().claimRole('tracker', '1.0.0');
    defineVariantElement();
    defineVariantElement();
    const el = document.createElement('intempt-variant');
    el.setAttribute('experience-id', 'e5');
    el.innerHTML = '<p variant="control">orig</p>';
    document.body.appendChild(el);
    expect(exposures).toEqual([]);
    getSharedStore().set('answers', { e5: { variantKey: null, at: 1 } });
    expect(exposures.map((e) => e.experienceId)).toEqual(['e5']);
    el.remove();
  });
});

describe('loadVariant details', () => {
  const logs: DiagnosticRecord[] = [];
  const capture = () => {
    logs.length = 0;
    configureLogger({ sink: (r) => logs.push(r) });
  };

  it('keeps every registered key of one experience', async () => {
    handshake();
    registerVariant('e1', 'k1', async () => 'one');
    registerVariant('e1', 'k2', async () => 'two');
    expect(await loadVariant('e1', { store })).toBe('one');
  });

  it('falls back to the shared store when none is given', async () => {
    resetSharedStore();
    getSharedStore().set('answers', { e1: { variantKey: 'k1', at: 1 } });
    registerVariant('e1', 'k1', async () => 'shared');
    expect(await loadVariant('e1')).toBe('shared');
  });

  it('reports block exposures for control and for a loaded variant', async () => {
    handshake();
    await loadVariant('e2', { store });
    registerVariant('e1', 'k1', async () => 1);
    await loadVariant('e1', { store });
    expect(exposures.map((e) => e.source)).toEqual(['block', 'block']);
  });

  it('announces the loaded variant on the variant event', async () => {
    handshake();
    const seen: VariantDetail[] = [];
    const off = listen<VariantDetail>(VARIANT_EVENT, (d) => seen.push(d));
    registerVariant('e1', 'k1', async () => 1);
    await loadVariant('e1', { store });
    off();
    expect(seen).toEqual([
      { contract: 1, experienceId: 'e1', variantKey: 'k1' },
    ]);
  });

  it('names the experience and key when no code is registered', async () => {
    handshake();
    capture();
    expect(await loadVariant('e1', { store })).toBeNull();
    expect(logs.map((r) => r.message)).toEqual([
      'no variant code registered for e1/k1; rendering control',
    ]);
  });

  it('RED names the experience and key on a timeout, using 1 s by default', async () => {
    vi.useFakeTimers();
    handshake();
    capture();
    registerVariant('e1', 'k1', () => new Promise(() => {}));
    let done = false;
    const p = loadVariant('e1', { store }).then((v) => {
      done = true;
      return v;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toBeNull();
    expect(logs.map((r) => r.message)).toEqual([
      'variant code for e1/k1 did not load in time; rendering control',
    ]);
  });

  it('GUARD a slow but timely loader still wins against the default timeout', async () => {
    vi.useFakeTimers();
    handshake();
    registerVariant(
      'e1',
      'k1',
      () => new Promise((r) => setTimeout(() => r('late'), 900)),
    );
    const p = loadVariant('e1', { store });
    await vi.advanceTimersByTimeAsync(900);
    expect(await p).toBe('late');
  });

  it('logs the loader error and clears the timeout timer', async () => {
    vi.useFakeTimers();
    handshake();
    capture();
    const boom = new Error('chunk 404');
    registerVariant('e1', 'k1', async () => {
      throw boom;
    });
    const before = vi.getTimerCount();
    expect(await loadVariant('e1', { store })).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      message: 'variant code for e1/k1 failed to load',
      detail: boom,
    });
    expect(vi.getTimerCount()).toBe(before);
  });

  it('clears the timeout timer after a successful load', async () => {
    vi.useFakeTimers();
    handshake();
    registerVariant('e1', 'k1', async () => 1);
    const before = vi.getTimerCount();
    await loadVariant('e1', { store });
    expect(vi.getTimerCount()).toBe(before);
  });
});

describe('<intempt-variant> lifecycle', () => {
  const answer = (id: string, variantKey: string | null) =>
    getSharedStore().set('answers', { [id]: { variantKey, at: 1 } });
  const hidden = (el: Element) =>
    Array.from(el.children).map((c) => (c as HTMLElement).hidden);

  it('does nothing without customElements', () => {
    vi.stubGlobal('customElements', undefined);
    try {
      expect(() => defineVariantElement()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows the visitor child, follows changes and stops after removal', () => {
    resetSharedStore();
    defineVariantElement();
    answer('e6', 'k1');
    const el = document.createElement('intempt-variant');
    el.setAttribute('experience-id', 'e6');
    el.innerHTML = '<p variant="k1"></p><p variant="control"></p>';
    document.body.appendChild(el);
    expect(hidden(el)).toEqual([false, true]);
    expect(exposures.map((e) => e.source)).toEqual(['block']);
    answer('e6', null);
    expect(hidden(el)).toEqual([true, false]);
    el.remove();
    answer('e6', 'k1');
    expect(hidden(el)).toEqual([true, false]);
  });

  it('ignores an element without an experience id, connected or removed', () => {
    defineVariantElement();
    const errors: unknown[] = [];
    const onError = (e: ErrorEvent) => errors.push(e.error);
    window.addEventListener('error', onError);
    const el = document.createElement('intempt-variant');
    document.body.appendChild(el);
    el.remove();
    window.removeEventListener('error', onError);
    expect(exposures).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('a slot that timed out to control shows a late answer once, one exposure, no swap on a repeat', () => {
    vi.useFakeTimers();
    resetSharedStore();
    defineVariantElement();
    const el = document.createElement('intempt-variant');
    el.setAttribute('experience-id', 'e7');
    el.innerHTML = '<p variant="k1"></p><p variant="control"></p>';
    document.body.appendChild(el);
    expect(hidden(el)).toEqual([true, true]);
    vi.advanceTimersByTime(HIDE_CAP_MS);
    expect(hidden(el)).toEqual([true, false]);
    expect(exposures).toEqual([]);
    answer('e7', 'k1');
    expect(hidden(el)).toEqual([false, true]);
    expect(exposures.map((e) => e.source)).toEqual(['block']);
    answer('e7', 'k1');
    expect(hidden(el)).toEqual([false, true]);
    expect(exposures).toHaveLength(1);
    el.remove();
  });

  it('a same-arm answer with a new at replaces control when it arrives after the slot released', () => {
    vi.useFakeTimers();
    resetSharedStore();
    holdElements();
    try {
      answer('e8', 'k1');
      defineVariantElement();
      const el = document.createElement('intempt-variant');
      el.setAttribute('experience-id', 'e8');
      el.innerHTML = '<p variant="k1"></p><p variant="control"></p>';
      document.body.appendChild(el);
      expect(hidden(el)).toEqual([true, true]);
      vi.advanceTimersByTime(HIDE_CAP_MS);
      expect(hidden(el)).toEqual([true, false]);
      getSharedStore().set('answers', { e8: { variantKey: 'k1', at: 2 } });
      expect(hidden(el)).toEqual([false, true]);
      expect(exposures.map((e) => e.source)).toEqual(['block']);
      el.remove();
    } finally {
      markElementsReady();
    }
  });
});
