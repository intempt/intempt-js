import { afterEach, beforeEach, vi } from 'vitest';

/**
 * Shared jsdom setup for the unit tier.
 *
 * Adapted from `/home/beso/mixpanel-js/tests/unit/jsdom-setup.js` (Apache-2.0 —
 * see NOTICE). The valuable part is the determinism discipline: the queue and
 * batcher are timer- and storage-driven, and tests that share either across
 * files go flaky in ways that are miserable to debug.
 *
 *  - storage is cleared between every test, because localStorage in jsdom is a
 *    single shared object for the whole file;
 *  - cookies are expired against every registrable suffix (D-26: a domain-scoped
 *    cookie is a different cookie from the host-only one of the same name);
 *  - fake timers are opt-in per suite, but teardown always restores real ones.
 *
 * IndexedDB is deliberately NOT imported here; suites that need it add
 * `@intempt/test-utils/setup-indexeddb` (or use the combined `setup`).
 */

beforeEach(() => {
  try {
    localStorage.clear();
    sessionStorage.clear();
  } catch {
    // jsdom always provides these; a throw here means an environment change.
  }

  const hostname = location.hostname;
  const labels = hostname.split('.');
  const domains: (string | null)[] = [null]; // host-only: no `domain=` attribute
  for (let i = 0; i < labels.length - 1; i++) {
    domains.push(labels.slice(i).join('.'), `.${labels.slice(i).join('.')}`);
  }

  for (const cookie of document.cookie.split(';')) {
    const name = cookie.split('=')[0]?.trim();
    if (!name) continue;
    for (const domain of domains) {
      const scope = domain === null ? '' : `;domain=${domain}`;
      document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/${scope}`;
    }
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
