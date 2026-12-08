import { createLogger } from '../shared/logger/logger.ts';
import type { Store } from './shared/store.ts';
import {
  applySegments,
  mergeAssignments,
  type Assignment,
} from './assignments.ts';
import { isShortToken } from './shared/sourceAuth.ts';
import { handshake, waitForIds, type HandshakeDeps } from './handshake.ts';

const log = createLogger('Stream');

export interface StreamLike {
  readyState: number;
  close(): void;
  addEventListener(type: string, cb: (e: MessageEvent) => void): void;
  onerror: ((e: Event) => void) | null;
}

export type StreamFactory = (url: string) => StreamLike;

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
    const d = parse<{ segments?: number[]; arms?: Assignment[] }>(e);
    if (!d) return;
    if (Array.isArray(d.segments)) applySegments(store, d.segments, now());
    if (Array.isArray(d.arms)) mergeAssignments(store, d.arms, now());
  });
  stream.addEventListener('assignments', (e) => {
    const d = parse<{ assignments?: Assignment[] }>(e);
    if (d && Array.isArray(d.assignments)) {
      mergeAssignments(store, d.assignments, now());
    }
  });
}

/**
 * The one place the stream URL is decided. A short token has none: a browser EventSource cannot
 * send `Authorization: Source` and how it authenticates `/v1/stream` is an open decision (plan.md,
 * decision 5), so the session just re-handshakes at token expiry until that lands.
 */
function streamUrl(deps: HandshakeDeps, sessionToken: string): string | null {
  if (isShortToken(deps.clientToken)) return null;
  return `${deps.api}/${deps.organization}/projects/${deps.project}/experiences/stream?token=${encodeURIComponent(sessionToken)}`;
}

export interface SessionDeps extends HandshakeDeps {
  /** The handshake posts profile, session and user ids, so it waits for the tracker's opt-in. */
  isOptedIn?: () => boolean;
  makeStream?: StreamFactory;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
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
  const makeStream =
    deps.makeStream ?? ((url) => new EventSource(url) as unknown as StreamLike);
  const setT = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearT =
    deps.clearTimer ??
    ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  let stopped = false;
  let timer: unknown = null;
  let stream: StreamLike | null = null;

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

  async function cycle(): Promise<void> {
    closeStream();
    if (deps.isOptedIn && !deps.isOptedIn()) return schedule(POLL_MS);
    const ids = await waitForIds(deps.store);
    if (stopped) return;
    if (!ids) return schedule(POLL_MS);
    const result = await handshake(deps, ids);
    if (stopped || result.status === 'bot') return;
    if (result.status === 'failed') return schedule(POLL_MS);
    const res = result.response;
    const url = streamUrl(deps, res.token);
    if (url !== null) {
      try {
        stream = makeStream(url);
      } catch (error) {
        log.warn('stream unavailable; polling', error);
        return schedule(POLL_MS);
      }
      attachStream(stream, deps.store, deps.now);
      const current = stream;
      current.onerror = () => {
        if (current.readyState === CLOSED) {
          closeStream();
          schedule(POLL_MS);
        }
      };
    }
    const left = Date.parse(res.expiresAt) - (deps.now?.() ?? Date.now());
    schedule(
      Number.isFinite(left) ? Math.max(left - EXPIRY_SKEW_MS, 1000) : POLL_MS,
    );
  }

  void cycle();
  return {
    stop() {
      stopped = true;
      if (timer !== null) clearT(timer);
      closeStream();
    },
  };
}
