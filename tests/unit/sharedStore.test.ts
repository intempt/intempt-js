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
  configureLogger,
  resetLogger,
  type DiagnosticRecord,
} from '../../src/shared/logger/logger.ts';
import {
  CONTRACT_VERSION,
  ROLE_REGISTRY_KEY,
  STORE_BUS_EVENT,
  createStore,
} from '../../src/modification/shared/store.ts';

const K = (key: string, v = CONTRACT_VERSION) => `intempt:v${v}:${key}`;

let warn: Mock<(message: string, detail?: unknown) => void>;
const make = (extra: Parameters<typeof createStore>[0] = {}) =>
  createStore({ onWarn: warn, ...extra });

beforeEach(() => {
  warn = vi.fn<(message: string, detail?: unknown) => void>();
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
});

afterEach(() => {
  resetLogger();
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

function memStorage(
  initial: Record<string, string> = {},
  failOn: Array<'set' | 'remove'> = [],
): Storage {
  const m = new Map(Object.entries(initial));
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => Array.from(m.keys())[i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (failOn.includes('set') && !k.endsWith(':contract')) {
        throw new Error('quota');
      }
      m.set(k, v);
    },
    removeItem: (k: string) => {
      if (failOn.includes('remove')) throw new Error('blocked');
      m.delete(k);
    },
    clear: () => m.clear(),
  };
}

describe('store contract constants', () => {
  it('keeps the cross-bundle names', () => {
    expect(ROLE_REGISTRY_KEY).toBe('__intemptRoles');
    expect(STORE_BUS_EVENT).toBe('intempt:store');
  });
});

describe('store with a newer storage contract present', () => {
  const newer = (key = 'intempt:v2:contract') =>
    memStorage({ [key]: '{"v":2}', [K('ids')]: '{"profileId":"p"}' });

  it('stands down, says why, reads null and writes nothing', () => {
    const storage = newer();
    const store = make({ storage });
    expect(store.active).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      `a newer storage contract is present (> v${CONTRACT_VERSION}); this build stands down`,
    );
    expect(store.get('ids')).toBeNull();
    store.set('answers', {});
    store.remove('ids');
    expect(storage.getItem(K('answers'))).toBeNull();
    expect(storage.getItem(K('ids'))).not.toBeNull();
  });

  it('recognises a multi-digit major', () => {
    expect(make({ storage: newer('intempt:v12:contract') }).active).toBe(false);
  });

  it.each([
    'xintempt:v2:contract',
    'intempt:v2:contractx',
    'intempt:vx:contract',
    'intempt:v1:contract',
  ])('does not mistake %s for a newer contract', (key) => {
    expect(make({ storage: memStorage({ [key]: '1' }) }).active).toBe(true);
  });

  it('does not forward bus events to subscribers of a stood-down store', () => {
    const idle = make({ storage: newer() });
    const cb = vi.fn();
    idle.subscribe('ids', cb);
    make().set('ids', { profileId: 'p', sessionId: 's' });
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('store with blocked or failing storage', () => {
  const blockedWindow = () =>
    ({
      get localStorage(): Storage {
        throw new Error('blocked');
      },
      addEventListener: () => {},
      dispatchEvent: () => true,
    }) as unknown as Window;

  it('stays active when localStorage is unreachable', () => {
    const store = make({ win: blockedWindow() });
    expect(store.active).toBe(true);
    expect(store.get('ids')).toBeNull();
    expect(() =>
      store.set('ids', { profileId: 'p', sessionId: 's' }),
    ).not.toThrow();
    expect(store.claimRole('tracker', '1.0.0')).toBe(true);
    expect(() => store.releaseRole('tracker')).not.toThrow();
  });

  it('stays active when listing keys throws', () => {
    const storage = memStorage();
    Object.defineProperty(storage, 'length', { get: () => 1 });
    storage.key = () => {
      throw new Error('boom');
    };
    expect(make({ storage }).active).toBe(true);
  });

  it('does not announce a write or a removal the storage refused', () => {
    const store = make({ storage: memStorage({}, ['set', 'remove']) });
    const cb = vi.fn();
    store.subscribe('ids', cb);
    expect(() =>
      store.set('ids', { profileId: 'p', sessionId: 's' }),
    ).not.toThrow();
    expect(() => store.remove('ids')).not.toThrow();
    expect(cb).not.toHaveBeenCalled();
  });

  it('an inert store owns no role and does not throw asking', () => {
    const inert = make({ win: null });
    expect(inert.ownsRole('tracker')).toBe(false);
    expect(inert.hasRole('tracker')).toBe(false);
  });
});

describe('store subscribers and roles', () => {
  it('notifies every subscriber of a key', () => {
    const store = make();
    const a = vi.fn();
    const b = vi.fn();
    store.subscribe('ids', a);
    store.subscribe('ids', b);
    store.set('ids', { profileId: 'p', sessionId: 's' });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('a throwing subscriber is reported and does not stop the others', () => {
    const store = make();
    const boom = new Error('bad subscriber');
    const after = vi.fn();
    store.subscribe('ids', () => {
      throw boom;
    });
    store.subscribe('ids', after);
    expect(() =>
      store.set('ids', { profileId: 'p', sessionId: 's' }),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledWith('subscriber threw', boom);
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('reports through the Store logger scope by default', () => {
    const records: DiagnosticRecord[] = [];
    configureLogger({ sink: (r) => records.push(r) });
    const store = createStore();
    store.subscribe('ids', () => {
      throw new Error('x');
    });
    store.set('ids', { profileId: 'p', sessionId: 's' });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      scope: 'Store',
      message: 'subscriber threw',
    });
  });

  it('names the role when a second instance claims it', () => {
    expect(make().claimRole('tracker', '1.0.0')).toBe(true);
    expect(make().claimRole('tracker', '1.0.0')).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      'role "tracker" is already owned on this page; standing down',
    );
  });

  it('records the claim in storage and removes it on release', () => {
    const storage = memStorage();
    const store = make({ storage });
    store.claimRole('tracker', '1.0.0');
    const saved = JSON.parse(storage.getItem(K('role:tracker'))!);
    expect(saved.version).toBe('1.0.0');
    expect(saved.instance).toMatch(/^[0-9a-z]+-[0-9a-z]{1,8}$/);
    store.releaseRole('tracker');
    expect(storage.getItem(K('role:tracker'))).toBeNull();
  });

  it('release survives a storage that refuses removal', () => {
    const store = make({ storage: memStorage({}, ['remove']) });
    store.claimRole('tracker', '1.0.0');
    expect(() => store.releaseRole('tracker')).not.toThrow();
    expect(store.hasRole('tracker')).toBe(false);
  });
});
