/**
 * Public typings of the `intemptjs/choose` subpath: experiences (blocks, variants, flags) for
 * apps that install `intemptjs`. Hand-written, like `index.d.ts`.
 */
export interface ChooseOptions {
  /** The source's short client token; the same one passed to `init` from `intemptjs`. */
  token: string;
  /** Set on Shopify pages, whose platform integration already sends `Product viewed`. */
  shopify?: boolean;
}

/** Resolves once experiences are wired. Never throws into the host page. */
export function init(options: ChooseOptions): Promise<void>;
