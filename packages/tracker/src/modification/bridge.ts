import {
  EXPOSURE_EVENT,
  listen,
  type ExposureDetail,
} from './shared/events.ts';
import { createLogger } from '../shared/logger/logger.ts';
import { extractProductId } from './shared/productPage.ts';
import { modificationDevice } from './device.ts';
import type { Store } from './shared/store.ts';
import { isShortToken } from './shared/sourceAuth.ts';
import { mergeAssignments } from './assignments.ts';

const log = createLogger('ModificationBridge');

export interface ExposureSenderDeps {
  store: Store;
  api: string;
  organization: string;
  project: string;
  sourceId: string;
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
  const stopListening = listen<ExposureDetail>(EXPOSURE_EVENT, (detail) => {
    if (!deps.isOptedIn()) return;
    if (detail.kind === 'flag') {
      const ids = deps.store.get('ids');
      const session = deps.store.get('session');
      // Flags are only exposed on the short-token route (C-5.7): the long route has no flag item.
      if (!ids || !session || !isShortToken(session.clientToken)) return;
      batcher.add(detail, session.clientToken, session.token, ids);
      return;
    }
    const ids = deps.store.get('ids');
    const session = deps.store.get('session');
    if (!ids || !session) {
      log.warn(
        `no handshake yet; exposure for ${detail.experienceId} not sent`,
      );
      return;
    }
    if (isShortToken(session.clientToken)) {
      batcher.add(detail, session.clientToken, session.token, ids);
      return;
    }
    const identification = {
      sourceId: deps.sourceId,
      profileId: ids.profileId,
      ...(ids.userId ? { userId: ids.userId } : {}),
    };
    const common = {
      identification,
      sessionId: ids.sessionId,
      device: modificationDevice().toUpperCase(),
    };
    const body = {
      ...common,
      timestamp: (deps.now ?? Date.now)(),
      experienceId: detail.experienceId,
      variantId: detail.variantKey === null ? null : (detail.variantId ?? null),
      variantKey: detail.variantKey,
    };
    void doFetch(
      `${deps.api}/${deps.organization}/projects/${deps.project}/optimization/expose`,
      {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Source ${session.clientToken}`,
          'X-Intempt-Session': session.token,
        },
        body: JSON.stringify(body),
      },
    ).catch((error: unknown) => log.warn('exposure not delivered', error));
  });
  return () => {
    stopListening();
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
    arm?: { variantId?: string; variantKey?: string };
  }[]) {
    if (r?.status !== 'deduped' || !r.arm || typeof r.index !== 'number')
      continue;
    const experienceId = sent[r.index]?.experienceId;
    if (typeof experienceId !== 'string') continue;
    adopted.push({
      experienceId,
      variantId: r.arm.variantId ?? null,
      variantKey: r.arm.variantKey ?? null,
      control: false,
      stored: true,
    });
  }
  if (adopted.length > 0) mergeAssignments(store, adopted);
}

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
