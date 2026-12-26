import {
  EXPOSURE_EVENT,
  OPT_OUT_EVENT,
  claimPendingExposures,
  listen,
  releasePendingClaim,
  type ExposureDetail,
} from './shared/events.ts';
import { createLogger } from '../shared/logger/logger.ts';
import { extractProductId } from './shared/productPage.ts';
import { modificationDevice } from './device.ts';
import type { Store } from './shared/store.ts';
import { getAssignment, stageAssignments } from './assignments.ts';

const log = createLogger('ModificationBridge');

export interface ExposureSenderDeps {
  store: Store;
  api: string;
  isOptedIn: () => boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * contracts.md C-5.4: posts the exposure that modification announced on `intempt:exposure`,
 * with the handshake's session token in `X-Intempt-Session`. No handshake yet, no exposure:
 * the server only accepts an arm it assigned. Returns the unsubscribe function.
 */
export function startExposureSender(deps: ExposureSenderDeps): () => void {
  const doFetch = deps.fetchImpl ?? fetch;
  const batcher = createShortBatcher(deps, doFetch);
  // A block released from stored answers can raise its exposure before this load's handshake has
  // stored the session; the server only accepts an arm it assigned, so hold it instead of
  // dropping it (CJS-EXPOSE2). Bounded so a visit that never handshakes cannot grow it.
  const held: ExposureDetail[] = [];
  const HELD_MAX = 50;
  // A session the previous view left behind would report against an old handshake, so wait for
  // one written by this load (own handshake, or the leader tab's). A reused or follower session
  // may never be rewritten: after the wait the stored one is used.
  let awaitingSession = true;
  const send = (detail: ExposureDetail): boolean => {
    const ids = deps.store.get('ids');
    const session = deps.store.get('session');
    if (!ids || !session) return false;
    if (awaitingSession && !deps.store.writtenThisLoad('session')) return false;
    batcher.add(detail, session.clientToken, session.token, ids);
    return true;
  };
  // A held arm the visitor no longer has is dropped: its block re-renders with the current arm and
  // exposes that one itself. Flags carry no arm.
  const armIsCurrent = (detail: ExposureDetail): boolean => {
    if (detail.kind === 'flag') return true;
    const current = getAssignment(deps.store, detail.experienceId);
    return (
      (detail.variantKey || null) === (current?.variantKey || null) &&
      (detail.variantId || null) === (current?.variantId || null)
    );
  };
  const drain = (): void => {
    if (held.length === 0 || !deps.isOptedIn()) return;
    while (held.length > 0) {
      const detail = held[0] as ExposureDetail;
      if (!armIsCurrent(detail)) {
        held.shift();
        continue;
      }
      if (!send(detail)) break;
      held.shift();
    }
  };
  // handshake.ts writes the session before the assignments, in one synchronous block: draining
  // on the session write would compare against the previous arm. Wait for that block to finish.
  let stopped = false;
  const stopSession = deps.store.subscribe('session', () =>
    queueMicrotask(() => {
      if (!stopped) drain();
    }),
  );
  const stopIds = deps.store.subscribe('ids', (ids) => {
    // logOut: what is held belongs to the old visitor.
    if (!ids) held.length = 0;
    drain();
  });
  const sessionWait = setTimeout(() => {
    awaitingSession = false;
    drain();
  }, SESSION_WAIT_MS);
  const onExposure = (detail: ExposureDetail): void => {
    if (!deps.isOptedIn()) return;
    if (send(detail)) return;
    if (held.length < HELD_MAX) held.push(detail);
    else
      log.warn(
        `no handshake yet; exposure for ${detail.kind === 'flag' ? detail.flagKey : detail.experienceId} not sent`,
      );
  };
  const stopListening = listen<ExposureDetail>(EXPOSURE_EVENT, onExposure);
  const stopOptOut = listen(OPT_OUT_EVENT, () => {
    held.length = 0;
    batcher.clear();
  });
  claimPendingExposures().forEach(onExposure);
  return () => {
    stopped = true;
    clearTimeout(sessionWait);
    releasePendingClaim();
    stopListening();
    stopOptOut();
    stopSession();
    stopIds();
    batcher.stop();
  };
}

/**
 * C-5.7 ARM RULE: when the server already holds a different arm for this visitor the item comes
 * back `deduped` with that arm, and the SDK adopts it. It is only stored (the same write a
 * stream push makes), so it shows from the next navigation and never swaps what is on screen.
 * `rejected` and `noop` items are dropped, not retried.
 */
function adoptStoredArms(
  store: Store,
  sent: Record<string, unknown>[],
  answer: unknown,
): void {
  const results = (answer as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return;
  const adopted = [];
  for (const r of results as {
    index?: number;
    status?: string;
    arm?: { variantId?: string | number | null; variantKey?: string | null };
  }[]) {
    if (r?.status !== 'deduped' || !r.arm || typeof r.index !== 'number')
      continue;
    const rawId = sent[r.index]?.experienceId;
    if (typeof rawId !== 'string' && typeof rawId !== 'number') continue;
    adopted.push({
      experienceId: String(rawId),
      variantId:
        r.arm.variantId === null || r.arm.variantId === undefined
          ? null
          : String(r.arm.variantId),
      variantKey: r.arm.variantKey ?? null,
      control: false,
      stored: true,
    });
  }
  if (adopted.length > 0) stageAssignments(store, adopted);
}

const SESSION_WAIT_MS = 5000;
const EXPOSE_BATCH_MAX = 100;
const EXPOSE_FLUSH_MS = 50;

type BatchIds = { profileId: string; sessionId: string; userId?: string };

/**
 * contracts.md C-5.7: a short source token posts exposures to `POST /v1/expose`, batched 1..100,
 * with `Authorization: Source <token>` and no org, project or source (the gateway resolves them).
 * Exposures raised within a few milliseconds of each other (several blocks on one page) share a
 * request; the page hiding flushes what is queued.
 */
function createShortBatcher(deps: ExposureSenderDeps, doFetch: typeof fetch) {
  const queue: Record<string, unknown>[] = [];
  let token = '';
  let sessionToken = '';
  let ids: BatchIds | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    while (queue.length > 0 && ids) {
      const exposures = queue.splice(0, EXPOSE_BATCH_MAX);
      const body = {
        identification: {
          profileId: ids.profileId,
          ...(ids.userId ? { userId: ids.userId } : {}),
        },
        sessionId: ids.sessionId,
        device: modificationDevice().toUpperCase(),
        clientTargeting: true,
        exposures,
      };
      void doFetch(`${deps.api}/expose`, {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Source ${token}`,
          'X-Intempt-Session': sessionToken,
        },
        body: JSON.stringify(body),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((answer: unknown) =>
          adoptStoredArms(deps.store, exposures, answer),
        )
        .catch((error: unknown) => log.warn('exposure not delivered', error));
    }
  };
  const onHide = (): void => flush();
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', onHide);
  }

  return {
    add(
      detail: ExposureDetail,
      clientToken: string,
      session: string,
      current: BatchIds,
    ): void {
      token = clientToken;
      sessionToken = session;
      ids = current;
      queue.push(
        detail.kind === 'flag'
          ? {
              key: detail.flagKey,
              variationId: detail.variationId,
              at: (deps.now ?? Date.now)(),
            }
          : {
              experienceId: detail.experienceId,
              variantId:
                detail.variantKey === null ? null : (detail.variantId ?? null),
              variantKey: detail.variantKey,
              at: (deps.now ?? Date.now)(),
            },
      );
      if (queue.length >= EXPOSE_BATCH_MAX) flush();
      else if (timer === null) timer = setTimeout(flush, EXPOSE_FLUSH_MS);
    },
    clear(): void {
      queue.length = 0;
    },
    stop(): void {
      flush();
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onHide);
      }
    },
  };
}

export interface ProductViewDeps {
  store: Store;
  /** Dispatches the tracker's existing product event (same path as the Shopify one). */
  emit: (productId: string) => void;
  loc?: () => { pathname: string; search: string };
  doc?: () => Pick<Document, 'querySelector'>;
}

/**
 * T6.9(a): `Product viewed` from the source's `pagePatterns` (C-7.1) when no platform
 * integration (Shopify) already sends it. Once per page view; patterns that arrive after the
 * page loaded still count for that page.
 */
export function createProductViewTracker(deps: ProductViewDeps) {
  let sentFor: string | null = null;
  const loc = deps.loc ?? (() => window.location);
  const doc = deps.doc ?? (() => document);

  const check = (): void => {
    const patterns = deps.store.get('pagePatterns');
    if (!patterns || patterns.length === 0) return;
    const here = loc();
    const key = `${here.pathname}${here.search}`;
    if (sentFor === key) return;
    const id = extractProductId(patterns, here, doc());
    if (!id) return;
    sentFor = key;
    deps.emit(id);
  };

  const off = deps.store.subscribe('pagePatterns', check);
  return {
    onPage: check,
    onNewPage: () => {
      sentFor = null;
      check();
    },
    dispose: off,
  };
}
