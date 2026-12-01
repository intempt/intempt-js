import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyFlags,
  getFlag,
  getServedFlag,
  resetFlagExposureDedupe,
} from '../../src/modification/flags.ts';
import { EXPOSURE_EVENT } from '../../src/shared/events.ts';
import { createStore } from '../../src/shared/store.ts';

const flag = (value: unknown, valueType: string) => ({
  value,
  valueType,
  variationId: 'v',
  variant: null,
});

describe('flags', () => {
  it('returns the served value, else the code default', () => {
    const s = createStore({ storage: window.localStorage });
    applyFlags(s, { a: flag('blue', 'string') });
    expect(getFlag(s, 'a', 'red')).toBe('blue');
    expect(getFlag(s, 'missing', 'red')).toBe('red');
    expect(getServedFlag(s, 'a')?.variationId).toBe('v');
    expect(getServedFlag(s, 'missing')).toBeNull();
  });

  it('keeps a falsy served value instead of the default', () => {
    const s = createStore({ storage: window.localStorage });
    applyFlags(s, { off: flag(false, 'boolean'), zero: flag(0, 'number') });
    expect(getFlag(s, 'off', true)).toBe(false);
    expect(getFlag(s, 'zero', 5)).toBe(0);
  });

  it('replaces the whole set and drops malformed entries', () => {
    const s = createStore({ storage: window.localStorage });
    applyFlags(s, { a: flag(1, 'number'), b: flag(2, 'number') });
    applyFlags(s, { b: flag(3, 'number'), bad: 'x', worse: null });
    expect(Object.keys(s.get('flags') ?? {})).toEqual(['b']);
  });

  it('ignores a non-object payload', () => {
    const s = createStore({ storage: window.localStorage });
    applyFlags(s, { a: flag(1, 'number') });
    applyFlags(s, 'nope');
    applyFlags(s, [1]);
    expect(Object.keys(s.get('flags') ?? {})).toEqual(['a']);
  });
});

describe('flag exposure', () => {
  const setup = (tracker = true) => {
    const s = createStore({ storage: window.localStorage });
    if (tracker) s.claimRole('tracker', '1');
    s.set('ids', { profileId: 'p', sessionId: 'sess' });
    const seen: CustomEvent[] = [];
    const h = (e: Event) => seen.push(e as CustomEvent);
    window.addEventListener(EXPOSURE_EVENT, h);
    return {
      s,
      seen,
      off: () => window.removeEventListener(EXPOSURE_EVENT, h),
    };
  };

  beforeEach(() => {
    resetFlagExposureDedupe();
    delete (window as unknown as Record<string, unknown>).__intemptRoles;
  });

  it('exposes a served flag once per key and variationId, for both readers', () => {
    const { s, seen, off } = setup();
    applyFlags(s, {
      a: { ...flag(true, 'boolean'), variationId: 'v1', variant: 'on' },
    });
    getFlag(s, 'a', false);
    getFlag(s, 'a', false);
    getServedFlag(s, 'a');
    expect(seen).toHaveLength(1);
    expect(seen[0].detail).toMatchObject({
      source: 'flag',
      flag: { key: 'a', variationId: 'v1', variant: 'on' },
    });
    applyFlags(s, {
      a: { ...flag(false, 'boolean'), variationId: 'v2', variant: 'off' },
    });
    getFlag(s, 'a', true);
    expect(seen).toHaveLength(2);
    off();
  });

  it('sends nothing for a flag that is not served', () => {
    const { s, seen, off } = setup();
    expect(getFlag(s, 'missing', 1)).toBe(1);
    expect(getServedFlag(s, 'missing')).toBeNull();
    expect(seen).toHaveLength(0);
    off();
  });

  it('sends nothing without a tracker on the page', () => {
    const { s, seen, off } = setup(false);
    applyFlags(s, { a: flag(1, 'number') });
    expect(getFlag(s, 'a', 0)).toBe(1);
    expect(seen).toHaveLength(0);
    off();
  });

  it('exposes again in a new session', () => {
    const { s, seen, off } = setup();
    applyFlags(s, { a: flag(1, 'number') });
    getFlag(s, 'a', 0);
    s.set('ids', { profileId: 'p', sessionId: 'sess2' });
    getFlag(s, 'a', 0);
    expect(seen).toHaveLength(2);
    off();
    vi.restoreAllMocks();
  });
});
