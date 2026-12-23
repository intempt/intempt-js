import { ProductModelPayload } from '../types/autoTracker.types.ts';
import { ModelProduct } from '../interfaces/baseModel.interface.ts';
import { IntemptIdsParams, ProductParams } from '../types/intemptJs.types.ts';
import { generateId, eventTimestamp } from '../../shared/shared.utils.ts';

export class ProductModel implements ModelProduct {
  readonly name: string = undefined!;
  readonly type = 'product';
  readonly payload: ProductModelPayload[] = [];

  constructor(
    params: {
      eventTitle: string;
      products: ProductParams[];
      trackedBy?: 'shopify-auto';
    } & IntemptIdsParams,
  ) {
    this.name = params.eventTitle;
    this.payload.push(
      ...params.products.map((product) => ({
        eventId: generateId('ev'),
        timestamp: eventTimestamp(),
        profileId: params.profileId!,
        sessionId: params.sessionId!,
        pageId: params.pageId!,
        data: product,
        // Only auto-tracked items carry the tag; coded items keep their payload unchanged.
        ...(params.trackedBy ? { trackedBy: params.trackedBy } : {}),
      })),
    );
  }

  get _name(): string {
    return this.name;
  }
}
