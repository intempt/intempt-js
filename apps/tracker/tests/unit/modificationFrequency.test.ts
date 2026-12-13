import { beforeEach, describe, expect, it } from 'vitest';
import {
  markDisplayed,
  shouldDisplay,
} from '../../src/modification/frequency.ts';
import {
  createStore,
  type Store,
} from '../../src/modification/shared/store.ts';

let store: Store;
const session = (id: string) =>
  store.set('ids', { profileId: 'p', sessionId: id });

beforeEach(() => {
  store = createStore({ onWarn: () => {} });
  session('s1');
});

describe('once', () => {
  it('shows until marked, then never again, across a new store (reload)', () => {
    expect(shouldDisplay(store, 'd', 'once')).toBe(true);
    markDisplayed(store, 'd', 'once');
    expect(shouldDisplay(store, 'd', 'once')).toBe(false);
    const reloaded = createStore({ onWarn: () => {} });
    expect(shouldDisplay(reloaded, 'd', 'once')).toBe(false);
  });

  it('a displayable seeded as shown elsewhere is suppressed', () => {
    store.set('display', { d: { once: true } });
    expect(shouldDisplay(store, 'd', 'once')).toBe(false);
  });
});

describe('once_per_visit', () => {
  it('suppresses within the session and shows again in a new one', () => {
    markDisplayed(store, 'd', 'once_per_visit');
    expect(shouldDisplay(store, 'd', 'once_per_visit')).toBe(false);
    session('s2');
    expect(shouldDisplay(store, 'd', 'once_per_visit')).toBe(true);
  });

  it('is not gated by a once flag alone', () => {
    store.set('display', { d: { once: true } });
    expect(shouldDisplay(store, 'd', 'once_per_visit')).toBe(true);
  });

  it('without a sessionId nothing is written and it always shows', () => {
    const bare = createStore({ onWarn: () => {} });
    store.remove('ids');
    markDisplayed(bare, 'd', 'once_per_visit');
    expect(bare.get('display')).toBeNull();
    expect(shouldDisplay(bare, 'd', 'once_per_visit')).toBe(true);
  });
});

describe('always', () => {
  it('is never gated and writes nothing', () => {
    markDisplayed(store, 'd', 'always');
    expect(store.get('display')).toBeNull();
    expect(shouldDisplay(store, 'd', 'always')).toBe(true);
  });
});

describe('consent', () => {
  it.each([
    { optIn: false, dnt: false },
    { optIn: true, dnt: true },
  ])('writes no gate state when consent is %j', (consent) => {
    store.set('consent', consent);
    markDisplayed(store, 'd', 'once');
    expect(store.get('display')).toBeNull();
  });

  it('keeps other displayables when marking a new one', () => {
    markDisplayed(store, 'a', 'once');
    markDisplayed(store, 'b', 'once');
    expect(Object.keys(store.get('display') ?? {}).sort()).toEqual(['a', 'b']);
  });
});
