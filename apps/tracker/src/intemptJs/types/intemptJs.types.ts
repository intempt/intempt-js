import type { DeliveryFailure } from '../../shared/queue/requestBatcher.ts';
import type { AutocaptureSetting } from '../../shared/autocaptureFamilies.ts';
import { PiiScrubberOptions } from '../../shared/privacy/piiScrubber.ts';

import { DiagnosticSink, LogThreshold } from '../../shared/logger/logger.ts';

/**
 * A bag of customer-supplied attributes — event data, user traits, account traits.
 *
 * `unknown` rather than `any` for the values, deliberately: these bags are only
 * ever passed through to `JSON.stringify` on the way to ingest, never read
 * field-by-field by the SDK, so nothing here needs to dereference them — and
 * `unknown` means a future reader is forced to narrow instead of silently
 * inheriting `any`. It is NOT a stricter public contract: assigning any value to
 * `unknown` is always allowed, so every call that typechecks today still does.
 * A `JsonValue` union would have been stricter and would reject the `Date` and
 * `undefined` values customers do pass, so it is deliberately not used.
 */
export type AttributeBag = { [key: string]: unknown };

export type LocalStorageCache = {
  get: (key: string) => unknown;
  set: (key: string, value: unknown) => void;
  remove: (key: string) => void;
  getAllKeys: () => string[];
  clear: () => void;
};

export type IdType = 'pag' | 'ses' | 'ev' | 'prof';

export type IntemptIdsParams = {
  sessionId?: string;
  profileId?: string;
  pageId?: string;
  sourceId?: string;
};

export type { DeliveryFailure };

export type IntemptConfig = {
  /**
   * Called once per batch of events that was not delivered, on its final outcome
   * (INT-7444). `transport`: never reached the server, kept for the next flush (fires once
   * per batch). `terminal`: the server rejected it, or its one 503/429 resend failed.
   * `dropped`: dropped in the browser (a timeout after the request was written, the queue
   * cap). A listener that throws is caught and logged.
   */
  onDeliveryFailure?: (failure: DeliveryFailure) => void;
  /**
   * Called when a flag call fell back to its default because the request failed (INT-7454). The
   * default is still returned; a hook that throws is caught and logged.
   */
  onFlagError?: (error: FlagError) => void;
  /** Per-source client token (C-7.2b); the only credential the SDK holds. */
  token: string;
  shopify: boolean;
  magento: boolean;

  /**
   * Let Intempt derive country, region and city from the address the event arrives on.
   *
   * Default `true`. The SDK sends this as `?ip=1` or `?ip=0` on the events endpoint; the browser
   * never handles its own address and no third party is involved. Set `false` to store no location
   * at all. Named to match Mixpanel's `UseIpAddressForGeolocation`, so a customer migrating does
   * not have to look it up.
   *
   * This is the one privacy switch of the three that defaults ON, so it stays tri-state
   * (`?`) on purpose: `undefined` means "unset, derive" both here and on the wire
   * (`autoTracker.url.ts`'s `buildTrackUrl` sends `?ip=1` unless this is exactly `false`).
   * Do NOT read it with `!config.useIpAddressForGeolocation` — `!undefined === true` would
   * silently disable derivation for every customer who never set it. Always compare with
   * `=== false`, as the two send sites and `sdkLoader.ts`'s parser already do.
   */
  useIpAddressForGeolocation?: boolean;

  /**
   * Ignore the browser's Do Not Track **and Global Privacy Control** signals.
   *
   * Default `false` — the SDK honours both. Set this only if you operate your own
   * consent gate whose explicit, logged consent should outrank a browser default;
   * doing so moves the CCPA/CPRA obligation for GPC onto you.
   *
   * Snake_case to match the name Mixpanel and Segment use for the same option, so
   * a customer migrating does not have to look it up.
   */
  ignore_dnt?: boolean;

  /**
   * Mirror of the `?allow_bots` script-URL flag. Read-only inspection surface
   * (`window.intempt.allowBots`): the flag itself is consumed by the guard layer
   * in `main.ts` before the SDK instance exists. Default `false`.
   */
  allowBots?: boolean;

  /**
   * PII redaction on outbound event payloads. **Off unless set**, because turning
   * redaction on rewrites data irreversibly before it leaves the browser — there
   * is no server-side undo, so it can never be a default.
   *
   * `true` uses the default rules (email / phone / Luhn-verified card shapes, plus
   * a list of sensitive field names). Pass an object to tune them.
   */
  piiScrubbing?: boolean | PiiScrubberOptions;

  autocapture?: AutocaptureSetting;

  /**
   * Ingest base URL override, for data residency.
   *
   * Overrides the build-time `VITE_API` for **event and consent ingest only**.
   * Supply the full base URL including any version path, e.g.
   * `https://api.eu.example.com/v1`. Invalid or non-https values are ignored and
   * the build-time default is used — silently routing data to an unusable host
   * would look like a residency guarantee while dropping every event.
   *
   * See `resolveIngestBaseUrl` for why there is no `region: 'eu'` shorthand.
   */
  apiHost?: string;
  /**
   * Verbose diagnostics, including in a production bundle.
   *
   * The support switch. Every diagnostic in the SDK used to be gated on the build
   * environment, so the production bundle every customer runs printed nothing and
   * there was no way to change that without shipping them a staging build. Set
   * this and the console gets `debug` and above.
   */
  debug?: boolean;
  /**
   * Explicit console threshold, overriding both `debug` and the environment
   * default. Use `'silent'` to quiet a development build, or `'warn'` to see only
   * real problems in production.
   */
  logLevel?: LogThreshold;
  /**
   * Receive SDK diagnostics for forwarding to your own telemetry (Sentry,
   * Datadog, a custom endpoint).
   *
   * Called synchronously with a structured record. Defaults to `warn` and above,
   * independently of `logLevel`, because a sink exists to catch problems in
   * production — where the console is silent. Raise it with `debug: true`.
   *
   * Exceptions thrown by this callback are swallowed: a broken sink must not
   * become an unhandled error on your page.
   */
  onDiagnostic?: DiagnosticSink;
};

export type IntemptVariables = {
  orgName: string;
  project: string;
  sourceId: string;
  profileId: string;
  sessionId: string;
  device: string;
  username: string | null;
  password: string | null;
  token?: string;
  url: string;
};

export type ConsentAction = 'accept' | 'reject';

export type ConsentParams = {
  action: ConsentAction;
  validUntil: number;
  email?: string;
  message?: string;
  category?: string;
  /**
   * The identified user the decision belongs to (INT-7442). The SDK does not remember the id
   * passed to `identify()`, so pass it here when the visitor is signed in.
   */
  userId?: string;
};

export type ProductParams = {
  productId: string;
  quantity?: number;
};

/**
 * Why an evaluation returned the value it did.
 *
 * Without a reason a caller cannot tell a deliberate off state from a request the service never
 * answered. These strings are the wire contract, shared with every Intempt SDK.
 */
export type FlagReason =
  | 'targeted'
  | 'holdout'
  | 'not_targeted'
  | 'not_in_rollout'
  | 'not_client_side'
  | 'killed'
  | 'off'
  | 'error';

/** Why a read answered the default without a failed request (PLAN §3 S11, = intempt-swift/-android). */
export type FlagErrorCode =
  'FLAG_NOT_FOUND' | 'TYPE_MISMATCH' | 'TARGETING_KEY_MISSING';

/**
 * Why a flag call fell back to the default (INT-7454). `key` is null for `allFlags`.
 * Shared shape across every Intempt SDK (CONTRACT-R2 §S3).
 */
export type FlagError = {
  key: string | null;
  kind: 'auth' | 'bad_request' | 'server' | 'timeout' | 'network' | 'parse';
  status?: number;
};

/** Per-call options for a single-flag read (INT-7456). */
export type FlagReadOptions = {
  /**
   * Evaluate without recording an exposure, for a pre-render or prefetch read whose value may
   * never be shown. Default `false`: a single-flag read records the exposure.
   */
  disableExposure?: boolean;
};

/**
 * Who is being evaluated.
 *
 * Both are optional: the SDK fills in the profile id it already holds when neither is given. That
 * identifier is present before and after someone signs in, which is what keeps their assignment
 * stable across the transition.
 */
export type FlagContext = {
  userId?: string;
  profileId?: string;
};

/**
 * A value and why it was returned, field for field the other client SDKs' FlagDetail. The served
 * fields are absent when nothing was served.
 */
export type FlagDetail<T = unknown> = {
  value: T;
  reason: FlagReason;
  variationId?: number;
  valueType?: string;
  rule?: number;
  variant?: string;
  /** Present when `reason` is `'error'` and no request failed. */
  errorCode?: FlagErrorCode;
  /** Present when `reason` is `'error'` because the flags request failed. */
  error?: FlagError;
};

export type RecommendationParams = {
  id: number;
  quantity: number;
  fields: string[];
  /**
   * Recommend for this identified user rather than the anonymous profile (INT-7443). The SDK does
   * not remember the id passed to `identify()`, so pass it here when the visitor is signed in.
   */
  userId?: string;
};

export type SearchCondition =
  | { all: SearchCondition[] }
  | { any: SearchCondition[] }
  | {
      /** Spelled as in the catalog; it must be one the shop opened to visitors. */
      property: string;
      op:
        | 'is'
        | 'is_not'
        | 'in'
        | 'none_of'
        | 'contains'
        | 'gte'
        | 'lte'
        | 'has_any'
        | 'has_all'
        | 'empty'
        | 'not_empty';
      value?: string | number | boolean | (string | number)[];
    }
  | {
      /** A list of records, such as `variants`. */
      property: string;
      /** One record, or every record, fulfils the whole `where`. */
      op: 'any_record' | 'all_records';
      /** Conditions on the record's own fields; the shop opens each as `variants.size`. */
      where: SearchCondition;
    };

export type SearchParams = {
  /** What the shopper typed. Leave it out to list the catalog. */
  query?: string;
  /** Products like a text, a product or a photo, instead of a query. */
  like?: {
    text?: string;
    productId?: string;
    imageUrl?: string;
    by?: 'text' | 'photo';
  };
  filters?: {
    priceMin?: number;
    priceMax?: number;
    inStock?: boolean;
    category?: string[];
    brand?: string[];
    attributes?: Record<string, string>;
    where?: SearchCondition;
  };
  sort?: 'relevance' | 'price_asc' | 'price_desc' | 'newest';
  sortBy?: { property: string; descending?: boolean };
  /** Further properties to count values of; category, brand and price always are. */
  facets?: string[];
  /** Further properties to return with each product. */
  fields?: string[];
  /** 1 to 50, 24 by default. */
  limit?: number;
  offset?: number;
};

export type SearchProduct = {
  id: string;
  title: string;
  price: number | null;
  currency: string | null;
  compareAtPrice: number | null;
  imageUrl: string | null;
  url: string | null;
  brand: string | null;
  category: string | null;
  inStock: boolean;
  rating: number | null;
  score: number;
  properties: Record<string, unknown>;
};

export type SearchFacetValue = { value: string; count: number };

export type SearchResult = {
  products: SearchProduct[];
  /** Products that match, counted up to 1000. */
  count: number;
  facets: {
    category: SearchFacetValue[];
    brand: SearchFacetValue[];
    priceRange: { min: number | null; max: number | null };
    properties: Record<
      string,
      {
        values: SearchFacetValue[];
        min: number | string | null;
        max: number | string | null;
      }
    >;
  };
  warnings: string[];
};

export type IdentifyParams = {
  userId: string;
  eventTitle?: string;
  userAttributes?: AttributeBag;
  data?: AttributeBag;
};

export type GroupParams = {
  accountId: string;
  eventTitle?: string;
  accountAttributes?: AttributeBag;
};

export type TrackParams = {
  eventTitle: string;
  data: AttributeBag;
};

export type RecordParams = {
  eventTitle: string;
  accountId?: string;
  userId?: string;
  accountAttributes?: AttributeBag;
  userAttributes?: AttributeBag;
  data?: AttributeBag;
};

export type AuthConfig = {
  username: string;
  password: string;
  token?: string;
};
