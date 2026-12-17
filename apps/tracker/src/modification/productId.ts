import type { Store } from './shared/store.ts';
import { extractProductId, type PageLocation } from './shared/productPage.ts';

export interface ProductIdDeps {
  loc?: () => PageLocation;
  doc?: () => Pick<Document, 'querySelector'>;
}

/**
 * Keeps `productId` in the store at the product on this page. Re-read on every navigation and when the
 * patterns arrive, so the stream can re-handshake when the product changes. Returns the stop function.
 */
export function trackProductId(
  store: Store,
  deps: ProductIdDeps = {},
): () => void {
  const loc = deps.loc ?? (() => window.location);
  const doc = deps.doc ?? (() => document);
  const update = (): void => {
    const patterns = store.get('pagePatterns') ?? [];
    const id = patterns.length
      ? extractProductId(patterns, loc(), doc())
      : null;
    if (store.get('productId') !== id) store.set('productId', id);
  };
  update();
  const offPatterns = store.subscribe('pagePatterns', update);
  if (typeof window !== 'undefined') {
    window.addEventListener('locationchange', update);
  }
  return () => {
    offPatterns();
    if (typeof window !== 'undefined') {
      window.removeEventListener('locationchange', update);
    }
  };
}
