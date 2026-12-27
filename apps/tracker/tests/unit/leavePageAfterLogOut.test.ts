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

/** False: the site sets no new title, so the View Page still waits when the next step runs. */
let titled = true;

/** Ends the wait for the title, as a site that sets it in the same task. */
function endTitleWait() {
  (
    sdk as unknown as {
      _autoTracker: { _pagesTrackerModule: { sendWaitingView(): void } };
    }
  )._autoTracker._pagesTrackerModule.sendWaitingView();
}

const act = {
  C: () => {
    sdk.track({ eventTitle: 'Click', data: { n: 1 } });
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
    if (titled) endTitleWait();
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
 * Opens a page with a session and a visitor, and resets the model. The cookies are cleared
 * first, then a Click opens the session: without it the previous page's Leave Page would open
 * one with no Session start, which is the ROW-112 behaviour and must not decide this setup.
 */
async function load(): Promise<Ids> {
  clearVisitor();
  seen = [];
  sdk.track({ eventTitle: 'Click', data: { n: 1 } });
  pages += 1;
  window.history.pushState({}, '', `/row112/${pages}`);
  endTitleWait();
  await sleep(0);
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
 * Runs each step in its own task: a macrotask after every step, as between two clicks.
 * Returns every event the steps sent.
 */
async function run(
  steps: readonly Step[],
  checkSessions = true,
): Promise<Ids[]> {
  const out: Ids[] = [];
  for (const step of steps) {
    out.push(...runTask([step], checkSessions));
    await sleep(0);
  }
  return out;
}

/**
 * Runs the steps in one task (no await between them) and checks the rules after each step.
 * Returns every event the steps sent.
 */
function runTask(steps: readonly Step[], checkSessions = true): Ids[] {
  const out: Ids[] = [];
  for (const step of steps) {
    const from = seen.length;
    act[step]();
    const fresh = seen.slice(from);
    out.push(...fresh);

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

    // In order: an event is checked against the Session starts that came before it.
    for (const e of fresh) {
      if (e.name === 'Session start') announced.add(e.sessionId);
      else if (checkSessions && e.sessionId) {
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

/**
 * The log-out ids must not be left in a cookie or in storage. Every delivery-queue key is
 * excepted: its sent-id record also holds old ids, and that record is not page state.
 */
function expectNoLogOutIdsStored() {
  const stored = [
    document.cookie,
    ...Object.keys(localStorage)
      .filter((key) => !key.startsWith(QUEUE_KEY))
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
  it('A1: the Leave Page after a log-out carries the log-out ids; the next View Page opens a session with its Session start', async () => {
    const view = await load();
    const out = await run(['C', 'O', 'L']);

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

  it('A3: a log-out, optOut and optIn, then a page change: no later event carries the old ids', async () => {
    const view = await load();
    const out = await run(['C', 'O', 'X', 'L']);

    const logOut = out.find((e) => e.name === 'Log Out')!;
    const old = new Set([...ids(view), ...ids(logOut)].filter(Boolean));
    const after = out.slice(out.indexOf(logOut) + 1);
    for (const e of after) {
      for (const id of ids(e)) if (id) expect(old.has(id)).toBe(false);
    }
  });

  it('A5: idle, a log-out and a page change in one task: the View Page goes out with a Session start for its new session', async () => {
    await load();
    await run(['I']);
    const out = runTask(['O', 'L']);

    const next = out.filter((e) => e.name === 'View Page').slice(-1)[0]!;
    expect(next.sessionId).not.toBe('');
    expect(
      out.some(
        (e) => e.name === 'Session start' && e.sessionId === next.sessionId,
      ),
    ).toBe(true);
  });

  it('A6: a session another tab writes after a log-out does not take the old ids; a page change after a click carries none of them', async () => {
    const view = await load();
    const first = await run(['C', 'O']);
    const logOut = first.find((e) => e.name === 'Log Out')!;

    document.cookie = `intempt_session=${encodeURIComponent(JSON.stringify({ id: 'other-tab-session' }))}; path=/`;
    const out = await run(['C', 'L'], false);

    expect(out.find((e) => e.name === 'Leave Page')).toBeDefined();
    const old = new Set([...ids(view), ...ids(logOut)].filter(Boolean));
    for (const e of out) {
      for (const id of ids(e)) if (id) expect(old.has(id)).toBe(false);
    }
  });

  describe('cookies refused (ROW-106 harness)', () => {
    beforeEach(refuseCookies);
    afterEach(allowCookies);

    it('A4: a log-out then a page change: the Leave Page carries the log-out ids; one Session start for the new session', async () => {
      const view = await load();
      const out = await run(['O', 'L']);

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
    ['cookies on', false, true],
    ['cookies refused', true, true],
    ['the view waits for its title', false, false],
    ['cookies refused, the view waits for its title', true, false],
  ])('every order of the five steps, %s', (_, refused, titleSet) => {
    beforeEach(() => {
      if (refused) refuseCookies();
      titled = titleSet;
    });
    afterEach(() => {
      if (refused) allowCookies();
      titled = true;
    });

    // C click, O log out, Q log out again, L page change, I idle 30 min. Every order holds both
    // log-outs: no generated order is without one (those cases are the tests above).
    const STEPS: Step[] = ['C', 'O', 'Q', 'L', 'I'];
    for (const order of permutations(STEPS)) {
      it(`order ${order.join(' ')}`, async () => {
        await load();
        const out = await run(order);
        expectNoLogOutIdsStored();
        const from = seen.length;
        endTitleWait();
        const views = [...out, ...seen.slice(from)].filter(
          (e) => e.name === 'View Page',
        );
        expect(views).toHaveLength(1);
        for (const id of ids(views[0]!)) expect(id).not.toBe('');
      });
    }
  });
});
