import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  publishIds,
  readCoreIds,
  startIdsSync,
} from '../../src/modification/shared/coreIds.ts';
import { createStore } from '../../src/modification/shared/store.ts';

function setCookies(profileId: string | null, sessionId: string | null) {
  document.cookie = 'profileId=; Max-Age=0; path=/';
  document.cookie = 'intempt_session=; Max-Age=0; path=/';
  if (profileId) document.cookie = `profileId=${profileId}; path=/`;
  if (sessionId) {
    document.cookie = `intempt_session=${encodeURIComponent(JSON.stringify({ id: sessionId }))}; path=/`;
  }
}

afterEach(() => {
  setCookies(null, null);
  delete (window as unknown as Record<string, unknown>).intempt;
});

function stubCore(ids: { profileId?: string; sessionId?: string }) {
  (window as unknown as Record<string, unknown>).intempt = {
    getIds: () => ids,
  };
}

describe('readCoreIds', () => {
  it('reads profile and session ids from the core cookies', () => {
    setCookies('p1', 's1');
    expect(readCoreIds()).toEqual({ profileId: 'p1', sessionId: 's1' });
  });

  it('is null without both cookies (cookie-less page)', () => {
    setCookies('p1', null);
    expect(readCoreIds()).toBeNull();
    setCookies(null, 's1');
    expect(readCoreIds()).toBeNull();
  });
});

describe('readCoreIds with window.intempt.getIds()', () => {
  it('prefers the getter over the cookies', () => {
    setCookies('cookie-p', 'cookie-s');
    stubCore({ profileId: 'p9', sessionId: 's9' });
    expect(readCoreIds()).toEqual({ profileId: 'p9', sessionId: 's9' });
  });

  it('works with no cookies at all (cookie-blocked page)', () => {
    setCookies(null, null);
    stubCore({ profileId: 'p9', sessionId: 's9' });
    expect(readCoreIds()).toEqual({ profileId: 'p9', sessionId: 's9' });
  });

  it('is null when the getter returns an incomplete pair, even if cookies exist', () => {
    setCookies('cookie-p', 'cookie-s');
    stubCore({ profileId: 'p9', sessionId: '' });
    expect(readCoreIds()).toBeNull();
    stubCore({ sessionId: 's9' });
    expect(readCoreIds()).toBeNull();
  });

  it('falls back to the cookies when core has no getter (older core)', () => {
    setCookies('cookie-p', 'cookie-s');
    (window as unknown as Record<string, unknown>).intempt = {};
    expect(readCoreIds()).toEqual({
      profileId: 'cookie-p',
      sessionId: 'cookie-s',
    });
  });

  it('is null when the getter throws', () => {
    (window as unknown as Record<string, unknown>).intempt = {
      getIds: () => {
        throw new Error('boom');
      },
    };
    expect(readCoreIds()).toBeNull();
  });
});

describe('publishIds', () => {
  it('writes ids, keeps a known userId, and skips unchanged writes', () => {
    const store = createStore();
    const set = vi.spyOn(store, 'set');
    publishIds(store, { profileId: 'p', sessionId: 's' });
    publishIds(store, { profileId: 'p', sessionId: 's' }, 'u');
    publishIds(store, { profileId: 'p', sessionId: 's' });
    publishIds(store, { profileId: 'p', sessionId: 's' }, 'u');
    expect(store.get('ids')).toEqual({
      profileId: 'p',
      sessionId: 's',
      userId: 'u',
    });
    expect(set).toHaveBeenCalledTimes(2);
  });

  it('writes nothing without both ids', () => {
    const store = createStore();
    publishIds(store, { profileId: 'p' });
    expect(store.get('ids')).toBeNull();
  });
});

describe('startIdsSync', () => {
  it('publishes now, again on page events, and the identified user', () => {
    setCookies('p1', 's1');
    const store = createStore();
    const stop = startIdsSync(store);
    expect(store.get('ids')).toEqual({ profileId: 'p1', sessionId: 's1' });
    setCookies('p1', 's2');
    document.dispatchEvent(new CustomEvent('intempt:page'));
    expect(store.get('ids')?.sessionId).toBe('s2');
    document.dispatchEvent(
      new CustomEvent('intempt:event', { detail: { event: { userId: 'u9' } } }),
    );
    expect(store.get('ids')?.userId).toBe('u9');
    stop();
    setCookies('p1', 's3');
    document.dispatchEvent(new CustomEvent('intempt:page'));
    expect(store.get('ids')?.sessionId).toBe('s2');
  });

  it('publishes nothing while the cookies are missing', () => {
    setCookies(null, null);
    const store = createStore();
    startIdsSync(store)();
    expect(store.get('ids')).toBeNull();
  });
});
