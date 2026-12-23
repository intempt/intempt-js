import { localStorageCache } from '../../../shared/storageHandler.ts';
import { createLogger } from '../../../shared/logger/logger.ts';

const log = createLogger('ProductDetection');

/** The key `recommendation()` reads the product id from. */
const PRODUCT_ID_KEY = 'productId';

/** The delay the choose-web call used before it read the page; kept so the timing does not move. */
const READ_DELAY_MS = 320;

function readAfterDelay(read: () => string | undefined): Promise<string | undefined> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(read()), READ_DELAY_MS);
  });
}

function readShopifyProductId(): string | undefined {
  const meta = window.meta ?? window.Shopify?.meta;

  if (!meta) return undefined;
  if (meta.page?.pageType !== 'product') return undefined;
  return meta.product?.id?.toString();
}

function readMagentoProductId(): string | undefined {
  if (!document.body.classList.contains('catalog-product-view')) return undefined;

  return (
    document
      .querySelector('[data-product-id]')
      ?.getAttribute('data-product-id') ||
    document.querySelector('[product-id]')?.getAttribute('product-id') ||
    undefined
  );
}

/**
 * Keeps `localStorage.productId` in step with the page the visitor is on. Stored when the page
 * is a product page, removed otherwise, so a previous product is never sent again. No request.
 * The caller applies the opted-in gate.
 */
export async function storeProductId(config: {
  shopify: boolean;
  magento: boolean;
}): Promise<void> {
  try {
    let productId: string | undefined;
    if (config.shopify) {
      productId = await readAfterDelay(readShopifyProductId);
    } else if (config.magento) {
      productId = await readAfterDelay(readMagentoProductId);
    }

    if (productId) {
      localStorageCache.set(PRODUCT_ID_KEY, productId);
    } else {
      localStorageCache.remove(PRODUCT_ID_KEY);
    }
  } catch (error) {
    log.error('product detection failed', error);
  }
}
