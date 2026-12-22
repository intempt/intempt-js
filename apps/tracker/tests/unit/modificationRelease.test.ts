import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeAssignments } from '../../src/modification/assignments.ts';
import { resetExposureDedupe } from '../../src/modification/exposure.ts';
import {
  clearVariantRegistry,
  startRelease,
  variant,
} from '../../src/modification/variant.ts';
import {
  defineVariantElement,
  VARIANT_ELEMENT,
} from '../../src/modification/variantElement.ts';
import {
  EXPOSURE_EVENT,
  listen,
  type ExperienceExposureDetail,
} from '../../src/modification/shared/events.ts';
import {
  createStore,
  type Store,
} from '../../src/modification/shared/store.ts';

let store: Store;
let exposures: ExperienceExposureDetail[];
let stopListen: () => void;
let stopRelease: () => void;

const answer = (experienceId: string, variantKey: string | null) =>
  mergeAssignments(store, [
    {
      experienceId,
      variantKey,
      variantId: variantKey ? `id-${variantKey}` : null,
      control: variantKey === null,
      stored: false,
    },
  ]);

beforeEach(() => {
  delete (window as unknown as Record<string, unknown>).__intemptRoles;
  store = createStore({ onWarn: () => {} });
  store.claimRole('tracker', '1.0.0');
  resetExposureDedupe();
  clearVariantRegistry();
  exposures = [];
  stopListen = listen<ExperienceExposureDetail>(EXPOSURE_EVENT, (d) =>
    exposures.push(d),
  );
  stopRelease = startRelease(store);
});

afterEach(() => {
  stopRelease();
  stopListen();
  document.body.innerHTML = '';
  delete window.__intemptPreview;
});

describe('variant(): release on the answer (plan.md item 93)', () => {
  it('runs the registered block of the served variant once the answer arrives', () => {
    const a = vi.fn();
    const b = vi.fn();
    variant('exp', 'a', a);
    variant('exp', 'b', b);
    expect(a).not.toHaveBeenCalled();
    answer('exp', 'a');
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
  });

  it('releases at once when registered after the answer', () => {
    answer('exp', 'a');
    const a = vi.fn();
    variant('exp', 'a', a);
    expect(a).toHaveBeenCalledTimes(1);
  });

  it('accepts the map form', () => {
    const a = vi.fn();
    variant('exp', { a, control: vi.fn() });
    answer('exp', 'a');
    expect(a).toHaveBeenCalledTimes(1);
  });

  it('runs a block once per variant however often the answer is rewritten', () => {
    const a = vi.fn();
    variant('exp', 'a', a);
    answer('exp', 'a');
    answer('exp', 'a');
    expect(a).toHaveBeenCalledTimes(1);
  });

  it('runs the new block and the old cleanup when the answer changes', () => {
    const cleanup = vi.fn();
    const b = vi.fn();
    variant('exp', 'a', () => cleanup);
    variant('exp', 'b', b);
    answer('exp', 'a');
    answer('exp', 'b');
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('a throwing block is logged, never thrown, and sends no exposure', () => {
    variant('exp', 'a', () => {
      throw new Error('boom');
    });
    expect(() => answer('exp', 'a')).not.toThrow();
    expect(exposures).toEqual([]);
  });

  it('runs the control block for a null answer', () => {
    const c = vi.fn();
    variant('exp', 'control', c);
    answer('exp', null);
    expect(c).toHaveBeenCalledTimes(1);
  });

  it('runs a forced preview block without a stored answer and sends no exposure', () => {
    window.__intemptPreview = { experienceId: 'exp', variantKey: 'forced' };
    const forced = vi.fn();
    variant('exp', 'forced', forced);
    expect(forced).toHaveBeenCalledTimes(1);
    expect(exposures).toEqual([]);
  });
});

describe('exposure fires when the variant is actually rendered (plan.md item 95)', () => {
  it('exposes after the block ran, not on assignment', () => {
    variant('exp', 'a', () => {});
    expect(exposures).toEqual([]);
    answer('exp', 'a');
    expect(exposures).toHaveLength(1);
    expect(exposures[0]).toMatchObject({
      experienceId: 'exp',
      variantKey: 'a',
      variantId: 'id-a',
    });
  });

  it('sends no exposure for an answer nobody renders', () => {
    answer('exp', 'a');
    expect(exposures).toEqual([]);
  });

  it('control with no block exposes when the page registered another variant of it', () => {
    variant('exp', 'a', () => {});
    answer('exp', null);
    expect(exposures).toHaveLength(1);
    expect(exposures[0].variantKey).toBeNull();
  });

  it('control with no block exposes when an <intempt-variant> of it is on the page', () => {
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'exp');
    document.body.appendChild(el);
    answer('exp', null);
    expect(exposures).toHaveLength(1);
    expect(exposures[0].variantKey).toBeNull();
  });

  it('<intempt-variant> does not expose on mount before any answer', () => {
    defineVariantElement();
    const el = document.createElement(VARIANT_ELEMENT);
    el.setAttribute('experience-id', 'exp');
    document.body.appendChild(el);
    expect(exposures).toEqual([]);
  });
});
