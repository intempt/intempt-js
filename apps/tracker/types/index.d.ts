/**
 * Public typings of the `intemptjs` npm entry (`init({ token, ...options })`).
 * Hand-written: declaration emit of the whole `src/` graph needs TypeScript >= 5.7 for the
 * `.ts` import extensions this repo uses, and the repo is on 5.4. The instance surface below is
 * the documented core; params are loose until the emit can be generated.
 */
export interface TrackerOptions {
  /** The source's short client token, as in `cdn.intempt.com/v1/<token>`. */
  token: string;
  shopify?: boolean;
  magento?: boolean;
  ignoreDnt?: boolean;
  piiScrubbing?: boolean | Record<string, unknown>;
  autocapture?: boolean | string | string[];
  useIpAddressForGeolocation?: boolean;
  apiHost?: string;
  allowBots?: boolean;
}

export interface IntemptInstance {
  optIn(): void;
  optOut(): void;
  isOptedIn(): boolean;
  getIds(): { profileId: string; sessionId: string };
  identify(params: Record<string, unknown>): void;
  track(params: Record<string, unknown>): boolean;
  record(params: Record<string, unknown>): boolean;
  consent(params: Record<string, unknown>): void;
  /** The shop's products; null without consent and on any failure. See USAGE.md, section 7. */
  search(
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null>;
  logOut(): void;
}

/** Returns null on the server, on a crawler page and when another tracker owns the page. */
export function init(options: TrackerOptions): IntemptInstance | null;
