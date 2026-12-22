import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initTracker } from '../../src/entries/tracker.ts';
import {
  ROLE_REGISTRY_KEY,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import { localStorageCache } from '../../src/shared/storageHandler.ts';

// jsdom's origin is localhost, which the tracker refuses (initTracker would
// stand down before the sweep); localhostGuard.test.ts covers that refusal.
vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));

// K2 (INT-8032 T6.8): the web editor is removed from the SDK. Pages that ran
// the old bundle still carry `changes_<path>` localStorage keys from the old
// core; nothing in the live SDK reads them, and the one-time sweep in tracker
// init removes them. The marker lives in the `intempt:` family (K2-R2); when
// storage is unavailable the sweep retries on the next load (K2-R1) — it must
// never block init.

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const MARKER = 'intempt:legacy-changes-cleaned-v1';
const CONFIG = { token: TOKEN, shopify: false, magento: false };

function seedLegacyKeys(): void {
  localStorage.setItem('changes_/pricing', '{}');
  localStorage.setItem('changes_/', '{}');
  localStorage.setItem('changes', '{}');
  localStorage.setItem('intempt:v1:flags', '{}');
  localStorage.setItem('session', '{}');
}

/**
 * `resetSharedStore` drops the cached instance but NOT the window role
 * registry — a claimed tracker role would make every later `initTracker`
 * in this file stand down (null). Clear it explicitly (entries.test.ts does).
 */
function resetAll(): void {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
}

beforeEach(() => {
  localStorage.clear();
  resetAll();
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetAll();
});

describe('one-time changes_* cleanup in tracker init (K2)', () => {
  it('removes changes_* keys, keeps unrelated keys, and sets the marker', () => {
    seedLegacyKeys();
    const instance = initTracker(CONFIG);
    expect(instance).not.toBeNull();
    expect(localStorage.getItem('changes_/pricing')).toBeNull();
    expect(localStorage.getItem('changes_/')).toBeNull();
    expect(localStorage.getItem('changes')).not.toBeNull();
    expect(localStorage.getItem('intempt:v1:flags')).not.toBeNull();
    expect(localStorage.getItem('session')).not.toBeNull();
    expect(localStorageCache.get(MARKER)).not.toBeNull();
  });

  it('does not re-sweep once the marker is set', () => {
    seedLegacyKeys();
    expect(initTracker(CONFIG)).not.toBeNull();
    localStorage.setItem('changes_/later', '{}');
    resetAll();
    expect(initTracker(CONFIG)).not.toBeNull();
    expect(localStorage.getItem('changes_/later')).not.toBeNull();
  });

  it('never blocks init when storage throws', () => {
    vi.spyOn(localStorageCache, 'getAllKeys').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    const instance = initTracker(CONFIG);
    expect(instance).not.toBeNull();
  });
});
