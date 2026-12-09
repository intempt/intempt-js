import { createLogger } from '../shared/logger/logger.ts';
import type { Store } from './shared/store.ts';
import {
  applyFlags,
  applySegments,
  mergeAssignments,
  type Assignment,
} from './assignments.ts';
import { isShortToken } from './shared/sourceAuth.ts';
import { createFetchStream } from './fetchStream.ts';
import { handshake, waitForIds, type HandshakeDeps } from './handshake.ts';

const log = createLogger('Stream');

export interface StreamLike {
  readyState: number;
  close(): void;
  addEventListener(type: string, cb: (e: MessageEvent) => void): void;
  onerror: ((e: Event) => void) | null;
}

export type StreamFactory = (
  url: string,
  opts?: { headers: Record<string, string> },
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
    const d = parse<{ segments?: number[]; arms?: Assignment[] }>(e);
    if (!d) return;
    if (Array.isArray(d.segments)) applySegments(store, d.segments, now());
    if (Array.isArray(d.arms)) mergeAssignments(store, d.arms, now());
  });
  stream.addEventListener('flags', (e) => {
    const d = parse<{ flags?: Parameters<typeof applyFlags>[1] }>(e);
    if (d && d.flags && typeof d.flags === 'object') applyFlags(store, d.flags);
  });
  stream.addEventListener('assignments', (e) => {
    const d = parse<{ assignments?: Assignment[] }>(e);
    if (d && Array.isArray(d.assignments)) {
      mergeAssignments(store, d.assignments, now());
    }
  });
}

/**
 * The one place the stream URL is decided. A short token streams over `POST ${api}/stream` with
 * its credentials in headers (plan.md Decisions 8 Dec item 87a); a legacy token keeps the
 * EventSource URL with the session token in the query.
 */
function streamUrl(deps: HandshakeDeps, sessionToken: string): string {
  if (isShortToken(deps.clientToken)) return `${deps.api}/stream`;
  return `${deps.api}/${deps.organization}/projects/${deps.project}/experiences/stream?token=${encodeURIComponent(sessionToken)}`;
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
    deps.makeStream ??
    ((url, opts) =>
      opts
        ? createFetchStream(url, opts)
        : (new EventSource(url) as unknown as StreamLike));
  let backoff = BACKOFF_START_MS;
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
    const short = isShortToken(deps.clientToken);
    try {
      stream = short
        ? makeStream(url, {
            headers: {
              Authorization: `Source ${deps.clientToken}`,
              'X-Intempt-Session': res.token,
            },
          })
        : makeStream(url);
    } catch (error) {
      log.warn('stream unavailable; polling', error);
      return schedule(POLL_MS);
    }
    attachStream(stream, deps.store, deps.now);
    const current = stream;
    if (short) {
      for (const type of ['segments', 'assignments']) {
        current.addEventListener(type, () => {
          backoff = BACKOFF_START_MS;
        });
      }
    }
    current.onerror = () => {
      if (current.readyState !== CLOSED) return;
      closeStream();
      if (!short) return schedule(POLL_MS);
      schedule(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      return;
    };
    const left = expiryMs(res.expiresAt) - (deps.now?.() ?? Date.now());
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
