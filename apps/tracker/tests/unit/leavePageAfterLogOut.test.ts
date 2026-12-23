import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';
import { removeCookie } from '../../src/shared/storageHandler.ts';

/**
 * ROW-112 — a log-out followed by a page change. The Leave Page of the page that was open
 * goes out with the ids the log-out carried (kept in memory only, for that one event); the
 * next event opens a new session with its Session start and a new visitor id.
 *
 * Runs against one real `IntemptJs` with `fetch` stubbed. One instance per file: each
 * AutoTracker's page tracker keeps its window listeners, so a second instance would send
 * the old page's Leave Page too.
 */

const CONFIG = {
  token: 'abcdefghjkmnpqrstvwxyz01',
  shopify: false,
  magento: false,
};

const QUEUE_KEY = '__intempt_queue___';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Ids = {
  name: string;
  sessionId: string;
  profileId: string;
  pageId: string;
};

type WireEvent = {
  name: string;
  payload?: Partial<Pick<Ids, 'sessionId' | 'profileId' | 'pageId'>>[];
};

const ids = (e: Ids) => [e.sessionId, e.profileId, e.pageId];

let sdk: InstanceType<typeof IntemptJs>;
let seen: Ids[] = [];
let pages = 0;

// Model state for the current load(): ids announced by a Session start, the log-out ids
// the next Leave Page may still carry, and the log-out ids no later event may carry.
let announced = new Set<string>();
let departed: Ids | null = null;
let forbidden = new Set<string>();
let logOuts: Ids[] = [];

const onEvent = (e: Event) => {
  const { event } = (e as CustomEvent<{ event: WireEvent }>).detail;
  const p = event.payload?.[0] ?? {};
  seen.push({
    name: event.name,
    sessionId: p.sessionId ?? '',
    profileId: p.profileId ?? '',
    pageId: p.pageId ?? '',
  });
};

function clearVisitor() {
  for (const cookie of document.cookie.split(';')) {
    const name = cookie.split('=')[0]!.trim();
    if (name)
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
  }
  removeCookie('intempt_session', window.location.hostname);
  removeCookie('page_session');
  removeCookie('profileId');
}

// The in-memory mirror keeps its id: this is what the page has after the browser drops a cookie.
function expireCookieOnly(name: string) {
  document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
}

function refuseCookies() {
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => '',
    set: () => {},
  });
}

function allowCookies() {
  delete (document as unknown as { cookie?: string }).cookie;
}

const act = {
  C: () => {
    sdk.track({ eventTitle: 'Click', data: {} });
  },
  O: () => {
    sdk.logOut();
  },
  Q: () => {
    sdk.logOut();
  },
  L: () => {
    pages += 1;
    window.history.pushState({}, '', `/row112/${pages}`);
  },
  I: () => {
    expireCookieOnly('intempt_session');
    expireCookieOnly('page_session');
  },
  X: () => {
    sdk.optOut();
    sdk.optIn();
  },
};

type Step = keyof typeof act;

function forbid(e: Ids) {
  for (const id of ids(e)) if (id) forbidden.add(id);
}

/**
 * Opens a page with a session and a visitor, and resets the model. The cookies and the
 * mirror are cleared first so this page's View Page is the one that opens the session.
 */
function load(): Ids {
  clearVisitor();
  seen = [];
  pages += 1;
  window.history.pushState({}, '', `/row112/${pages}`);
  const view = seen.find((e) => e.name === 'View Page');
  expect(view).toBeDefined();
  expect(view!.sessionId).not.toBe('');
  announced = new Set(
    seen.filter((e) => e.name === 'Session start').map((e) => e.sessionId),
  );
  expect(announced.has(view!.sessionId)).toBe(true);

  departed = null;
  forbidden = new Set();
  logOuts = [];
  seen = [];
  return view!;
}

/**
 * Runs the steps in one task (no await between them) and checks the rules after each step.
 * Returns every event the steps sent.
 */
function run(steps: readonly Step[], checkSessions = true): Ids[] {
  const out: Ids[] = [];
  for (const step of steps) {
    const from = seen.length;
    act[step]();
    const fresh = seen.slice(from);
    out.push(...fresh);

    for (const e of fresh) {
      if (e.name === 'Session start') announced.add(e.sessionId);
    }

    let consumed: Ids | undefined;
    if (step === 'O' || step === 'Q') {
      const logOut = fresh.find((e) => e.name === 'Log Out');
      expect(logOut).toBeDefined();
      if (departed) forbid(departed);
      departed = logOut!;
      logOuts.push(logOut!);
    } else if (step === 'L') {
      if (departed) {
        const leave = fresh.find((e) => e.name === 'Leave Page');
        expect(leave).toBeDefined();
        expect(ids(leave!)).toEqual(ids(departed));
        consumed = leave;
        forbid(departed);
        departed = null;
      }
    } else if (step !== 'I') {
      if (departed) {
        forbid(departed);
        departed = null;
      }
    }

    for (const e of fresh) {
      if (checkSessions && e.sessionId) {
        expect(announced.has(e.sessionId)).toBe(true);
      }
      if (e === consumed) continue;
      for (const id of ids(e)) {
        if (id) expect(forbidden.has(id)).toBe(false);
      }
    }
  }
  return out;
}

/** The log-out ids must not be left in a cookie or in storage (the delivery queue excepted). */
function expectNoLogOutIdsStored() {
  const stored = [
    document.cookie,
    ...Object.keys(localStorage)
      .filter((key) => key !== QUEUE_KEY)
      .map((key) => localStorage.getItem(key) ?? ''),
  ].join('\n');
  for (const e of logOuts) {
    for (const id of ids(e)) {
      if (id) expect(stored.includes(id)).toBe(false);
    }
  }
}

function permutations<T>(xs: readonly T[]): T[][] {
  if (xs.length <= 1) return [xs.slice()];
  return xs.flatMap((x, i) =>
    permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]),
  );
}

beforeAll(async () => {
  window.history.replaceState({}, '', 'http://localhost:3000/a');
  vi.stubGlobal('fetch', async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({}),
  }));
  document.addEventListener('intempt:event', onEvent);
  sdk = new IntemptJs({ ...CONFIG });
  await sleep(100);
});

afterAll(() => {
  document.removeEventListener('intempt:event', onEvent);
  vi.unstubAllGlobals();
});

describe('log-out then page change (ROW-112)', () => {
  it('A1: the Leave Page after a log-out carries the log-out ids; the next View Page opens a session with its Session start', () => {
    const view = load();
    const out = run(['C', 'O', 'L']);

    const logOut = out.find((e) => e.name === 'Log Out')!;
    const leave = out.find((e) => e.name === 'Leave Page')!;
    expect(ids(leave)).toEqual(ids(logOut));
    expect(leave.sessionId).toBe(view.sessionId);

    const next = out.filter((e) => e.name === 'View Page').slice(-1)[0]!;
    expect(next.sessionId).not.toBe(view.sessionId);
    expect(next.profileId).not.toBe(view.profileId);
    expect(
      out.some(
        (e) => e.name === 'Session start' && e.sessionId === next.sessionId,
      ),
    ).toBe(true);
  });

  it('A3: a log-out, optOut and optIn, then a page change: no later event carries the old ids', () => {
    const view = load();
    const out = run(['C', 'O', 'X', 'L']);

    const logOut = out.find((e) => e.name === 'Log Out')!;
    const old = new Set([...ids(view), ...ids(logOut)].filter(Boolean));
    const after = out.slice(out.indexOf(logOut) + 1);
    for (const e of after) {
      for (const id of ids(e)) if (id) expect(old.has(id)).toBe(false);
    }
  });

  it('A5: idle, a log-out and a page change in one task: the View Page goes out with a Session start for its new session', () => {
    load();
    const out = run(['I', 'O', 'L']);

    const next = out.filter((e) => e.name === 'View Page').slice(-1)[0]!;
    expect(next.sessionId).not.toBe('');
    expect(
      out.some(
        (e) => e.name === 'Session start' && e.sessionId === next.sessionId,
      ),
    ).toBe(true);
  });

  it('A6: a session another tab writes after a log-out does not take the old ids; a page change after a click carries none of them', () => {
    const view = load();
    const first = run(['C', 'O']);
    const logOut = first.find((e) => e.name === 'Log Out')!;

    document.cookie = `intempt_session=${encodeURIComponent(JSON.stringify({ id: 'other-tab-session' }))}; path=/`;
    const out = run(['C', 'L'], false);

    expect(out.find((e) => e.name === 'Leave Page')).toBeDefined();
    const old = new Set([...ids(view), ...ids(logOut)].filter(Boolean));
    for (const e of out) {
      for (const id of ids(e)) if (id) expect(old.has(id)).toBe(false);
    }
  });

  describe('cookies refused (ROW-106 harness)', () => {
    beforeEach(refuseCookies);
    afterEach(allowCookies);

    it('A4: a log-out then a page change: the Leave Page carries the log-out ids; one Session start for the new session', () => {
      const view = load();
      const out = run(['O', 'L']);

      const logOut = out.find((e) => e.name === 'Log Out')!;
      const leave = out.find((e) => e.name === 'Leave Page')!;
      expect(ids(leave)).toEqual(ids(logOut));
      expect(leave.sessionId).toBe(view.sessionId);

      const starts = out.filter((e) => e.name === 'Session start');
      expect(starts).toHaveLength(1);
      const next = out.filter((e) => e.name === 'View Page').slice(-1)[0]!;
      expect(next.sessionId).not.toBe(view.sessionId);
      expect(starts[0]!.sessionId).toBe(next.sessionId);
    });
  });

  describe.each([
    ['cookies on', false],
    ['cookies refused', true],
  ])('every order of the five steps, %s', (_, refused) => {
    beforeEach(() => {
      if (refused) refuseCookies();
    });
    afterEach(() => {
      if (refused) allowCookies();
    });

    // C click, O log out, Q log out again, L page change, I idle 30 min.
    const STEPS: Step[] = ['C', 'O', 'Q', 'L', 'I'];
    for (const order of permutations(STEPS)) {
      it(`order ${order.join(' ')}`, () => {
        load();
        run(order);
        expectNoLogOutIdsStored();
      });
    }
  });
});
