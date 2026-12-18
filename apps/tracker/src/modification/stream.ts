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
  let stopped = false;
  let timer: unknown = null;
  let stream: StreamLike | null = null;
  let ws: CentrifugoClient | null = null;
  let session: SessionToken | null = null;
  let handshaken = false;
  // Each cycle takes a generation; a cycle superseded by a product change drops its answer.
  let generation = 0;
  let requestedProductId: string | null = null;
  const killedIds = new Set<string>();
  const cursor: StateCursor = { lastTs: null };

  const schedule = (ms: number) => {
    if (stopped) return;
    // A stream error and the expiry both schedule a cycle; two live timers would handshake twice.
    if (timer !== null) clearT(timer);
    timer = setT(() => {
      timer = null;
      if (stopped) return;
      if (ws) void renewalCycle();
      else void cycle();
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
    const ts = payload.ts;
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return;
    if (cursor.lastTs !== null && ts <= cursor.lastTs) return;
    applyState(deps.store, payload as StatePayload, now(), killedIds, cursor);
  };

  const onProject = (type: string, payload: Record<string, unknown>) => {
    const raw = payload.experienceIds;
    if (!Array.isArray(raw) || raw.length === 0) return;
    const ids = raw.map((id) => String(id));
    if (type === 'kill') applyKill(deps.store, ids, killedIds, now());
    else if (type === 'restore') applyRestore(ids, killedIds);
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
          void cycle();
        },
        onConnectFailed: () => {
          if (stopped) return;
          closeWs();
          if (session) openSse(session);
          else schedule(POLL_MS);
        },
        onReconnect: () => {
          if (stopped) return;
          if (timer !== null) {
            clearT(timer);
            timer = null;
          }
          void resync();
        },
      },
      makeSocket,
      setTimer: setT,
      clearTimer: clearT,
      random: deps.random,
    });
    ws = client;
    client.connect(creds.url, creds.token);
    if (ws === client) scheduleExpiry(res);
  };

  const resync = async () => {
    const gen = generation;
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
    handshaken = true;
    const res = result.response;
    session = { token: res.token, expiresAt: res.expiresAt };
    noteHandshake();
    clearKilled();
    if (!ws) return;
    if (res.stream) {
      ws.connect(res.stream.url, res.stream.token);
      scheduleExpiry(res);
    } else {
      closeWs();
      openSse(session);
    }
  };

  const renewalCycle = async () => {
    if (stopped) return;
    if (!ws) {
      void cycle();
      return;
    }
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
    handshaken = true;
    const res = result.response;
    session = { token: res.token, expiresAt: res.expiresAt };
    noteHandshake();
    clearKilled();
    if (res.stream) {
      ws?.refresh(res.stream.token);
      scheduleExpiry(res);
    } else {
      closeWs();
      openSse(session);
    }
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
    handshaken = true;
    const res = result.response;
    session = { token: res.token, expiresAt: res.expiresAt };
    noteHandshake();
    clearKilled();
    if (res.stream) openWs(res);
    else openSse(res);
  }

  const offProduct = deps.productId?.subscribe((id) => {
    if (stopped || id === requestedProductId) return;
    if (timer !== null) {
      clearT(timer);
      timer = null;
    }
    void cycle({ productChange: true });
  });

  void cycle();
  return {
    stop() {
      stopped = true;
      offProduct?.();
      if (timer !== null) clearT(timer);
      timer = null;
      closeTransports();
      clearKilled();
    },
  };
}
