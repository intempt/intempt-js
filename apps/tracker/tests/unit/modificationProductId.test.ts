import { describe, expect, it } from 'vitest';
import { trackProductId } from '../../src/modification/productId.ts';
import { createStore } from '../../src/modification/shared/store.ts';

const PRODUCT = {
  pattern: '^/p/[^/]+$',
  kind: 'product' as const,
  idFrom: 'path:id',
};

describe('trackProductId (plan 236: the product on the page, kept current)', () => {
  it('stores the product id of the page from the stored patterns', () => {
    const store = createStore();
    store.set('pagePatterns', [PRODUCT]);
    const stop = trackProductId(store, {
      loc: () => ({ pathname: '/p/42', search: '' }),
      doc: () => ({ querySelector: () => null }),
    });
    expect(store.get('productId')).toBe('42');
    stop();
  });

  it('stores null on a page with no product, and again when the patterns arrive later', () => {
    const store = createStore();
    const stop = trackProductId(store, {
      loc: () => ({ pathname: '/p/7', search: '' }),
      doc: () => ({ querySelector: () => null }),
    });
    expect(store.get('productId')).toBeNull();
    store.set('pagePatterns', [PRODUCT]);
    expect(store.get('productId')).toBe('7');
    stop();
  });

  it('re-reads the page on navigation and stops listening after stop', () => {
    const store = createStore();
    store.set('pagePatterns', [PRODUCT]);
    let here = { pathname: '/p/1', search: '' };
    const stop = trackProductId(store, {
      loc: () => here,
      doc: () => ({ querySelector: () => null }),
    });
    here = { pathname: '/p/2', search: '' };
    window.dispatchEvent(new Event('locationchange'));
    expect(store.get('productId')).toBe('2');
    stop();
    here = { pathname: '/p/3', search: '' };
    window.dispatchEvent(new Event('locationchange'));
    expect(store.get('productId')).toBe('2');
  });
});
