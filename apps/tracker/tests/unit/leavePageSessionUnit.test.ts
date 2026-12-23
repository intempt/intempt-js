import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionTrackerModule } from '../../src/intemptJs/modules/autoTracker/modules/sessionTracker/sessionTracker.module.ts';
import { PageTrackerModule } from '../../src/intemptJs/modules/autoTracker/modules/pagesTracker/pagesTracker.module.ts';
import { getCookie, removeCookie } from '../../src/shared/storageHandler.ts';

/**
 * ROW-112 — a Leave Page with no session cookie must not mint or save a session, and
 * the first event after a log-out opens a new session with its Session start.
 *
 * Own file: SessionTrackerModule adds document listeners in its constructor that are
 * never removed, so these instances must not share a document with the real-path tests.
 */
function clearCookies() {
  document.cookie.split(';').forEach((c) => {
    const name = c.split('=')[0].trim();
    if (name)
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
  });
}

// Records the Leave Page events the page tracker dispatches until stop() is called.
function collectLeavePages() {
  const events: CustomEvent[] = [];
  const onPage = (e: Event) => {
    const detail = (e as CustomEvent).detail;
    if (detail?.eventName === 'Leave Page') events.push(e as CustomEvent);
  };
  document.addEventListener('intempt:page', onPage);
  return {
    events,
    stop: () => document.removeEventListener('intempt:page', onPage),
  };
}

// Expires the cookie only; the in-memory mirror keeps the id, as after the browser drops it.
function expireCookieOnly(name: string) {
  document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
};

let started: CustomEvent[];
const onSession = (e: Event) => started.push(e as CustomEvent);

beforeEach(() => {
  clearCookies();
  removeCookie('intempt_session', window.location.hostname);
  removeCookie('page_session');
  started = [];
  document.addEventListener('intempt:session', onSession);
});

afterEach(() => {
  document.removeEventListener('intempt:session', onSession);
  clearCookies();
});

describe('Leave Page with the session cookie gone (ROW-112)', () => {
  it('S1: a Leave Page between forget() and a View Page opens no session, and the next View Page gets its own Session start', async () => {
    const tracker = new SessionTrackerModule();
    tracker.touch('View Page');
    const first = tracker.getLocalId();
    expect(first).not.toBe('');

    tracker.forget();
    tracker.touch('Leave Page');
    // Synchronous on purpose: the View Page follows in the same task, before any microtask.
    tracker.touch('View Page');
    await flush();

    expect(started).toHaveLength(2);
    expect(tracker.getLocalId()).not.toBe('');
    expect(tracker.getLocalId()).not.toBe(first);
  });

  it('S2: with the cookie expired and the mirror kept, a Leave Page does not replace the session; the next Click opens a new one', async () => {
    const tracker = new SessionTrackerModule();
    tracker.touch('View Page');
    await flush();
    const kept = tracker.getLocalId();

    expireCookieOnly('intempt_session');
    tracker.touch('Leave Page');
    await flush();
    expect(getCookie('intempt_session')).toBeNull();
    expect(tracker.getLocalId()).toBe(kept);

    tracker.touch('Click');
    await flush();
    expect(started).toHaveLength(2);
    expect(tracker.getLocalId()).not.toBe(kept);
  });

  it('S3: a Leave Page first, with no session anywhere, writes no session cookie and opens no session', async () => {
    const tracker = new SessionTrackerModule();
    tracker.touch('Leave Page');
    await flush();

    expect(started).toHaveLength(0);
    expect(getCookie('intempt_session')).toBeNull();
    expect(tracker.getLocalId()).toBe('');
  });

  it('S4: a corrupt page cookie with no mirror does not throw on end(); the Leave Page goes out with an empty page id', () => {
    const page = new PageTrackerModule();
    const leaves = collectLeavePages();
    try {
      page.start();
      removeCookie('page_session');
      document.cookie = 'page_session={not json; path=/';

      expect(() => page.end()).not.toThrow();
      expect(leaves.events).toHaveLength(1);
      expect(leaves.events[0]!.detail.pageId).toBe('');
    } finally {
      leaves.stop();
      removeCookie('page_session');
    }
  });

  it('S5: after forget() the Leave Page has an empty page id, and end() writes no page cookie', () => {
    const page = new PageTrackerModule();
    const leaves = collectLeavePages();
    try {
      page.start();
      page.forget();
      page.end();

      expect(leaves.events).toHaveLength(1);
      expect(leaves.events[0]!.detail.pageId).toBe('');
      expect(getCookie('page_session')).toBeNull();
    } finally {
      leaves.stop();
      removeCookie('page_session');
    }
  });
});
