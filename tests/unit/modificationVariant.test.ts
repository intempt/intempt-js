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
} from '../../src/modification/variant.ts';
import {
  defineVariantElement,
  showMatching,
} from '../../src/modification/variantElement.ts';
import {
  EXPOSURE_EVENT,
  listen,
  type ExposureDetail,
} from '../../src/shared/events.ts';
import { createStore, type Store } from '../../src/shared/store.ts';

let store: Store;
let exposures: ExposureDetail[];
let stop: () => void;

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
  stop = listen<ExposureDetail>(EXPOSURE_EVENT, (d) => exposures.push(d));
});

afterEach(() => {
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

  it('defines once and exposes on connect using the shared store', () => {
    defineVariantElement();
    defineVariantElement();
    const el = document.createElement('intempt-variant');
    el.setAttribute('experience-id', 'e5');
    el.innerHTML = '<p variant="control">orig</p>';
    document.body.appendChild(el);
    expect(exposures.map((e) => e.experienceId)).toEqual(['e5']);
    el.remove();
  });
});
