import type { Store } from './shared/store.ts';
import {
  extractProductId,
  pendingProductSelector,
  type PageLocation,
} from './shared/productPage.ts';

export interface ProductIdDeps {
  loc?: () => PageLocation;
  doc?: () => Pick<Document, 'querySelector'>;
}

export interface ProductIdSource {
  get(): string | null;
  subscribe(cb: (id: string | null) => void): () => void;
}

export interface ProductIdHandle extends ProductIdSource {
  stop(): void;
}

/** A selector id still missing after this long is left alone: the last id stays and nothing re-handshakes. */
const SELECTOR_WAIT_MS = 2_000;

/**
 * The product on this page, held in this page's memory and never in the store. The store is shared
 * across tabs: another tab's product written there would re-handshake this page onto the wrong product.
 * Re-read on every navigation and when the patterns arrive.
 */
export function trackProductId(
  store: Store,
  deps: ProductIdDeps = {},
): ProductIdHandle {
  const loc = deps.loc ?? (() => window.location);
  const doc = deps.doc ?? (() => document);
  let current: string | null = null;
  let cancelWait: (() => void) | null = null;
  const listeners = new Set<(id: string | null) => void>();

  const publish = (id: string | null): void => {
    if (id === current) return;
    current = id;
    for (const cb of [...listeners]) cb(id);
  };

  const update = (): void => {
    cancelWait?.();
    cancelWait = null;
    const patterns = store.get('pagePatterns') ?? [];
    if (!patterns.length) return publish(null);
    const id = extractProductId(patterns, loc(), doc());
    if (id) return publish(id);
    if (pendingProductSelector(patterns, loc(), doc())) {
      cancelWait = awaitSelector(
        () => !pendingProductSelector(patterns, loc(), doc()),
        update,
      );
      return;
    }
    publish(null);
  };

  update();
  const offPatterns = store.subscribe('pagePatterns', update);
  if (typeof window !== 'undefined') {
    window.addEventListener('locationchange', update);
  }
  return {
    get: () => current,
    subscribe(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    stop() {
      cancelWait?.();
      cancelWait = null;
      offPatterns();
      if (typeof window !== 'undefined') {
        window.removeEventListener('locationchange', update);
      }
      listeners.clear();
    },
  };
}

/**
 * Runs `onReady` once `isReady` holds, checked on each DOM change, so an SPA page that has not
 * rendered its product element yet is read after it settles. Returns the cancel.
 */
function awaitSelector(
  isReady: () => boolean,
  onReady: () => void,
): () => void {
  if (
    typeof MutationObserver === 'undefined' ||
    typeof document === 'undefined'
  ) {
    return () => {};
  }
  let done = false;
  const finish = (ready: boolean): void => {
    if (done) return;
    done = true;
    observer.disconnect();
    clearTimeout(timer);
    if (ready) onReady();
  };
  const observer = new MutationObserver(() => {
    if (isReady()) finish(true);
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
  const timer = setTimeout(() => finish(false), SELECTOR_WAIT_MS);
  return () => finish(false);
}
