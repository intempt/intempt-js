import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoTrackerModule } from '../../src/intemptJs/modules/autoTracker/autoTracker.module.ts';
import { ProductModel } from '../../src/intemptJs/models/product.model.ts';
import {
  IntemptEventListenerName,
  IntemptEventName,
} from '../../src/intemptJs/types/constants.types.ts';

/**
 * §3i / O18 step 3b: Shopify auto-tracked product items are tagged so the
 * step-4 gate can count them from event data. Coded productView and productAdd
 * items stay untagged, so their payload is unchanged.
 */

type Proto = { _onTrackData: (event: unknown) => void };

let tracker: AutoTrackerModule | undefined;

afterEach(() => {
  tracker?.dispose();
  tracker = undefined;
  delete (window as any).meta;
  vi.restoreAllMocks();
});

describe('product items trackedBy (O18 step 3b)', () => {
  it('a Shopify auto-tracked item carries trackedBy', () => {
    (window as any).meta = {
      page: { pageType: 'product' },
      product: { id: 4242 },
    };
    const proto = AutoTrackerModule.prototype;
    vi.spyOn(proto, 'isUserOptIn').mockReturnValue(true);
    vi.spyOn(proto, 'getProfileId').mockReturnValue('prof-1');
    vi.spyOn(proto, 'getSessionId').mockReturnValue('ses-1');
    vi.spyOn(proto, 'getPageId').mockReturnValue('page-1');
    vi.spyOn(proto as unknown as Proto, '_onTrackData').mockImplementation(
      () => {},
    );

    const seen: any[] = [];
    const listener = (event: Event) =>
      seen.push((event as CustomEvent).detail.event);
    document.addEventListener(IntemptEventListenerName.EVENT, listener);
    try {
      tracker = new AutoTrackerModule(
        { shopify: true } as any,
        'https://api.example.com',
      );
    } finally {
      document.removeEventListener(IntemptEventListenerName.EVENT, listener);
    }

    const productViewed = seen.find(
      (event) => event.name === IntemptEventName.PRODUCT_VIEW,
    );
    expect(productViewed).toBeDefined();
    expect(productViewed.payload[0].trackedBy).toBe('shopify-auto');
  });

  it('a coded productView or productAdd item carries no trackedBy', () => {
    const view = new ProductModel({
      eventTitle: IntemptEventName.PRODUCT_VIEW,
      products: [{ productId: '4242' } as any],
      profileId: 'prof-1',
      sessionId: 'ses-1',
      pageId: 'page-1',
    });
    const add = new ProductModel({
      eventTitle: IntemptEventName.PRODUCT_ADD,
      products: [{ productId: '4242', quantity: 1 } as any],
      profileId: 'prof-1',
      sessionId: 'ses-1',
      pageId: 'page-1',
    });

    expect(view.payload[0]).not.toHaveProperty('trackedBy');
    expect(add.payload[0]).not.toHaveProperty('trackedBy');
  });
});
