import { afterEach, describe, expect, it, vi } from 'vitest';
import { trackProductId } from '../../src/modification/productId.ts';
import { createStore } from '../../src/modification/shared/store.ts';

const PRODUCT = {
  pattern: '^/p/[^/]+$',
  kind: 'product' as const,
  idFrom: 'path:id',
};

const SELECTOR_PRODUCT = {
  pattern: '^/p/[^/]+$',
  kind: 'product' as const,
  idFrom: 'selector:[data-product-id]',
};

const noElement = { querySelector: (): Element | null => null };

function withElement(id: string) {
  return {
    querySelector: () =>
      ({ getAttribute: () => null, textContent: id }) as unknown as Element,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('trackProductId (plan 236: the product on the page, kept current)', () => {
  it('reads the product id of the page from the stored patterns', () => {
    const store = createStore();
    store.set('pagePatterns', [PRODUCT]);
    const handle = trackProductId(store, {
      loc: () => ({ pathname: '/p/42', search: '' }),
      doc: () => noElement,
    });
    expect(handle.get()).toBe('42');
    handle.stop();
  });

  it('reads null on a page with no product, and the id once the patterns arrive', () => {
    const store = createStore();
    const handle = trackProductId(store, {
      loc: () => ({ pathname: '/p/7', search: '' }),
      doc: () => noElement,
    });
    expect(handle.get()).toBeNull();
    store.set('pagePatterns', [PRODUCT]);
    expect(handle.get()).toBe('7');
    handle.stop();
  });

  it('re-reads the page on navigation, notifies subscribers, and stops listening after stop', () => {
    const store = createStore();
    store.set('pagePatterns', [PRODUCT]);
    let here = { pathname: '/p/1', search: '' };
    const handle = trackProductId(store, {
      loc: () => here,
      doc: () => noElement,
    });
    const seen: Array<string | null> = [];
    handle.subscribe((id) => seen.push(id));
    here = { pathname: '/p/2', search: '' };
    window.dispatchEvent(new Event('locationchange'));
    expect(handle.get()).toBe('2');
    expect(seen).toEqual(['2']);
    handle.stop();
    here = { pathname: '/p/3', search: '' };
    window.dispatchEvent(new Event('locationchange'));
    expect(handle.get()).toBe('2');
  });

  it('keeps the id in this page: another tab writing productId to the shared storage changes nothing here', () => {
    const store = createStore();
    store.set('pagePatterns', [PRODUCT]);
    const handle = trackProductId(store, {
      loc: () => ({ pathname: '/p/42', search: '' }),
      doc: () => noElement,
    });
    const seen: Array<string | null> = [];
    handle.subscribe((id) => seen.push(id));
    const key = 'intempt:v1:productId';
    const value = JSON.stringify('99');
    window.localStorage.setItem(key, value);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }));
    expect(handle.get()).toBe('42');
    expect(seen).toEqual([]);
    handle.stop();
  });

  it('reads a selector id as soon as the element is in the DOM', async () => {
    const store = createStore();
    store.set('pagePatterns', [SELECTOR_PRODUCT]);
    let present = false;
    const doc = {
      querySelector: () =>
        present
          ? ({
              getAttribute: () => null,
              textContent: '55',
            } as unknown as Element)
          : null,
    };
    const handle = trackProductId(store, {
      loc: () => ({ pathname: '/p/55', search: '' }),
      doc: () => doc,
    });
    expect(handle.get()).toBeNull();
    present = true;
    const node = document.createElement('div');
    document.body.appendChild(node);
    await new Promise((r) => setTimeout(r, 0));
    expect(handle.get()).toBe('55');
    node.remove();
    handle.stop();
  });

  it('a selector id still missing after 2 s changes nothing: no notification, the last id stays', async () => {
    vi.useFakeTimers();
    const store = createStore();
    store.set('pagePatterns', [SELECTOR_PRODUCT]);
    let here = { pathname: '/p/1', search: '' };
    let doc: Pick<Document, 'querySelector'> = withElement('1');
    const handle = trackProductId(store, {
      loc: () => here,
      doc: () => doc,
    });
    expect(handle.get()).toBe('1');
    const seen: Array<string | null> = [];
    handle.subscribe((id) => seen.push(id));
    here = { pathname: '/p/2', search: '' };
    doc = noElement;
    window.dispatchEvent(new Event('locationchange'));
    vi.advanceTimersByTime(2_000);
    expect(handle.get()).toBe('1');
    expect(seen).toEqual([]);
    handle.stop();
  });
});
