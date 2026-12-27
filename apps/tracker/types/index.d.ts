/**
 * Public typings of the `intemptjs` npm entry (`init({ token, ...options })`).
 * Hand-written: declaration emit of the whole `src/` graph needs TypeScript >= 5.7 for the
 * `.ts` import extensions this repo uses, and the repo is on 5.4. The instance surface below is
 * the documented one; `tests/unit/publicTypes.test.ts` holds it to the real class.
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

/** Event data, user or account attributes. */
export type AttributeBag = Record<string, unknown>;

export interface IdentifyParams {
  userId: string;
  eventTitle?: string;
  userAttributes?: AttributeBag;
  data?: AttributeBag;
}

export interface GroupParams {
  accountId: string;
  eventTitle?: string;
  accountAttributes?: AttributeBag;
}

export interface TrackParams {
  eventTitle: string;
  data: AttributeBag;
}

export interface RecordParams {
  eventTitle: string;
  userId?: string;
  accountId?: string;
  userAttributes?: AttributeBag;
  accountAttributes?: AttributeBag;
  data?: AttributeBag;
}

export interface ConsentParams {
  action: 'accept' | 'reject';
  /** Milliseconds since 1970. */
  validUntil: number;
  email?: string;
  message?: string;
  category?: string;
  userId?: string;
}

export interface ProductParams {
  productId: string;
  quantity?: number;
}

export interface RecommendationParams {
  id: number;
  quantity: number;
  fields: string[];
  /** The signed-in user; without it the anonymous profile. */
  userId?: string;
}

/** Who a flag is read for. Without it, the visitor of the page. */
export interface FlagContext {
  userId?: string;
  profileId?: string;
}

export interface FlagReadOptions {
  /** Read without recording an exposure. */
  disableExposure?: boolean;
}

/** A flag call that fell back to its default because the request failed. `key` is null for `allFlags`. */
export interface FlagError {
  key: string | null;
  kind: 'auth' | 'bad_request' | 'server' | 'timeout' | 'network' | 'parse';
  status?: number;
}

export interface FlagDetail<T = unknown> {
  value: T;
  reason:
    | 'targeted'
    | 'holdout'
    | 'not_targeted'
    | 'not_in_rollout'
    | 'not_client_side'
    | 'killed'
    | 'off'
    | 'error';
  variationId?: number;
  valueType?: string;
  rule?: number;
  variant?: string;
  errorCode?: 'FLAG_NOT_FOUND' | 'TYPE_MISMATCH' | 'TARGETING_KEY_MISSING';
  error?: FlagError;
}

/** Events that were not delivered. `terminal: false` means they are kept and sent again. */
export interface DeliveryFailure {
  kind: 'transport' | 'terminal' | 'dropped';
  status?: number;
  eventCount: number;
  eventIds: string[];
  retryAfter?: number;
  terminal: boolean;
}

export interface IntemptInstance {
  readonly VERSION: string;
  optIn(): void;
  /** Stops tracking and discards the events that wait to be sent. */
  optOut(): void;
  isOptedIn(): boolean;
  /** The same as `isOptedIn()`. */
  isUserOptIn(): boolean;
  hasOptedOut(): boolean;
  /** `false` also for a visitor who was never asked. */
  hasExplicitlyOptedIn(): boolean;
  clearConsent(): void;
  getIds(): { profileId: string; sessionId: string };
  identify(params: IdentifyParams | Record<string, unknown>): void;
  group(params: GroupParams): void;
  track(params: TrackParams | Record<string, unknown>): boolean;
  record(params: RecordParams | Record<string, unknown>): boolean;
  consent(params: ConsentParams | Record<string, unknown>): void;
  /** The shop's products; null without consent and on any failure. See USAGE.md, section 7. */
  search(
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null>;
  logOut(): void;
  productAdd(params: ProductParams): void;
  productView(productId: string): void;
  productOrdered(params: ProductParams[]): void;
  /** Resolves to null while the visitor is opted out and when the request fails. */
  recommendation(params: RecommendationParams): Promise<unknown>;
  variation<T>(key: string, defaultValue: T): Promise<T>;
  variation<T>(
    key: string,
    context: FlagContext | undefined,
    defaultValue: T,
    options?: FlagReadOptions,
  ): Promise<T>;
  variationDetail<T>(key: string, defaultValue: T): Promise<FlagDetail<T>>;
  variationDetail<T>(
    key: string,
    context: FlagContext | undefined,
    defaultValue: T,
    options?: FlagReadOptions,
  ): Promise<FlagDetail<T>>;
  boolVariation(key: string, defaultValue: boolean): Promise<boolean>;
  boolVariation(
    key: string,
    context: FlagContext | undefined,
    defaultValue: boolean,
    options?: FlagReadOptions,
  ): Promise<boolean>;
  stringVariation(key: string, defaultValue: string): Promise<string>;
  stringVariation(
    key: string,
    context: FlagContext | undefined,
    defaultValue: string,
    options?: FlagReadOptions,
  ): Promise<string>;
  numberVariation(key: string, defaultValue: number): Promise<number>;
  numberVariation(
    key: string,
    context: FlagContext | undefined,
    defaultValue: number,
    options?: FlagReadOptions,
  ): Promise<number>;
  jsonVariation<T = unknown>(key: string, defaultValue: T): Promise<T>;
  jsonVariation<T = unknown>(
    key: string,
    context: FlagContext | undefined,
    defaultValue: T,
    options?: FlagReadOptions,
  ): Promise<T>;
  allFlags(context?: FlagContext): Promise<Record<string, unknown>>;
  waitForInitialization(timeoutMs?: number): Promise<void>;
  /** Returns the function that ends the subscription. */
  onFlagsChange(listener: (flags: Record<string, unknown>) => void): () => void;
  onFlagError(listener: ((error: FlagError) => void) | null): void;
  onDeliveryFailure(
    listener: ((failure: DeliveryFailure) => void) | null,
  ): void;
}

/** Returns null on the server, on a crawler page and when another tracker owns the page. */
export function init(options: TrackerOptions): IntemptInstance | null;
