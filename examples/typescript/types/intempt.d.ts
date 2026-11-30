/**
 * Hand-written declarations for `window.intempt`.
 *
 * The SDK does not publish types (there is no module build to attach them to), so this
 * file is the declaration you maintain in your own project. It mirrors
 * `src/intemptJs/types/intemptJs.types.ts` in the SDK, with two deliberate departures
 * noted inline.
 *
 * Copy this file into your project as e.g. `types/intempt.d.ts`. It needs no import to
 * take effect — any path covered by your tsconfig `include` works.
 */

export type ConsentAction = 'accept' | 'reject';

export interface IdentifyParams {
  /** Must be truthy at runtime: `''` and `0` are rejected by the SDK's guard. */
  userId: string;
  /** Required if you pass `userAttributes`. Must not be a reserved title. */
  eventTitle?: string;
  userAttributes?: Record<string, unknown>;
  data?: Record<string, unknown>;
}

export interface GroupParams {
  /** Rejected only if `undefined`/`null` at runtime — unlike `identify`, `''` passes. */
  accountId: string;
  /** Required if you pass `accountAttributes`. */
  eventTitle?: string;
  accountAttributes?: Record<string, unknown>;
}

export interface TrackParams {
  eventTitle: string;
  /** Must be a non-empty object. `{}` throws. */
  data: Record<string, unknown>;
}

export interface RecordParams {
  eventTitle: string;
  accountId?: string;
  userId?: string;
  accountAttributes?: Record<string, unknown>;
  userAttributes?: Record<string, unknown>;
  data?: Record<string, unknown>;
}

export interface ConsentParams {
  /** Case-sensitive at runtime: `'Accept'` throws. */
  action: ConsentAction;
  /** Declared required here to match the SDK's own type, but never validated at runtime. */
  validUntil: number;
  email?: string;
  message?: string;
  category?: string;
}

export interface ProductParams {
  productId: string;
  quantity?: number;
}

export interface RecommendationParams {
  /** Feed ID. */
  id: number;
  /** Sent to the API as `limit`. */
  quantity: number;
  fields: string[];
}

export interface Intempt {
  /** Present only on the real SDK — `undefined` while the queue stub is in place. */
  readonly VERSION?: string;
  /** `true` while the queue stub is in place. */
  readonly _isStub?: boolean;

  identify(params: IdentifyParams): void;
  group(params: GroupParams): void;
  track(params: TrackParams): void;
  record(params: RecordParams): void;
  consent(params: ConsentParams): void;

  productAdd(product: ProductParams): void;
  productView(productId: string): void;
  productOrdered(products: ProductParams[]): void;

  optIn(): void;
  optOut(): void;
  /**
   * Departure 1: typed `boolean | undefined`, not `boolean`. Through the queue stub this
   * returns `undefined`, and `!undefined` reads as "opted out" when it means "not ready".
   */
  isUserOptIn(): boolean | undefined;
  /** Returns `undefined` if called through the queue stub. */
  isOptedIn(): boolean | undefined;
  /** `!isUserOptIn()`. Returns `undefined` through the queue stub. */
  hasOptedOut(): boolean | undefined;
  logOut(): void;

  /**
   * Resolves to the feed response, or `null` on a network error. Rejects if the response
   * body is not JSON — see docs/API.md.
   */
  recommendation(params: RecommendationParams): Promise<unknown>;

  /**
   * Read a flag by KEY. Flags only: experiments and personalizations reach the page through the
   * visual editor path (choose-web).
   *
   * The page loads every flag served to this visitor once (`/flags/all`, beside choose-web), and
   * these answer from that load, so a read makes no request. `defaultValue` is what you receive
   * for an unknown key, a failed or not-yet-answered load, or a value of another type. The first
   * read of each flag per page records the exposure. Never rejects.
   */
  variation<T>(key: string, defaultValue: T): Promise<T>;
  variation<T>(
    key: string,
    context: FlagContext | undefined,
    defaultValue: T,
    options?: { disableExposure?: boolean },
  ): Promise<T>;

  /** Every flag served to this visitor. Reading a key records its exposure once. */
  allFlags(context?: FlagContext): Promise<Record<string, unknown>>;

  boolVariation(key: string, defaultValue: boolean): Promise<boolean>;
  boolVariation(
    key: string,
    context: FlagContext | undefined,
    defaultValue: boolean,
    options?: { disableExposure?: boolean },
  ): Promise<boolean>;
  stringVariation(key: string, defaultValue: string): Promise<string>;
  stringVariation(
    key: string,
    context: FlagContext | undefined,
    defaultValue: string,
    options?: { disableExposure?: boolean },
  ): Promise<string>;
  numberVariation(key: string, defaultValue: number): Promise<number>;
  numberVariation(
    key: string,
    context: FlagContext | undefined,
    defaultValue: number,
    options?: { disableExposure?: boolean },
  ): Promise<number>;
  jsonVariation<T = unknown>(key: string, defaultValue: T): Promise<T>;
  jsonVariation<T = unknown>(
    key: string,
    context: FlagContext | undefined,
    defaultValue: T,
    options?: { disableExposure?: boolean },
  ): Promise<T>;

  /** Resolves when the page's flag load answered (at most 2 s), or after `timeoutMs`. */
  waitForInitialization(timeoutMs?: number): Promise<void>;
}

/**
 * Who is being evaluated.
 *
 * Both are optional: the SDK fills in the profile id it already holds. That identifier is present
 * before and after someone signs in, which is what keeps their assignment stable across it.
 */
export interface FlagContext {
  userId?: string;
  profileId?: string;
}

declare global {
  interface Window {
    /** Departure 2: optional. It is genuinely absent until the install snippet runs. */
    intempt?: Intempt;
  }
}
