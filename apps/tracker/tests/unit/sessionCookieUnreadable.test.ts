import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionTrackerModule } from '../../src/intemptJs/modules/autoTracker/modules/sessionTracker/sessionTracker.module.ts';

/**
 * ROW-106 — the browser refuses the session cookie (document.cookie reads back empty).
 * The in-memory mirror is then the only copy of the id: one session must last as long as
 * the page, with one Session start when it opens. A Leave Page after logOut mints an id with
 * no Session start; the next interaction must not reuse that id.
 */
function clearCookies() {
  document.cookie.split(';').forEach((c) => {
    const name = c.split('=')[0].trim();
    if (name)
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
  });
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 20));
};

let started: CustomEvent[];
const onSession = (e: Event) => started.push(e as CustomEvent);

beforeEach(() => {
  clearCookies();
  started = [];
  document.addEventListener('intempt:session', onSession);
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => '',
    set: () => {},
  });
});

afterEach(() => {
  document.removeEventListener('intempt:session', onSession);
  // Drop the own-property override so the jsdom accessor shows through again.
  delete (document as unknown as { cookie?: string }).cookie;
  clearCookies();
});

describe('session with the cookie refused (ROW-106)', () => {
  it('T1: Page view, Click and Leave Page keep one session and one id', async () => {
    const tracker = new SessionTrackerModule();
    tracker.touch('Page view');
    await flush();
    const id = tracker.getLocalId();
    expect(id).not.toBe('');

    tracker.touch('Click');
    await flush();
    expect(tracker.getLocalId()).toBe(id);

    tracker.touch('Leave Page');
    await flush();
    expect(tracker.getLocalId()).toBe(id);

    expect(started).toHaveLength(1);
  });

  it('T2: logOut, then an interaction opens a new session with its Session start', async () => {
    const tracker = new SessionTrackerModule();
    tracker.touch('Page view');
    await flush();
    const first = tracker.getLocalId();

    tracker.touch('Log Out');
    tracker.forget();
    await flush();

    tracker.touch('Click');
    await flush();

    expect(started).toHaveLength(2);
    expect(tracker.getLocalId()).not.toBe('');
    expect(tracker.getLocalId()).not.toBe(first);
    expect((started[1]!.detail as { type: string }).type).toBe('sessionStart');
  });

  it('T3: logOut, Leave Page, then Page view opens a session with its Session start', async () => {
    const tracker = new SessionTrackerModule();
    tracker.touch('Page view');
    await flush();
    const first = tracker.getLocalId();

    tracker.forget();
    tracker.touch('Leave Page');
    await flush();

    tracker.touch('Page view');
    await flush();

    expect(started).toHaveLength(2);
    expect(tracker.getLocalId()).not.toBe(first);
  });

  describe.each<[string, ('I' | 'L' | 'O' | 'N')[], number[]]>([
    // [order of interaction I, Leave Page L, logOut O, then next interaction N,
    //  cumulative Session start count after the load, then after each step]
    ['I L O N', ['I', 'L', 'O', 'N'], [1, 1, 1, 1, 2]],
    ['I O L N', ['I', 'O', 'L', 'N'], [1, 1, 1, 1, 2]],
    ['L I O N', ['L', 'I', 'O', 'N'], [1, 1, 1, 1, 2]],
    ['L O I N', ['L', 'O', 'I', 'N'], [1, 1, 1, 2, 2]],
    ['O I L N', ['O', 'I', 'L', 'N'], [1, 1, 2, 2, 2]],
    ['O L I N', ['O', 'L', 'I', 'N'], [1, 1, 1, 2, 2]],
  ])('order %s', (_order, steps, expected) => {
    it('matches the expected Session start count after every step', async () => {
      const tracker = new SessionTrackerModule();
      const counts: number[] = [];

      tracker.touch('Page view');
      await flush();
      const loadId = tracker.getLocalId();
      expect(loadId).not.toBe('');
      counts.push(started.length);

      for (const step of steps) {
        if (step === 'I') tracker.touch('Click');
        if (step === 'L') tracker.touch('Leave Page');
        if (step === 'O') {
          tracker.touch('Log Out');
          tracker.forget();
        }
        if (step === 'N') tracker.touch('Click');
        await flush();
        counts.push(started.length);
      }

      expect(counts).toEqual(expected);
      expect(tracker.getLocalId()).not.toBe('');
      expect(tracker.getLocalId()).not.toBe(loadId);
    });
  });
});
