import { describe, expect, it } from 'vitest';
import {
  applyFlags,
  getFlag,
  getServedFlag,
} from '../../src/modification/flags.ts';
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
