import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  CONTRACT_VERSION,
  ROLE_REGISTRY_KEY,
  createStore,
} from '../../src/shared/store.ts';

const K = (key: string, v = CONTRACT_VERSION) => `intempt:v${v}:${key}`;

let warn: Mock<(message: string, detail?: unknown) => void>;
const make = (extra: Parameters<typeof createStore>[0] = {}) =>
  createStore({ onWarn: warn, ...extra });

beforeEach(() => {
  warn = vi.fn<(message: string, detail?: unknown) => void>();
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
});

describe('store namespace and values', () => {
  it('writes JSON under intempt:v1:<key> and reads it back', () => {
    const store = make();
    store.set('segments', { ids: [1, 2], at: 5 });
    expect(JSON.parse(localStorage.getItem(K('segments'))!)).toEqual({
      ids: [1, 2],
      at: 5,
    });
    expect(store.get('segments')).toEqual({ ids: [1, 2], at: 5 });
  });

  it('records the contract marker {v:1} on creation', () => {
    make();
    expect(JSON.parse(localStorage.getItem(K('contract'))!)).toEqual({ v: 1 });
  });

  it('a late starter reads the value an earlier instance wrote', () => {
    make().set('ids', { profileId: 'p1', sessionId: 's1' });
    expect(make().get('ids')).toEqual({ profileId: 'p1', sessionId: 's1' });
  });

  it('returns null for a missing key and for corrupt JSON', () => {
    const store = make();
    expect(store.get('arms')).toBeNull();
    localStorage.setItem(K('arms'), '{not json');
    expect(store.get('arms')).toBeNull();
  });

  it('remove deletes the key and notifies subscribers with null', () => {
    const store = make();
    const cb = vi.fn();
    store.set('consent', { optIn: true, dnt: false });
    store.subscribe('consent', cb);
    store.remove('consent');
    expect(localStorage.getItem(K('consent'))).toBeNull();
    expect(cb).toHaveBeenCalledWith(null);
  });

  it('survives storage that throws on read, write and remove', () => {
    const boom = () => {
      throw new Error('blocked');
    };
    const storage = {
      getItem: boom,
      setItem: boom,
      removeItem: boom,
      key: () => null,
      length: 0,
    } as unknown as Storage;
    const store = make({ storage });
    expect(() =>
      store.set('ids', { profileId: 'p', sessionId: 's' }),
    ).not.toThrow();
    expect(store.get('ids')).toBeNull();
    expect(() => store.remove('ids')).not.toThrow();
  });
});

describe('pub/sub', () => {
  it('notifies in-page subscribers on set, across two stores on one page', () => {
    const a = make();
    const b = make();
    const cb = vi.fn();
    b.subscribe('segments', cb);
    a.set('segments', { ids: [7], at: 1 });
    expect(cb).toHaveBeenCalledWith({ ids: [7], at: 1 });
  });

  it('does not notify other keys, and unsubscribe stops delivery', () => {
    const store = make();
    const cb = vi.fn();
    const off = store.subscribe('arms', cb);
    store.set('answers', {});
    expect(cb).not.toHaveBeenCalled();
    off();
    store.set('arms', { e1: 'v1' });
    expect(cb).not.toHaveBeenCalled();
  });

  it('delivers a cross-tab storage event for a subscribed key', () => {
    const store = make();
    const cb = vi.fn();
    store.subscribe('consent', cb);
    localStorage.setItem(
      K('consent'),
      JSON.stringify({ optIn: false, dnt: true }),
    );
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: K('consent'),
        newValue: JSON.stringify({ optIn: false, dnt: true }),
      }),
    );
    expect(cb).toHaveBeenCalledWith({ optIn: false, dnt: true });
  });

  it('ignores storage events for foreign keys and keys of another namespace', () => {
    const store = make();
    const cb = vi.fn();
    store.subscribe('consent', cb);
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'other', newValue: '1' }),
    );
    window.dispatchEvent(
      new StorageEvent('storage', { key: K('consent', 2), newValue: '1' }),
    );
    expect(cb).not.toHaveBeenCalled();
  });

  it('a storage event with a null key (clear) notifies with null', () => {
    const store = make();
    const cb = vi.fn();
    store.subscribe('consent', cb);
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(cb).toHaveBeenCalledWith(null);
  });

  it('a throwing subscriber does not stop the others', () => {
    const store = make();
    const good = vi.fn();
    store.subscribe('arms', () => {
      throw new Error('bad');
    });
    store.subscribe('arms', good);
    store.set('arms', { e: 'v' });
    expect(good).toHaveBeenCalled();
  });
});

describe('contract version', () => {
  it('a newer major in storage warns once and stands the store down', () => {
    localStorage.setItem(K('contract', 2), JSON.stringify({ v: 2 }));
    const store = make();
    expect(store.active).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    store.set('ids', { profileId: 'p', sessionId: 's' });
    expect(localStorage.getItem(K('ids'))).toBeNull();
    expect(store.get('ids')).toBeNull();
    expect(store.claimRole('tracker', '1.0.0')).toBe(false);
    expect(localStorage.getItem(K('contract'))).toBeNull();
  });

  it('an older major in storage does not stand down', () => {
    localStorage.setItem('intempt:v0:contract', JSON.stringify({ v: 0 }));
    expect(make().active).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('an unrelated key that merely looks similar is ignored', () => {
    localStorage.setItem('intempt:v9:ids', '{}');
    localStorage.setItem('intempt:vX:contract', '{}');
    expect(make().active).toBe(true);
  });
});

describe('role ownership', () => {
  it('the first claimant owns the role and records instance + version', () => {
    const store = make();
    expect(store.claimRole('tracker', '6.1.0')).toBe(true);
    const rec = JSON.parse(localStorage.getItem(K('role:tracker'))!);
    expect(rec.version).toBe('6.1.0');
    expect(typeof rec.instance).toBe('string');
    expect(rec.instance.length).toBeGreaterThan(0);
  });

  it('a second instance on the same page stands down and warns', () => {
    const first = make();
    const second = make();
    expect(first.claimRole('tracker', '6.1.0')).toBe(true);
    expect(second.claimRole('tracker', '6.1.0')).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(second.ownsRole('tracker')).toBe(false);
    expect(first.ownsRole('tracker')).toBe(true);
  });

  it('claiming again from the owner is idempotent', () => {
    const store = make();
    expect(store.claimRole('modification', '1.0.0')).toBe(true);
    expect(store.claimRole('modification', '1.0.0')).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('different roles do not conflict', () => {
    const a = make();
    const b = make();
    expect(a.claimRole('tracker', '1.0.0')).toBe(true);
    expect(b.claimRole('modification', '1.0.0')).toBe(true);
  });

  it('a record left by a previous page load does not block a new page', () => {
    localStorage.setItem(
      K('role:tracker'),
      JSON.stringify({ instance: 'old-page', version: '5.0.0' }),
    );
    expect(make().claimRole('tracker', '6.0.0')).toBe(true);
  });

  it('hasRole reports a live owner, and modification alone can be detected', () => {
    const store = make();
    expect(store.hasRole('tracker')).toBe(false);
    store.claimRole('tracker', '1.0.0');
    expect(make().hasRole('tracker')).toBe(true);
  });

  it('releaseRole frees the role for the next claimant', () => {
    const a = make();
    const b = make();
    a.claimRole('tracker', '1.0.0');
    a.releaseRole('tracker');
    expect(b.claimRole('tracker', '1.0.0')).toBe(true);
  });

  it('releaseRole by a non-owner does nothing', () => {
    const a = make();
    const b = make();
    a.claimRole('tracker', '1.0.0');
    b.releaseRole('tracker');
    expect(a.ownsRole('tracker')).toBe(true);
  });
});

describe('server side rendering', () => {
  it('is a no-op without window or localStorage and never throws on import use', () => {
    const store = createStore({ onWarn: warn, win: null });
    expect(store.active).toBe(false);
    expect(() =>
      store.set('ids', { profileId: 'p', sessionId: 's' }),
    ).not.toThrow();
    expect(store.get('ids')).toBeNull();
    expect(store.claimRole('tracker', '1')).toBe(false);
    expect(store.hasRole('tracker')).toBe(false);
    expect(() => store.subscribe('ids', () => {})()).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });
});
