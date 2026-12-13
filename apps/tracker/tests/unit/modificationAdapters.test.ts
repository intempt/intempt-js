import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { variant$ } from '../../src/modification/adapters/angular.ts';
import {
  createUseVariant,
  createVariantComponent,
  type ReactLike,
} from '../../src/modification/adapters/react.ts';
import { createVariantSignal } from '../../src/modification/adapters/solid.ts';
import { variantStore } from '../../src/modification/adapters/svelte.ts';
import { useVariant as useVueVariant } from '../../src/modification/adapters/vue.ts';
import { resetExposureDedupe } from '../../src/modification/exposure.ts';
import {
  EXPOSURE_EVENT,
  listen,
  type ExposureDetail,
} from '../../src/modification/shared/events.ts';
import {
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';

const answer = (variantKey: string | null) =>
  getSharedStore().set('answers', { e1: { variantKey, at: 1 } });

let exposures: ExposureDetail[];
let stop: () => void;

beforeEach(() => {
  delete (window as unknown as Record<string, unknown>).__intemptRoles;
  resetSharedStore();
  getSharedStore().claimRole('tracker', '1.0.0');
  resetExposureDedupe();
  exposures = [];
  stop = listen<ExposureDetail>(EXPOSURE_EVENT, (d) => exposures.push(d));
});

afterEach(() => stop());

/** One-component render harness: effects run only when flushed, like hydration. */
function fakeReact() {
  let state: unknown;
  const effects: Array<() => void | (() => void)> = [];
  const deps: unknown[][] = [];
  const react: ReactLike<unknown> = {
    useState: (initial) => {
      state ??= initial;
      return [state as never, (n) => void (state = n)];
    },
    useEffect: (fx, d) => {
      effects.push(fx);
      deps.push(d as unknown[]);
    },
    createElement: (_t, _p, ...children) => children[0],
    Fragment: 'frag',
  };
  return {
    react,
    flush: () => effects.splice(0).forEach((fx) => fx()),
    state: () => state,
    deps,
  };
}

describe('react adapter', () => {
  it('renders control first, reads the store only in the effect', () => {
    answer('k1');
    const h = fakeReact();
    const Variant = createVariantComponent<string>(h.react as never);
    const props = { experienceId: 'e1', variants: { k1: 'B' }, children: 'A' };
    expect(Variant(props)).toBe('A');
    expect(exposures).toEqual([]);
    h.flush();
    expect(h.state()).toEqual({ key: 'k1' });
    expect(Variant(props)).toBe('B');
    h.flush();
    expect(exposures).toHaveLength(1);
  });

  it('useVariant hook starts null', () => {
    answer('k1');
    const h = fakeReact();
    expect(createUseVariant(h.react)('e1')).toBeNull();
  });

  it('useVariant hook takes the store answer in its effect, keyed on the experience', () => {
    answer('k1');
    const h = fakeReact();
    const useVariant = createUseVariant(h.react);
    useVariant('e1');
    expect(h.deps).toEqual([['e1']]);
    h.flush();
    expect(useVariant('e1')).toBe('k1');
  });

  it('Variant effects depend on the experience, state, key and match', () => {
    answer('k1');
    const h = fakeReact();
    const Variant = createVariantComponent<string>(h.react as never);
    const props = { experienceId: 'e1', variants: { k1: 'B' }, children: 'A' };
    Variant(props);
    h.flush();
    h.deps.length = 0;
    Variant(props);
    expect(h.deps).toEqual([['e1'], ['e1', { key: 'k1' }, 'k1', true]]);
  });

  it('does not expose before the store was read', () => {
    answer('k1');
    const h = fakeReact();
    const Variant = createVariantComponent<string>(h.react as never);
    Variant({ experienceId: 'e1', variants: { k1: 'B' }, children: 'A' });
    h.flush();
    expect(exposures).toEqual([]);
  });

  it('exposes a matched variant as a block exposure', () => {
    answer('k1');
    const h = fakeReact();
    const Variant = createVariantComponent<string>(h.react as never);
    const props = { experienceId: 'e1', variants: { k1: 'B' }, children: 'A' };
    Variant(props);
    h.flush();
    Variant(props);
    h.flush();
    expect(exposures).toHaveLength(1);
    expect(exposures[0]).toMatchObject({
      experienceId: 'e1',
      variantKey: 'k1',
      source: 'block',
    });
  });

  it('exposes control when the answer is null and renders the children', () => {
    answer(null);
    const h = fakeReact();
    const Variant = createVariantComponent<string>(h.react as never);
    const props = { experienceId: 'e1', variants: { k1: 'B' }, children: 'A' };
    Variant(props);
    h.flush();
    expect(Variant(props)).toBe('A');
    h.flush();
    expect(exposures).toHaveLength(1);
    expect(exposures[0]).toMatchObject({ variantKey: null, source: 'block' });
  });

  it('renders control without exposure when the served key has no entry', () => {
    answer('zz');
    const h = fakeReact();
    const Variant = createVariantComponent<string>(h.react as never);
    const props = { experienceId: 'e1', variants: { k1: 'B' }, children: 'A' };
    Variant(props);
    h.flush();
    expect(Variant(props)).toBe('A');
    h.flush();
    expect(exposures).toEqual([]);
  });
});

describe('vue adapter', () => {
  it('fills the ref on mount and unsubscribes on unmount', () => {
    answer('k1');
    let mounted = () => {};
    let unmounted = () => {};
    const ref = useVueVariant(
      {
        ref: (v) => ({ value: v }),
        onMounted: (cb) => (mounted = cb),
        onUnmounted: (cb) => (unmounted = cb),
      },
      'e1',
    );
    expect(ref.value).toBeNull();
    mounted();
    expect(ref.value).toBe('k1');
    unmounted();
    answer('k2');
    expect(ref.value).toBe('k1');
  });

  it('unmounting before mount does not throw', () => {
    let unmounted = () => {};
    useVueVariant(
      {
        ref: (v) => ({ value: v }),
        onMounted: () => {},
        onUnmounted: (cb) => (unmounted = cb),
      },
      'e1',
    );
    expect(() => unmounted()).not.toThrow();
  });
});

describe('svelte adapter', () => {
  it('server render: emits the current key once and returns a no-op unsubscribe', () => {
    answer('k1');
    const seen: Array<string | null> = [];
    vi.stubGlobal('window', undefined);
    try {
      const off = variantStore('e1').subscribe((k) => seen.push(k));
      expect(seen).toEqual(['k1']);
      answer('k2');
      expect(seen).toEqual(['k1']);
      expect(typeof off).toBe('function');
      expect(() => off()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('follows the store contract and tracks changes', () => {
    answer('k1');
    const seen: Array<string | null> = [];
    const off = variantStore('e1').subscribe((k) => seen.push(k));
    answer('k2');
    off();
    answer('k3');
    expect(seen).toEqual(['k1', 'k2']);
  });
});

describe('angular adapter', () => {
  it('accepts a plain function observer', () => {
    answer('k1');
    const seen: Array<string | null> = [];
    const sub = variant$('e1').subscribe((k) => seen.push(k));
    answer('k2');
    sub.unsubscribe();
    expect(seen).toEqual(['k1', 'k2']);
  });

  it('server render: never emits and still returns an unsubscribe', () => {
    answer('k1');
    const next = vi.fn();
    vi.stubGlobal('window', undefined);
    try {
      const sub = variant$('e1').subscribe({ next });
      expect(typeof sub.unsubscribe).toBe('function');
      expect(() => sub.unsubscribe()).not.toThrow();
      expect(next).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('emits the current key then changes until unsubscribed', () => {
    answer('k1');
    const seen: Array<string | null> = [];
    const sub = variant$('e1').subscribe({ next: (k) => seen.push(k) });
    answer(null);
    sub.unsubscribe();
    answer('k9');
    expect(seen).toEqual(['k1', null]);
  });
});

describe('solid adapter', () => {
  it('sets the signal on mount and disposes on cleanup', () => {
    answer('k1');
    let value: string | null = null;
    let mount = () => {};
    let cleanup = () => {};
    const get = createVariantSignal(
      {
        createSignal: () => [() => value as never, (n) => (value = n as never)],
        onMount: (cb) => (mount = cb),
        onCleanup: (cb) => (cleanup = cb),
      },
      'e1',
    );
    expect(get()).toBeNull();
    mount();
    expect(get()).toBe('k1');
    cleanup();
    answer('k2');
    expect(get()).toBe('k1');
  });
});
