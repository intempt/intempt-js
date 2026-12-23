import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';

/**
 * INT-9178 / REVIEW-9178. The choose-web call used to write the product id that
 * `recommendation()` sends (`localStorage.productId`). The call is gone, so the detection
 * that fed it is kept on its own. These cases pin what the feed request carries.
 */

const BASE = {
  organization: 'acme',
  sourceId: 'src-1',
  project: 'proj-1',
  writeKey: 'user.pass',
  shopify: false,
  magento: false,
};

// The detection waits 320 ms before it reads the page.
const DETECTION_SETTLE_MS = 400;

const settle = () =>
  new Promise((resolve) => setTimeout(resolve, DETECTION_SETTLE_MS));

const feedBodies = (fetchSpy: ReturnType<typeof vi.fn>) =>
  fetchSpy.mock.calls
    .filter(([url]) => String(url).includes('/feeds/'))
    .map(([, init]) => JSON.parse((init as RequestInit).body as string));

const setShopifyMeta = (meta: unknown) => {
  (window as unknown as { meta?: unknown }).meta = meta;
};

const productPage = (id: number) => ({
  page: { pageType: 'product' },
  product: { id },
});

describe('product id for recommendation() (REVIEW-9178)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ items: [] }),
      text: async () => '',
    }));
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, 'meta');
    Reflect.deleteProperty(window, 'Shopify');
    document.body.className = '';
    document.body.innerHTML = '';
  });

  it('a fresh visitor on a Shopify product page sends the product id', async () => {
    setShopifyMeta(productPage(222));
    const sdk = new IntemptJs({ ...BASE, shopify: true });

    await settle();
    await sdk.recommendation({ id: 7, quantity: 3, fields: [] });

    expect(feedBodies(fetchSpy)[0]).toMatchObject({ productId: '222' });
    expect(localStorage.getItem('productId')).toBe('"222"');
  });

  it('reads the Shopify meta from window.Shopify when window.meta is absent', async () => {
    Object.defineProperty(window, 'Shopify', {
      configurable: true,
      value: { meta: productPage(333) },
    });
    const sdk = new IntemptJs({ ...BASE, shopify: true });

    await settle();
    await sdk.recommendation({ id: 7, quantity: 3, fields: [] });

    expect(feedBodies(fetchSpy)[0]).toMatchObject({ productId: '333' });
  });

  it('a stored id from an earlier product view is replaced by the current one', async () => {
    localStorage.setItem('productId', JSON.stringify('111'));
    setShopifyMeta(productPage(222));
    const sdk = new IntemptJs({ ...BASE, shopify: true });

    await settle();
    await sdk.recommendation({ id: 7, quantity: 3, fields: [] });

    expect(feedBodies(fetchSpy)[0]).toMatchObject({ productId: '222' });
    expect(localStorage.getItem('productId')).toBe('"222"');
  });

  it('a non-product page removes a stored id, so it is not sent again', async () => {
    localStorage.setItem('productId', JSON.stringify('111'));
    setShopifyMeta({ page: { pageType: 'collection' } });
    const sdk = new IntemptJs({ ...BASE, shopify: true });

    await settle();
    await sdk.recommendation({ id: 7, quantity: 3, fields: [] });

    expect(localStorage.getItem('productId')).toBeNull();
    expect(feedBodies(fetchSpy)[0]).not.toHaveProperty('productId');
  });

  it('a Magento product page sends the product id from data-product-id', async () => {
    document.body.classList.add('catalog-product-view');
    document.body.innerHTML = '<div data-product-id="444"></div>';
    const sdk = new IntemptJs({ ...BASE, magento: true });

    await settle();
    await sdk.recommendation({ id: 7, quantity: 3, fields: [] });

    expect(feedBodies(fetchSpy)[0]).toMatchObject({ productId: '444' });
  });

  it('a Magento page falls back to the product-id attribute', async () => {
    document.body.classList.add('catalog-product-view');
    document.body.innerHTML = '<div product-id="555"></div>';
    const sdk = new IntemptJs({ ...BASE, magento: true });

    await settle();
    await sdk.recommendation({ id: 7, quantity: 3, fields: [] });

    expect(feedBodies(fetchSpy)[0]).toMatchObject({ productId: '555' });
  });

  it('a Magento page that is not a product view removes a stored id', async () => {
    localStorage.setItem('productId', JSON.stringify('111'));
    document.body.innerHTML = '<div data-product-id="444"></div>';
    const sdk = new IntemptJs({ ...BASE, magento: true });

    await settle();
    await sdk.recommendation({ id: 7, quantity: 3, fields: [] });

    expect(localStorage.getItem('productId')).toBeNull();
    expect(feedBodies(fetchSpy)[0]).not.toHaveProperty('productId');
  });

  it('with neither Shopify nor Magento configured, a product page sets no id', async () => {
    setShopifyMeta(productPage(222));
    const sdk = new IntemptJs({ ...BASE });

    await settle();
    await sdk.recommendation({ id: 7, quantity: 3, fields: [] });

    expect(localStorage.getItem('productId')).toBeNull();
    expect(feedBodies(fetchSpy)[0]).not.toHaveProperty('productId');
  });

  it('an opted-out visitor gets no detection: a stored id is left as it was', async () => {
    new IntemptJs({ ...BASE }).optOut();
    localStorage.setItem('productId', JSON.stringify('111'));
    setShopifyMeta(productPage(222));
    const sdk = new IntemptJs({ ...BASE, shopify: true });

    expect(sdk.isUserOptIn()).toBe(false);
    await settle();

    expect(localStorage.getItem('productId')).toBe('"111"');
    expect(await sdk.recommendation({ id: 7, quantity: 3, fields: [] })).toBeNull();
    expect(feedBodies(fetchSpy)).toEqual([]);
  });
});
