import { createLogger } from '../shared/logger/logger.ts';
import type { Store } from './shared/store.ts';
import {
  applyFlags,
  replaceStagedAssignments,
  stageFrequency,
  stageSegments,
  type Assignment,
  type FrequencySeed,
  type HandshakeResponse,
} from './assignments.ts';
import { createFetchStream } from './fetchStream.ts';
import { handshake, waitForIds, type HandshakeDeps } from './handshake.ts';
import { hasHandshakeApplied } from './targetingRuntime.ts';
import type { ProductIdSource } from './productId.ts';
import {
  BACKOFF_MAX_MS,
  BACKOFF_START_MS,
  createCentrifugoClient,
  type ClientSocket,
  type CentrifugoClient,
  type SocketFactory,
} from './centrifugoClient.ts';
import {
  applyKill,
  applyRestore,
  applyState,
  type StateCursor,
  type StatePayload,
} from './streamState.ts';
import { unsilenceExposure } from './exposure.ts';
import {
  createTabLeader,
  type RelayMessage,
  type TabLeaderFactory,
  type TabRole,
} from './tabLeader.ts';

const log = createLogger('Stream');

export interface StreamLike {
  readyState: number;
  close(): void;
  addEventListener(type: string, cb: (e: MessageEvent) => void): void;
  onerror: ((e: Event) => void) | null;
}

export type StreamFactory = (
  url: string,
  opts: { headers: Record<string, string> },
) => StreamLike;

const CLOSED = 2;
const POLL_MS = 60_000;
const EXPIRY_SKEW_MS = 30_000;
const STATE_CLOCK_SKEW_MS = 30_000;
export const AUTH_FRESH_MS = 30_000;
export const AUTH_BACKOFF_START_MS = 5_000;
export const AUTH_BACKOFF_MAX_MS = 300_000;
export const AUTH_STRIKE_LIMIT = 3;
export const WS_RETRY_START_MS = 5_000;
export const WS_RETRY_MAX_MS = 300_000;

function parse<T>(e: MessageEvent): T | null {
  try {
    return JSON.parse(String(e.data)) as T;
  } catch {
    return null;
  }
}

/** contracts.md C-5.3 events. `arms` is read as the C-5.2 assignment shape (Lane 5 assumption). */
export function attachStream(
  stream: StreamLike,
  store: Store,
  now: () => number = Date.now,
): void {
  stream.addEventListener('segments', (e) => {
    const d = parse<{
      segments?: number[];
      arms?: Assignment[];
      frequency?: FrequencySeed[];
    }>(e);
    if (!d) return;
    if (Array.isArray(d.segments)) stageSegments(store, d.segments, now());
    if (Array.isArray(d.arms)) replaceStagedAssignments(store, d.arms, now());
    if (Array.isArray(d.frequency)) stageFrequency(store, d.frequency);
  });
  stream.addEventListener('flags', (e) => {
    const d = parse<{ flags?: Parameters<typeof applyFlags>[1] }>(e);
    if (d && d.flags && typeof d.flags === 'object') applyFlags(store, d.flags);
  });
  stream.addEventListener('assignments', (e) => {
    const d = parse<{
      assignments?: Assignment[];
      frequency?: FrequencySeed[];
    }>(e);
    if (!d) return;
    if (Array.isArray(d.assignments)) {
      replaceStagedAssignments(store, d.assignments, now());
    }
    if (Array.isArray(d.frequency)) stageFrequency(store, d.frequency);
  });
}

/**
 * The gateway passes audience-service's `expiresAt` through as epoch SECONDS (string or number);
 * an ISO string is still accepted. Anything else is NaN, which falls back to the poll interval.
 */
function expiryMs(expiresAt: string | number): number {
  const v = String(expiresAt).trim();
  return /^\d+$/.test(v) ? Number(v) * 1000 : Date.parse(v);
}

export interface SessionDeps extends HandshakeDeps {
  /** The handshake posts profile, session and user ids, so it waits for the tracker's opt-in. */
  isOptedIn?: () => boolean;
  makeStream?: StreamFactory;
  makeSocket?: SocketFactory;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  /** The page's product (productId.ts): held in this page's memory, never in the shared store. */
  productId?: ProductIdSource;
  random?: () => number;
  tabLeader?: TabLeaderFactory;
}

export interface SessionHandle {
  stop(): void;
}

type SessionToken = { token: string; expiresAt: string | number };

/**
 * Handshake, then the stream. A 401, an error or the token's expiry closes the stream and
 * handshakes again; while the handshake itself fails the SDK polls it every minute (C-5.3
 * "falls back to polling"). A bot answer (no token) ends the loop: nothing to refresh.
 */
export function startSession(deps: SessionDeps): SessionHandle {
  const makeStream: StreamFactory =
    deps.makeStream ?? ((url, opts) => createFetchStream(url, opts));
  const makeSocket: SocketFactory =
    deps.makeSocket ??
    ((url: string) => new WebSocket(url) as unknown as ClientSocket);
  let backoff = BACKOFF_START_MS;
  const setT = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearT =
    deps.clearTimer ??
    ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  const now = () => deps.now?.() ?? Date.now();
  const random = deps.random ?? (() => Math.random());
  let stopped = false;
  let timer: unknown = null;
  let timerMs: number | null = null;
  let stream: StreamLike | null = null;
  let ws: CentrifugoClient | null = null;
  let session: SessionToken | null = null;
  let handshaken = false;
  let mintedAt: number | null = null;
  let authStrikes = 0;
  let wsRetryAttempt = 0;
  // Each cycle takes a generation; a cycle superseded by a product change drops its answer.
  let generation = 0;
  let requestedProductId: string | null = null;
  const killedIds = new Set<string>();
  const cursor: StateCursor = { lastTs: null };
  const tab = (deps.tabLeader ?? createTabLeader)({
    clientToken: deps.clientToken,
  });
  let role: TabRole = 'standalone';
  let tabStarted = false;
  let sseNotified = false;
  let leaderSse = false;

  const publish = (msg: RelayMessage) => {
    if (role !== 'follower') tab.publish(msg);
  };

  const announceFallback = () => {
    if (role === 'follower' || sseNotified) return;
    sseNotified = true;
    tab.publish({ kind: 'fallback' });
  };

  const clearScheduled = () => {
    if (timer !== null) clearT(timer);
    timer = null;
    timerMs = null;
  };

  const schedule = (ms: number) => {
    if (stopped) return;
    // A stream error and the expiry both schedule a cycle; two live timers would handshake twice.
    if (timer !== null) clearT(timer);
    timerMs = ms;
    timer = setT(() => {
      timer = null;
      timerMs = null;
      if (stopped) return;
      if (ws) {
        if (ws.connected) void resync();
      } else if (role === 'follower' && handshaken && session) {
        void resync();
      } else void cycle();
    }, ms);
  };

  const closeStream = () => {
    stream?.close();
    stream = null;
  };

  const closeWs = () => {
    ws?.close();
    ws = null;
  };

  const closeTransports = () => {
    closeStream();
    closeWs();
  };

  const clearKilled = () => {
    for (const id of killedIds) unsilenceExposure(id);
    killedIds.clear();
  };

  const noteHandshake = () => {
    cursor.lastTs = Math.max(
      cursor.lastTs ?? -Infinity,
      now() - STATE_CLOCK_SKEW_MS - 1,
    );
  };

  const scheduleExpiry = (cur: { expiresAt: string | number }) => {
    const left = expiryMs(cur.expiresAt) - now();
    schedule(
      Number.isFinite(left) ? Math.max(left - EXPIRY_SKEW_MS, 1000) : POLL_MS,
    );
  };

  const openSse = (cur: SessionToken) => {
    try {
      // The token travels in headers, never in a URL (plan.md Decisions 8 Dec item 87a).
      stream = makeStream(`${deps.api}/stream`, {
        headers: {
          Authorization: `Source ${deps.clientToken}`,
          'X-Intempt-Session': cur.token,
        },
      });
    } catch (error) {
      log.warn('stream unavailable; polling', error);
      return schedule(POLL_MS);
    }
    attachStream(stream, deps.store, deps.now);
    const current = stream;
    for (const type of ['segments', 'assignments']) {
      current.addEventListener(type, () => {
        backoff = BACKOFF_START_MS;
      });
    }
    current.onerror = () => {
      if (current.readyState !== CLOSED) return;
      closeStream();
      schedule(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      return;
    };
    scheduleExpiry(cur);
  };

  const onState = (type: string, payload: Record<string, unknown>) => {
    if (type !== 'state') return;
    publish({ kind: 'state', payload });
    applyState(deps.store, payload as StatePayload, now(), killedIds, cursor);
  };

  const onProject = (type: string, payload: Record<string, unknown>) => {
    if (type !== 'kill' && type !== 'restore') return;
    const raw = payload.experienceIds;
    if (!Array.isArray(raw) || raw.length === 0) return;
    publish({ kind: 'project', type, payload });
    const ids = raw.map((id) => String(id));
    if (type === 'kill') applyKill(deps.store, ids, killedIds, now());
    else applyRestore(ids, killedIds);
  };

  const authDelay = (attemptIndex: number) => {
    const cap = Math.min(
      AUTH_BACKOFF_MAX_MS,
      AUTH_BACKOFF_START_MS * 2 ** attemptIndex,
    );
    return Math.floor(random() * cap);
  };

  const scheduleWsRetry = () => {
    if (stopped) return;
    const cap = Math.min(
      WS_RETRY_MAX_MS,
      WS_RETRY_START_MS * 2 ** wsRetryAttempt,
    );
    const delay = Math.floor(random() * cap);
    if (timer === null || timerMs === null || delay < timerMs) {
      wsRetryAttempt += 1;
      schedule(delay);
    }
  };

  const fallbackToSse = (retryWs: boolean) => {
    closeWs();
    if (session) {
      closeStream();
      openSse(session);
    } else schedule(POLL_MS);
    if (retryWs) scheduleWsRetry();
    announceFallback();
  };

  const openWs = (res: HandshakeResponse) => {
    const creds = res.stream!;
    const client = createCentrifugoClient({
      handlers: {
        onState,
        onProject,
        onAuthError: () => {
          if (stopped) return;
          closeWs();
          const fresh = mintedAt !== null && now() - mintedAt < AUTH_FRESH_MS;
          if (!fresh) {
            authStrikes = 0;
            clearScheduled();
            void resync();
            return;
          }
          authStrikes += 1;
          if (authStrikes >= AUTH_STRIKE_LIMIT) {
            authStrikes = 0;
            fallbackToSse(true);
            return;
          }
          schedule(authDelay(authStrikes - 1));
        },
        onConnectFailed: (retryWs: boolean) => {
          if (stopped) return;
          fallbackToSse(retryWs);
        },
        onConnected: () => {
          if (stopped) return;
          authStrikes = 0;
          wsRetryAttempt = 0;
          if (timer === null && session && ws?.connected) {
            scheduleExpiry(session);
          }
        },
        onReconnect: () => {
          if (stopped) return;
          clearScheduled();
          void resync();
        },
      },
      makeSocket,
      setTimer: setT,
      clearTimer: clearT,
      random: deps.random,
      now,
    });
    ws = client;
    client.connect(creds.url, creds.token);
    if (ws === client) scheduleExpiry(res);
  };

  const afterHandshake = (res: HandshakeResponse) => {
    handshaken = true;
    session = { token: res.token, expiresAt: res.expiresAt };
    mintedAt = now();
    noteHandshake();
    clearKilled();
    if (res.stream) {
      if (role === 'follower') {
        if (leaderSse) {
          if (!stream) openSse(session);
          scheduleExpiry(res);
        } else {
          closeStream();
          scheduleExpiry(res);
        }
        return;
      }
      if (ws) {
        ws.refresh(res.stream.token);
        scheduleExpiry(res);
      } else openWs(res);
      sseNotified = false;
      tab.publish({ kind: 'sync', mode: 'ws' });
    } else {
      closeWs();
      closeStream();
      openSse(session);
      if (role !== 'follower') {
        tab.publish({ kind: 'sync', mode: 'sse' });
        announceFallback();
      }
    }
  };

  const resync = async () => {
    const gen = ++generation;
    requestedProductId = deps.productId?.get() ?? null;
    const ids = await waitForIds(deps.store);
    if (stopped || gen !== generation) return;
    if (!ids) {
      closeWs();
      return schedule(POLL_MS);
    }
    const result = await handshake(deps, ids, {
      stage: true,
      productId: requestedProductId,
      killedIds,
    });
    if (stopped || gen !== generation || result.status === 'bot') return;
    if (result.status === 'failed') {
      closeWs();
      return schedule(POLL_MS);
    }
    afterHandshake(result.response);
  };

  async function cycle(opts: { productChange?: boolean } = {}): Promise<void> {
    const gen = ++generation;
    requestedProductId = deps.productId?.get() ?? null;
    closeTransports();
    if (deps.isOptedIn && !deps.isOptedIn()) return schedule(POLL_MS);
    const ids = await waitForIds(deps.store);
    if (stopped || gen !== generation) return;
    if (!ids) return schedule(POLL_MS);
    // A product change is a new page, so its answer applies now; a staged one would wait for the next navigation.
    const stage =
      !opts.productChange && (handshaken || hasHandshakeApplied(deps.store));
    const result = await handshake(deps, ids, {
      stage,
      productId: requestedProductId,
      killedIds,
    });
    if (stopped || gen !== generation || result.status === 'bot') return;
    if (result.status === 'failed') return schedule(POLL_MS);
    afterHandshake(result.response);
  }

  const offProduct = deps.productId?.subscribe((id) => {
    if (stopped || id === requestedProductId) return;
    clearScheduled();
    void cycle({ productChange: true });
  });

  const onRelay = (msg: RelayMessage) => {
    if (stopped || role !== 'follower') return;
    if (msg.kind === 'state') {
      onState('state', msg.payload);
    } else if (msg.kind === 'project') {
      onProject(msg.type, msg.payload);
    } else if (msg.kind === 'sync') {
      clearKilled();
      noteHandshake();
      leaderSse = msg.mode === 'sse';
      if (msg.mode === 'ws') closeStream();
      else if (session && !stream) openSse(session);
    } else if (msg.kind === 'fallback') {
      leaderSse = true;
      if (session && !stream) openSse(session);
    }
  };
  const offMessage = tab.onMessage(onRelay);
  const offRole = tab.onRole((next) => {
    if (stopped || next === role) return;
    role = next;
    if (next === 'leader' && tabStarted) {
      clearScheduled();
      closeTransports();
      leaderSse = false;
      void resync();
    }
  });
  const bootstrap = async () => {
    role = await tab.start();
    if (stopped) return;
    tabStarted = true;
    await cycle();
  };
  void bootstrap();

  return {
    stop() {
      stopped = true;
      tabStarted = false;
      offProduct?.();
      clearScheduled();
      closeTransports();
      clearKilled();
      offMessage();
      offRole();
      tab.stop();
    },
  };
}
