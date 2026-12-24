import { createLogger } from '../shared/logger/logger.ts';
import type { Store } from './shared/store.ts';
import type { Assignment, HandshakeResponse } from './assignments.ts';
import { handshake, waitForIds, type HandshakeDeps } from './handshake.ts';
import {
  hasListedExperience,
  hasListedFlag,
  hasRuntimePayload,
  reconcile,
} from './targetingRuntime.ts';
import type { ProductIdSource } from './productId.ts';
import {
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

const POLL_MS = 60_000;
const EXPIRY_SKEW_MS = 30_000;
const STATE_CLOCK_SKEW_MS = 30_000;
export const AUTH_FRESH_MS = 30_000;
export const AUTH_BACKOFF_START_MS = 5_000;
export const AUTH_BACKOFF_MAX_MS = 300_000;
export const AUTH_STRIKE_LIMIT = 3;
export const WS_RETRY_START_MS = 5_000;
export const WS_RETRY_MAX_MS = 300_000;
const WS_BURST_MS = 5_000;
// Only a socket up this long resets the WS retry step and the auth strikes. A bare ack must
// not: an ack -> terminal close loop would otherwise restart at 0-5 s on every handshake.
export const WS_RETRY_STABLE_MS = WS_RETRY_START_MS * 12;

/**
 * The gateway passes audience-service's `expiresAt` through as epoch SECONDS (string or number);
 * an ISO string is still accepted. Anything else is NaN, which falls back to the poll interval.
 */
function expiryMs(expiresAt: string | number): number {
  const v = String(expiresAt).trim();
  return /^\d+$/.test(v) ? Number(v) * 1000 : Date.parse(v);
}

interface PushData {
  arms?: Assignment[];
  assignments?: Assignment[];
  flags?: object;
}

type PushSlot = 'state' | 'flags';

/** Whether the loaded config already lists everything the push names. */
function allListed(store: Store, data: PushData): boolean {
  return (
    hasRuntimePayload(store) &&
    (data.arms ?? data.assignments ?? []).every((a) =>
      hasListedExperience(store, a.experienceId),
    ) &&
    Object.keys(data.flags ?? {}).every((k) => hasListedFlag(store, k))
  );
}

export interface SessionDeps extends HandshakeDeps {
  /** The handshake posts profile, session and user ids, so it waits for the tracker's opt-in. */
  isOptedIn?: () => boolean;
  makeSocket?: SocketFactory;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  /** The page's product (productId.ts): held in this page's memory, never in the shared store. */
  productId?: ProductIdSource;
  random?: () => number;
  tabLeader?: TabLeaderFactory;
  /** Refetch the CDN payload on a live change signal (plan 402 rule/targeting/body edits). */
  refreshConfig?: () => void | Promise<void>;
  /** Test seam: the default listens to the window's `online` event. */
  subscribeOnline?: (cb: () => void) => () => void;
}

export interface SessionHandle {
  stop(): void;
}

type SessionToken = { token: string; expiresAt: string | number };

// Without a window (node, SSR) there is no network event: the poll remains the only retry.
const listenOnline = (cb: () => void): (() => void) => {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('online', cb);
  return () => window.removeEventListener('online', cb);
};

/**
 * Handshake, then the stream. A 401, an error or the token's expiry closes the stream and
 * handshakes again; while the handshake itself fails the SDK polls it every minute (C-5.3
 * "falls back to polling"). A bot answer (no token) ends the loop: nothing to refresh.
 */
export function startSession(deps: SessionDeps): SessionHandle {
  const makeSocket: SocketFactory =
    deps.makeSocket ??
    ((url: string) => new WebSocket(url) as unknown as ClientSocket);
  const setT = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearT =
    deps.clearTimer ??
    ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  const now = () => deps.now?.() ?? Date.now();
  const random = deps.random ?? (() => Math.random());
  let stopped = false;
  let timer: unknown = null;
  let timerMs: number | null = null;
  let ws: CentrifugoClient | null = null;
  let session: SessionToken | null = null;
  let handshaken = false;
  let mintedAt: number | null = null;
  let authStrikes = 0;
  let wsRetryAttempt = 0;
  let wsUpSince: number | null = null;
  let refused = false;
  let socketProfileId: string | null = null;
  // Each cycle takes a generation; a cycle superseded by a product change drops its answer.
  let generation = 0;
  // The identity the last handshake was sent for, set on send rather than on accept: an ids write
  // that keeps it (a sessionId change, the logOut write without userId) needs no new answer.
  let sent: { profileId: string; userId?: string } | null = null;
  let requestedProductId: string | null = null;
  const killedIds = new Set<string>();
  const cursor: StateCursor = { lastTs: null };
  const tab = (deps.tabLeader ?? createTabLeader)({
    clientToken: deps.clientToken,
  });
  const publish = tab.publish;
  let role: TabRole = 'standalone';
  let refreshingConfig = false;
  let refreshConfigQueued = false;

  const requestConfigRefresh = () => {
    const refresh = deps.refreshConfig;
    if (!refresh || stopped) return;
    if (refreshingConfig) {
      refreshConfigQueued = true;
      return;
    }
    refreshingConfig = true;
    let result: void | Promise<void>;
    try {
      result = refresh();
    } catch (error) {
      refreshingConfig = false;
      log.warn('config refresh failed', error);
      return;
    }
    void Promise.resolve(result)
      .catch((error) => log.warn('config refresh failed', error))
      .finally(() => {
        refreshingConfig = false;
        if (refreshConfigQueued && !stopped) {
          refreshConfigQueued = false;
          requestConfigRefresh();
        }
      });
  };

  // The connect burst of the page's first transport only repeats what the config fetch just read.
  let burstSource: object | null = null;
  let burstUntil = 0;
  const burstSeen = new Set<PushSlot>();
  const claimBurst = (source: object, forMs: number) => {
    if (burstSource) return;
    burstSource = source;
    burstUntil = now() + forMs;
  };
  const onPush = (source: object | null, slot: PushSlot, data: PushData) => {
    if (source === burstSource && !burstSeen.has(slot) && now() <= burstUntil) {
      burstSeen.add(slot);
      if (allListed(deps.store, data)) return;
    }
    requestConfigRefresh();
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
      if ((ws && ws.connected) || (role === 'follower' && handshaken))
        void resync();
      else if (!ws) void cycle();
    }, ms);
  };

  // Runs before scheduleWsRetry on every terminal close, so the stable check lives here.
  const closeWs = () => {
    if (wsUpSince !== null && now() - wsUpSince >= WS_RETRY_STABLE_MS) {
      wsRetryAttempt = 0;
      authStrikes = 0;
    }
    wsUpSince = null;
    ws?.close();
    ws = null;
  };

  const clearKilled = (reconcileLive = false) => {
    const hadKilled = killedIds.size > 0;
    for (const id of killedIds) unsilenceExposure(id);
    killedIds.clear();
    if (reconcileLive && hadKilled) {
      // Plan 402 live: a fresh handshake/restore clears the kill override and immediately
      // reconciles the served arm/body on the open page (no navigation/promotion wait).
      reconcile(deps.store, now());
    }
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

  const onState = (
    type: string,
    payload: Record<string, unknown>,
    source: object | null = null,
  ) => {
    if (type !== 'state') return;
    publish({ kind: 'state', payload });
    applyState(deps.store, payload as StatePayload, now(), killedIds, cursor);
    onPush(source, 'state', payload as PushData);
  };

  const onSource = (type: string, payload: Record<string, unknown>) => {
    if (type !== 'kill' && type !== 'restore') return;
    const raw = payload.experienceIds;
    if (!Array.isArray(raw) || raw.length === 0) return;
    publish({ kind: 'source', type, payload });
    const ids = raw.map((id) => String(id));
    if (type === 'kill') applyKill(deps.store, ids, killedIds, now());
    else applyRestore(ids, killedIds);
    requestConfigRefresh();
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

  const openWs = (res: HandshakeResponse, profileId: string) => {
    const creds = res.stream!;
    const client = createCentrifugoClient({
      handlers: {
        onState: (type, payload) => onState(type, payload, client),
        onSource,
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
          // Past the limit the strikes stay up, so each further refusal grows the WS retry.
          if (authStrikes >= AUTH_STRIKE_LIMIT) {
            scheduleWsRetry();
            return;
          }
          schedule(authDelay(authStrikes - 1));
        },
        onConnectFailed: () => {
          if (stopped) return;
          closeWs();
          scheduleWsRetry();
        },
        onRefused: () => {
          if (stopped) return;
          closeWs();
          refused = true;
          if (session) scheduleExpiry(session);
        },
        onConnected: () => {
          if (stopped) return;
          wsUpSince = now();
          // The connect reply can replay the last state (centrifugoClient): only a state right after connect can be the burst.
          claimBurst(client, WS_BURST_MS);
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
    socketProfileId = profileId;
    client.connect(creds.url, creds.token, deps.clientToken);
    if (ws === client) scheduleExpiry(res);
  };

  const afterHandshake = (res: HandshakeResponse, profileId: string) => {
    handshaken = true;
    session = { token: res.token, expiresAt: res.expiresAt };
    mintedAt = now();
    noteHandshake();
    clearKilled(true);
    const follower = role === 'follower';
    if (!follower) publish({ kind: 'sync' });
    if (!res.stream) {
      closeWs();
      scheduleExpiry(res);
      return;
    }
    if (follower || refused) {
      scheduleExpiry(res);
      return;
    }
    if (ws && socketProfileId !== profileId) {
      closeWs();
      openWs(res, profileId);
      return;
    }
    if (ws) {
      ws.setStreamToken(res.stream.token);
      scheduleExpiry(res);
      return;
    }
    openWs(res, profileId);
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
    sent = ids;
    const result = await handshake(deps, ids, {
      // Plan 402: a reconnect/resync handshake updates the open page live (not next navigation).
      stage: false,
      productId: requestedProductId,
      killedIds,
      isCurrent: () => gen === generation,
    });
    if (stopped || gen !== generation || result.status === 'bot') return;
    if (result.status === 'failed') {
      closeWs();
      return schedule(POLL_MS);
    }
    afterHandshake(result.response, ids.profileId);
  };

  async function cycle(_opts: { productChange?: boolean } = {}): Promise<void> {
    const gen = ++generation;
    requestedProductId = deps.productId?.get() ?? null;
    closeWs();
    if (deps.isOptedIn && !deps.isOptedIn()) return schedule(POLL_MS);
    const ids = await waitForIds(deps.store);
    if (stopped || gen !== generation) return;
    if (!ids) return schedule(POLL_MS);
    // Plan 402: every handshake (including expiry, reconnect and product change) updates the open
    // page live; no staged-for-next-navigation handshake remains on this path.
    sent = ids;
    const result = await handshake(deps, ids, {
      stage: false,
      productId: requestedProductId,
      killedIds,
      isCurrent: () => gen === generation,
    });
    if (stopped || gen !== generation || result.status === 'bot') return;
    if (result.status === 'failed') return schedule(POLL_MS);
    afterHandshake(result.response, ids.profileId);
  }

  const offProduct = deps.productId?.subscribe((id) => {
    if (stopped || id === requestedProductId) return;
    clearScheduled();
    void cycle({ productChange: true });
  });

  // logOut drops the ids: close the old visitor's socket before it writes their answers back, and
  // handshake again once the next event publishes new ones.
  let forgotten = false;
  const offIds = deps.store.subscribe('ids', (ids) => {
    if (!ids) {
      forgotten = true;
      generation += 1;
      session = null;
      sent = null;
      clearScheduled();
      closeWs();
    } else if (forgotten) {
      forgotten = false;
      void cycle();
    } else if (
      sent &&
      (ids.profileId !== sent.profileId ||
        (ids.userId && ids.userId !== sent.userId))
    ) {
      // A new profile reopens the socket (cycle closes it); an identified user needs an answer for them.
      clearScheduled();
      session = null;
      void cycle();
    }
  });

  // The poll is 60 s: a handshake that failed while offline would wait that long, so the network
  // coming back retries now. The jitter keeps the tabs from handshaking together.
  const onOnline = () => {
    if (stopped || ws || (role === 'follower' && handshaken)) return;
    // Drops a cycle still in flight, which would otherwise replace this timer with POLL_MS.
    generation += 1;
    schedule(Math.floor(random() * WS_RETRY_START_MS));
  };
  const offOnline = (deps.subscribeOnline ?? listenOnline)(onOnline);

  const onRelay = (msg: RelayMessage) => {
    if (stopped || role !== 'follower') return;
    if (msg.kind === 'state') return onState('state', msg.payload);
    if (msg.kind === 'source') return onSource(msg.type, msg.payload);
    if (!msg.reply) {
      clearKilled();
      noteHandshake();
    }
  };
  tab.onMessage(onRelay);
  void tab.start().then((next) => {
    if (stopped) return;
    role = next;
    tab.onRole((r) => {
      if (stopped) return;
      role = r;
      if (r === 'follower') closeWs();
      if (r === 'leader') {
        // A promoted tab connects long after its config fetch: nothing it receives is initial.
        burstSource = tab;
        clearScheduled();
        closeWs();
        void resync();
      }
    });
    void cycle();
  });

  return {
    stop() {
      stopped = true;
      refreshConfigQueued = false;
      offProduct?.();
      offIds();
      offOnline();
      clearScheduled();
      closeWs();
      clearKilled();
      tab.stop();
    },
  };
}
