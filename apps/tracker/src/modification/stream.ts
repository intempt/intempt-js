import { createLogger } from '../shared/logger/logger.ts';
import type { Store } from './shared/store.ts';
import {
  applyFlags,
  replaceStagedAssignments,
  stageFrequency,
  stageSegments,
  type Assignment,
  type FrequencySeed,
} from './assignments.ts';
import { createFetchStream } from './fetchStream.ts';
import { handshake, waitForIds, type HandshakeDeps } from './handshake.ts';
import { hasHandshakeApplied } from './targetingRuntime.ts';
import type { ProductIdSource } from './productId.ts';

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

const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 60_000;

export interface SessionDeps extends HandshakeDeps {
  /** The handshake posts profile, session and user ids, so it waits for the tracker's opt-in. */
  isOptedIn?: () => boolean;
  makeStream?: StreamFactory;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  /** The page's product (productId.ts): held in this page's memory, never in the shared store. */
  productId?: ProductIdSource;
}

export interface SessionHandle {
  stop(): void;
}

/**
 * Handshake, then the stream. A 401, an error or the token's expiry closes the stream and
 * handshakes again; while the handshake itself fails the SDK polls it every minute (C-5.3
 * "falls back to polling"). A bot answer (no token) ends the loop: nothing to refresh.
 */
export function startSession(deps: SessionDeps): SessionHandle {
  const makeStream: StreamFactory =
    deps.makeStream ?? ((url, opts) => createFetchStream(url, opts));
  let backoff = BACKOFF_START_MS;
  const setT = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearT =
    deps.clearTimer ??
    ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  let stopped = false;
  let timer: unknown = null;
  let stream: StreamLike | null = null;
  let handshaken = false;
  // Each cycle takes a generation; a cycle superseded by a product change drops its answer.
  let generation = 0;
  let requestedProductId: string | null = null;

  const schedule = (ms: number) => {
    if (stopped) return;
    // A stream error and the expiry both schedule a cycle; two live timers would handshake twice.
    if (timer !== null) clearT(timer);
    timer = setT(() => void cycle(), ms);
  };

  const closeStream = () => {
    stream?.close();
    stream = null;
  };

  async function cycle(opts: { productChange?: boolean } = {}): Promise<void> {
    const gen = ++generation;
    requestedProductId = deps.productId?.get() ?? null;
    closeStream();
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
    });
    if (stopped || gen !== generation || result.status === 'bot') return;
    if (result.status === 'failed') return schedule(POLL_MS);
    handshaken = true;
    const res = result.response;
    try {
      // The token travels in headers, never in a URL (plan.md Decisions 8 Dec item 87a).
      stream = makeStream(`${deps.api}/stream`, {
        headers: {
          Authorization: `Source ${deps.clientToken}`,
          'X-Intempt-Session': res.token,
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
    const left = expiryMs(res.expiresAt) - (deps.now?.() ?? Date.now());
    schedule(
      Number.isFinite(left) ? Math.max(left - EXPIRY_SKEW_MS, 1000) : POLL_MS,
    );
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
      closeStream();
    },
  };
}
