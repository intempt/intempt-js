import {
  EXPOSURE_EVENT,
  listen,
  type ExposureDetail,
} from '../../../shared/events.ts';
import { createLogger } from '../../../shared/logger/logger.ts';
import { extractProductId } from '../../../shared/productPage.ts';
import { detectDevice } from '../../../shared/shared.utils.ts';
import type { Store } from '../../../shared/store.ts';

const log = createLogger('ModificationBridge');

/** The tracker owns the visitor ids; modification reads them from the shared store (C-6.1). */
export function publishIds(
  store: Store,
  ids: { profileId?: string; sessionId?: string },
  userId?: string,
): void {
  if (!ids.profileId || !ids.sessionId) return;
  const prev = store.get('ids');
  const nextUser = userId ?? prev?.userId;
  if (
    prev &&
    prev.profileId === ids.profileId &&
    prev.sessionId === ids.sessionId &&
    prev.userId === nextUser
  ) {
    return;
  }
  store.set('ids', {
    profileId: ids.profileId,
    sessionId: ids.sessionId,
    ...(nextUser ? { userId: nextUser } : {}),
  });
}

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
  return listen<ExposureDetail>(EXPOSURE_EVENT, (detail) => {
    if (!deps.isOptedIn()) return;
    const ids = deps.store.get('ids');
    const session = deps.store.get('session');
    if (!ids || !session) {
      log.warn(
        `no handshake yet; exposure for ${detail.experienceId} not sent`,
      );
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
      device: detectDevice().toUpperCase(),
    };
    const variationId = detail.flag ? Number(detail.flag.variationId) : NaN;
    if (detail.flag && !Number.isFinite(variationId)) {
      log.warn(
        `flag ${detail.flag.key} has a non-numeric variationId; not sent`,
      );
      return;
    }
    const body = detail.flag
      ? { ...common, key: detail.flag.key, variationId }
      : {
          ...common,
          timestamp: (deps.now ?? Date.now)(),
          experienceId: detail.experienceId,
          variantId:
            detail.variantKey === null ? null : (detail.variantId ?? null),
          variantKey: detail.variantKey,
        };
    const route = detail.flag ? 'flags/expose' : 'optimization/expose';
    void doFetch(
      `${deps.api}/${deps.organization}/projects/${deps.project}/${route}`,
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
