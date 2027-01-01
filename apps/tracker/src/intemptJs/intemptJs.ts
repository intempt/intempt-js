import { AutoTrackerModule } from './modules/autoTracker/autoTracker.module.ts';
import {
  ConsentParams,
  DeliveryFailure,
  FlagContext,
  FlagDetail,
  FlagError,
  FlagReadOptions,
  GroupParams,
  IdentifyParams,
  IntemptConfig,
  ProductParams,
  RecommendationParams,
  SearchParams,
  SearchResult,
  RecordParams,
  TrackParams,
} from './types/intemptJs.types.ts';
import { IntemptJsGuard } from './guards/intemptJs.guard.ts';
import { IdentifyModel } from './models/identify.model.ts';
import { GroupModel } from './models/group.model.ts';
import { TrackModel } from './models/track.model.ts';
import { RecordModel } from './models/record.model.ts';
import { dispatchIntemptEvent } from '../shared/shared.utils.ts';

import { ConsentModel } from './models/consent.model.ts';
import { variant as registerVariantBlock } from '../modification/variant.ts';
import {
  applyVariantNow,
  readVariantBody,
  waitForVariantBodies,
  type ApplyVariantStatus,
} from '../modification/variantBody.ts';
import type { VariantBody } from '../modification/variantBodyLimits.ts';
import { getSharedStore } from '../modification/shared/store.ts';
import { TokenFlags } from './modules/flags/tokenFlags.ts';
import { ProductModel } from './models/product.model.ts';
import {
  IntemptEventListenerName,
  IntemptEventName,
} from './types/constants.types.ts';
import { EnvConfig } from '../shared/envConfig.ts';
import { SDK_VERSION } from '../shared/version.ts';
import { resolveIngestBaseUrl } from '../shared/privacy/dataResidency.ts';
import {
  emptySearchResult,
  maskSearchParams,
} from '../shared/privacy/searchMasking.ts';
import { clearOptInOut, hasOptedIn } from '../shared/privacy/gdpr.ts';
import { configureLogger, createLogger } from '../shared/logger/logger.ts';
import { MetricsSnapshot } from '../shared/logger/metrics.ts';
import { authorizationHeader } from '../modification/shared/sourceAuth.ts';
import { clearProductBodies } from '../modification/productBody.ts';
import { buildRouteUrl } from './modules/autoTracker/autoTracker.url.ts';

/** Shared-store entries that belong to the current visitor. `ids` carries the identified user. */
const VISITOR_KEYS = [
  'ids',
  'session',
  'answers',
  'answerOrder',
  'arms',
  'variantBodies',
  'assignments',
  'pendingAssignments',
  'pendingAssignmentsFull',
  'pendingFrequency',
  'flags',
] as const;

const log = createLogger('Intempt');

/** `(key, default)` or `(key, context, default, options?)`; see `IntemptJs.variation`. */
function flagArgs<T>(
  rest: unknown[],
): [FlagContext | undefined, T, FlagReadOptions | undefined] {
  if (rest.length <= 1) return [undefined, rest[0] as T, undefined];
  return [
    rest[0] as FlagContext | undefined,
    rest[1] as T,
    rest[2] as FlagReadOptions | undefined,
  ];
}

export class IntemptJs extends IntemptJsGuard {
  /** Build-time SDK version. Part of the public contract — see src/shared/version.ts */
  static readonly VERSION: string = SDK_VERSION;
  /** Instance mirror of {@link IntemptJs.VERSION}, for `window.intempt.VERSION`. */
  readonly VERSION: string = SDK_VERSION;

  /**
   * Whether the crawler/bot guard was disabled with `?allow_bots=1` on the
   * script URL. Read-only, for `window.intempt.allowBots` — the way a customer
   * or support checks why crawler traffic is being counted. Not a switch: the
   * guard decision was made in `main.ts` before this instance existed.
   */
  readonly allowBots!: boolean;

  /**
   * Ingest base URL. `config.apiHost` wins over the build-time default so a
   * data-residency customer can name their own regional endpoint — see
   * `resolveIngestBaseUrl` for why there is no `region` shorthand. Assigned in the
   * constructor because it depends on the config.
   */
  private readonly _api: string;
  private readonly _autoTracker!: AutoTrackerModule;
  private readonly _flags!: TokenFlags;
  private readonly _config: IntemptConfig;
  private _deliveryFailureListener?: IntemptConfig['onDeliveryFailure'] | null;
  private _flagErrorListener?: IntemptConfig['onFlagError'] | null;

  constructor(config: IntemptConfig) {
    super();
    this._deliveryFailureListener = config.onDeliveryFailure;
    this._flagErrorListener = config.onFlagError;
    // The modules copy the config when they are built, so a listener registered later through
    // onDeliveryFailure()/onFlagError() would never reach them. They get these forwarders instead.
    this._config = {
      ...config,
      onDeliveryFailure: (failure) => this._deliveryFailureListener?.(failure),
      onFlagError: (error) => this._flagErrorListener?.(error),
    };
    Object.defineProperty(this, 'allowBots', {
      value: config.allowBots === true,
      writable: false,
      enumerable: true,
      configurable: false,
    });

    // Logger first, before validation, on purpose: `isValidConfig` throws on a
    // bad config, and a customer debugging that throw wants the SDK's own
    // diagnostics already switched on when it happens.
    configureLogger({
      debug: config.debug,
      level: config.logLevel,
      sink: config.onDiagnostic,
    });

    // Routed through the logger rather than a bare console.warn: the logger is
    // now the single gate for SDK diagnostics, and it is configured above.
    this._api = resolveIngestBaseUrl(
      config?.apiHost,
      EnvConfig.getApi(),
      (message) => {
        log.warn(message);
      },
    );

    // D-24: this was `if (!this.isValidConfig(config)) return;`, an unreachable
    // branch — `isValidConfig` only ever throws or returns literal `true`, so the
    // `return` could not run and a misconfigured `new IntemptJs()` has always
    // thrown rather than yielding a half-built instance. Calling it as a
    // statement says that: validation is a throwing precondition, not a test.
    // (Do NOT "fix" the old branch by guarding `optIn`/`optOut` against an
    // undefined `_autoTracker` — DEFECTS D-24 records why that premise was wrong.)
    // The same dead `if (!this.isXValid(...)) return;` shape remains at the five
    // public-method call sites; removing it there wants the guards' return type
    // changed to `void` so a future author cannot reintroduce the assumption, and
    // that belongs with the `any` sweep which rewrites these signatures anyway.
    this.isValidConfig(config);

    this._autoTracker = new AutoTrackerModule(this._config, this._api);

    this._autoTracker.init();

    // Experiences and flags reach the page through the handshake and the stream (CJS-6), so
    // there is no per-load request here.
    this._flags = new TokenFlags(
      () => this.isUserOptIn(),
      (error) => this._reportFlagError(error),
    );
  }

  private _reportFlagError(error: FlagError): void {
    try {
      this._config.onFlagError?.(error);
    } catch (hookError) {
      log.error('onFlagError listener threw', hookError);
    }
  }

  /**
   * Register the listener for events and consent records that were not delivered (INT-7444).
   * The SDK is configured from its script src only, so this is how an integrator sets it.
   * Call it on the live instance, not the queue stub: the stub does not record it. A later call
   * replaces the listener; `null` removes it. See `IntemptConfig.onDeliveryFailure`.
   */
  onDeliveryFailure(
    listener: ((failure: DeliveryFailure) => void) | null,
  ): void {
    this._deliveryFailureListener = listener;
  }

  /**
   * Register the listener for flag calls that fell back to their default because the request
   * failed (INT-7454). Same rules as {@link IntemptJs.onDeliveryFailure}.
   */
  onFlagError(listener: ((error: FlagError) => void) | null): void {
    this._flagErrorListener = listener;
  }

  /**
   * Subscribe to live flag updates (handshake or stream push). The listener receives the
   * current served flag values (`allFlags()` shape) whenever flags, definitions or payload
   * targeting change; a listener that throws is caught. Returns an unsubscribe function.
   */
  onFlagsChange(
    listener: (flags: Record<string, unknown>) => void,
  ): () => void {
    if (typeof listener !== 'function') return () => {};
    return this._flags.onChange(listener);
  }

  /**
   * Current state of the delivery pipeline: queue depth, flush latency, events
   * dropped by the queue cap, and circuit-breaker state.
   *
   * Readable from the browser console on a customer's own page, which is the
   * point — it answers "are my events arriving?" with numbers instead of a guess.
   * `null` when the batcher failed to initialise (the SDK then falls back to a
   * simple queue with no metrics of its own).
   */
  getDiagnostics(): MetricsSnapshot | null {
    return this._autoTracker ? this._autoTracker.getDiagnostics() : null;
  }

  /**
   * Allow tracking
   * @return void
   * */
  optIn() {
    this._autoTracker.doNotTrack = false;
  }

  /**
   * Disable tracking and discard the events that wait to be sent. A request already on its way is
   * not called back; a `consent()` record is still sent.
   * @return void
   * */
  optOut() {
    this._autoTracker.doNotTrack = true;
    this._flags.pause();
  }

  /**
   * Check track availability
   * @return { boolean }
   * Default: true
   * */
  isUserOptIn(): boolean {
    return !this._autoTracker.doNotTrack;
  }

  /**
   * The visitor's current profile and session ids, for code on the page that needs the same
   * identity core sends (the modification bundle). Unlike `_ids` it records no session activity, so
   * reading never extends or opens a session. On a page that blocks cookies the session id comes
   * from core's in-memory copy.
   */
  getIds(): { profileId: string; sessionId: string } {
    return {
      profileId: this._autoTracker.getProfileId(),
      sessionId: this._autoTracker.getSessionId(),
    };
  }

  /**
   * The name every other Intempt SDK and intempt.com/docs use; same value as `isUserOptIn()`.
   * @return { boolean }
   * */
  isOptedIn(): boolean {
    return this.isUserOptIn();
  }

  /**
   * Exactly `!isUserOptIn()`, matching `hasOptedOut()` in the Android, Swift, React
   * Native, Python, PHP and Node SDKs. Unrelated to the internal `hasOptedOut()` in
   * `shared/privacy/gdpr.ts`, which only reports the browser DNT/GPC signals.
   * @return { boolean }
   * */
  hasOptedOut(): boolean {
    return !this.isUserOptIn();
  }

  /**
   * Has the visitor *explicitly* opted in?
   *
   * Not the inverse of {@link isUserOptIn}. A visitor who has never been asked is
   * neither opted in nor opted out, and `isUserOptIn()` reports `true` for them
   * because tracking-by-default is the SDK's documented behaviour. A consent
   * banner needs this third state to decide whether to show itself at all.
   * @return { boolean }
   * */
  hasExplicitlyOptedIn(): boolean {
    return hasOptedIn();
  }

  /**
   * Forget the visitor's stored consent decision, returning them to "never asked".
   *
   * For re-asking after a privacy-policy change: with an explicit answer on file,
   * a banner has nothing to ask about. Distinct from `optOut()`, which records a
   * refusal — this records nothing.
   *
   * The in-memory flag is reset to what a fresh page load would compute from the
   * now-empty store — which, since this SDK tracks by default, means tracking
   * resumes. Leaving a stale opt-out in memory instead would make the current tab
   * disagree with every other tab and with the next reload. Any browser DNT/GPC
   * signal still applies: clearing a *stored* decision cannot clear that.
   * @return void
   * */
  clearConsent(): void {
    clearOptInOut();
    if (this._autoTracker) {
      this._autoTracker.forgetConsentDecision();
    }
  }

  /**
   * The profileId/sessionId/pageId triplet every event carries. Re-read on
   * every call rather than cached, so a session rollover or page change is
   * reflected immediately instead of drifting on a long-lived SPA tab.
   */
  /**
   * The ids for an event named `eventName`, read AFTER recording its session
   * activity. When the session cookie has expired that opens the new session
   * first, so the event carries the new session id rather than the expired one
   * (INT-5992 SDK-15). `eventName` is the name the event is dispatched under,
   * which becomes the new session's `sessionStartEventName`.
   */
  private _ids(eventName: string): {
    profileId: string;
    sessionId: string;
    pageId: string;
  } {
    this._autoTracker.touchSession(eventName);
    return {
      profileId: this._autoTracker.getProfileId(),
      sessionId: this._autoTracker.getSessionId(),
      pageId: this._autoTracker.getPageId(),
    };
  }

  /**
   * Use for user identification;
   * Optional params { eventTitle: string, userAttributes: {[key:string]:any}, data: {[key:string]:any} }
   * @param { IdentifyParams } params
   * @required params { userId: string }
   * @return void
   *
   * */
  identify(params: IdentifyParams): void {
    if (!this.isUserOptIn()) return;
    if (!this.isIdentifyValid(params)) return;

    const { profileId, sessionId, pageId } = this._ids(
      params.eventTitle ?? 'Identify',
    );

    const eventData = new IdentifyModel({
      ...params,
      profileId,
      sessionId,
      pageId,
    });

    dispatchIntemptEvent('intempt:identify', {
      eventName: eventData._name,
    });

    dispatchIntemptEvent('intempt:event', { event: eventData });
  }

  group(params: GroupParams) {
    if (!this.isUserOptIn()) return;
    if (!this.isGroupValid(params)) return;

    const { profileId, sessionId, pageId } = this._ids(
      params.eventTitle ?? 'Identify',
    );

    const eventData = new GroupModel({
      ...params,
      profileId,
      sessionId,
      pageId,
    });
    dispatchIntemptEvent('intempt:group', {
      eventName: eventData._name,
    });
    dispatchIntemptEvent('intempt:event', { event: eventData });
  }

  /**
   * Returns whether the event was handed to the delivery queue: `false` when the visitor is
   * opted out or the params are invalid. It does not wait for, or report, delivery; that
   * outcome arrives later through `onDeliveryFailure` (INT-7444). Never throws for a delivery
   * problem.
   */
  track(params: TrackParams): boolean {
    if (!this.isUserOptIn()) return false;
    if (!this.isTrackValid(params)) return false;

    const { profileId, sessionId, pageId } = this._ids(params.eventTitle);

    const eventData = new TrackModel({
      ...params,
      profileId,
      sessionId,
      pageId,
    });

    dispatchIntemptEvent('intempt:track', {
      eventName: eventData._name,
    });
    dispatchIntemptEvent('intempt:event', { event: eventData });
    return true;
  }

  /**
   * Returns whether the event was handed to the delivery queue: `false` when the visitor is
   * opted out or the params are invalid. It does not wait for, or report, delivery; that
   * outcome arrives later through `onDeliveryFailure` (INT-7444). Never throws for a delivery
   * problem.
   */
  record(params: RecordParams): boolean {
    if (!this.isUserOptIn()) return false;
    if (!this.isRecordValid(params)) return false;

    const { profileId, sessionId, pageId } = this._ids(params.eventTitle);

    const eventData = new RecordModel({
      ...params,
      profileId,
      sessionId,
      pageId,
    });

    dispatchIntemptEvent('intempt:record', {
      eventName: eventData._name,
    });
    dispatchIntemptEvent('intempt:event', { event: eventData });
    return true;
  }

  /**
   * Use for consent validation
   * Optional params { email: string, message: string, category: string }
   * @param { ConsentParams } params
   * @required params { action: 'accept' | 'reject', validUntil: number }
   * @return void
   *
   * Deliberately NOT gated on `isUserOptIn()` (D-5). Every other public method
   * skips work while opted out because that work is *tracking* — this one is
   * *recording a consent decision*, which is an audit record a regulator can
   * ask for. `optOut()` then `consent({action:'reject'})` must still produce
   * that record; gating it on the opt-out flag would silently discard the very
   * evidence of the refusal, and the reverse call order would break
   * re-consent. The record survives regardless of tracking state; only its
   * own shape validation (`isConsentValid`) can stop it.
   * */
  consent(params: ConsentParams): void {
    if (!this.isConsentValid(params)) return;

    const profileId = this._autoTracker.getProfileId();

    // D-16: `getPageId()` used to be read here and passed to `ConsentModel`,
    // which declares no `pageId` field — so it was silently discarded. The read
    // was not free: `PageTrackerModule.getId()` MINTS the page-session cookie
    // when none exists, and `consent()` is deliberately not gated on opt-out
    // (D-5), so an opted-out visitor rejecting consent was having a tracking
    // cookie written for them by the very call that refused tracking. Dropping
    // the read removes dead work and that write. Adding `pageId` to the consent
    // wire contract instead is an ingest question — see BACKEND.md.
    const eventData = new ConsentModel({
      ...params,
      profileId,
    });

    dispatchIntemptEvent('intempt:consent', {
      eventName: eventData._name,
    });

    dispatchIntemptEvent('intempt:event', { event: eventData });
  }

  productAdd(params: ProductParams) {
    if (!this.isUserOptIn()) return;

    const { profileId, sessionId, pageId } = this._ids(
      IntemptEventName.PRODUCT_ADD,
    );

    const eventData = new ProductModel({
      eventTitle: IntemptEventName.PRODUCT_ADD,
      products: [params],
      profileId,
      sessionId,
      pageId,
    });

    dispatchIntemptEvent(IntemptEventListenerName.PRODUCT, {
      eventName: eventData._name,
    });
    dispatchIntemptEvent(IntemptEventListenerName.EVENT, { event: eventData });
  }

  productOrdered(params: ProductParams[]) {
    if (!this.isUserOptIn()) return;

    const { profileId, sessionId, pageId } = this._ids(
      IntemptEventName.PRODUCT_ORDER,
    );

    const eventData = new ProductModel({
      eventTitle: IntemptEventName.PRODUCT_ORDER,
      products: params,
      profileId,
      sessionId,
      pageId,
    });

    dispatchIntemptEvent(IntemptEventListenerName.PRODUCT, {
      eventName: eventData._name,
    });
    dispatchIntemptEvent(IntemptEventListenerName.EVENT, { event: eventData });
  }

  productView(productId: string) {
    if (!this.isUserOptIn()) return;
    const { profileId, sessionId, pageId } = this._ids(
      IntemptEventName.PRODUCT_VIEW,
    );

    const eventData = new ProductModel({
      eventTitle: IntemptEventName.PRODUCT_VIEW,
      products: [{ productId } as ProductParams],
      profileId,
      sessionId,
      pageId,
    });
    dispatchIntemptEvent(IntemptEventListenerName.PRODUCT, {
      eventName: eventData._name,
    });
    dispatchIntemptEvent(IntemptEventListenerName.EVENT, { event: eventData });
  }

  logOut() {
    if (!this.isUserOptIn()) return;

    const eventData = new TrackModel({
      eventTitle: 'Log Out',
      data: {},
      ...this._ids('Log Out'),
    });
    dispatchIntemptEvent('intempt:event', { event: eventData });
    // Its listeners still read the old ids, so it goes out before they are dropped.
    dispatchIntemptEvent('intempt:logOut', {
      eventName: 'Log Out',
    });
    this._autoTracker.forgetVisitor();

    // Without cookies nothing overwrites these, and the next visitor would inherit them.
    const store = getSharedStore();
    for (const key of VISITOR_KEYS) store.remove(key);
    clearProductBodies();
  }

  /**
   * The flag's value for `key`, or `defaultValue` when it was not served, not loaded or the load
   * failed. Flags only: an experiment or personalization reaches the page through the CDN config
   * and the handshake/stream.
   *
   * Answered from memory (PLAN.md §7 ruling 13): the values come from the handshake/stream `flags`
   * map, so a read makes no request of its own. A read before the first handshake flags map lands
   * on this page waits for it (at most 2 s). A context naming another person loads that person once.
   *
   * The first read of each served flag per page view records the exposure (`/flags/expose`),
   * unless `options.disableExposure`. Never throws: `variationDetail` says why the default came
   * back. Two forms: `(key, defaultValue)` for the page's own visitor, and the cross-SDK
   * `(key, context, defaultValue, options?)`.
   */
  variation<T>(key: string, defaultValue: T): Promise<T>;
  variation<T>(
    key: string,
    context: FlagContext | undefined,
    defaultValue: T,
    options?: FlagReadOptions,
  ): Promise<T>;
  async variation<T>(key: string, ...rest: unknown[]): Promise<T> {
    const [context, defaultValue, options] = flagArgs<T>(rest);
    return (await this._flags.detail(key, context, defaultValue, options))
      .value;
  }

  /** `variation` plus why: reason, served variation, and the error or error code of a default. */
  variationDetail<T>(key: string, defaultValue: T): Promise<FlagDetail<T>>;
  variationDetail<T>(
    key: string,
    context: FlagContext | undefined,
    defaultValue: T,
    options?: FlagReadOptions,
  ): Promise<FlagDetail<T>>;
  async variationDetail<T>(
    key: string,
    ...rest: unknown[]
  ): Promise<FlagDetail<T>> {
    const [context, defaultValue, options] = flagArgs<T>(rest);
    return this._flags.detail(key, context, defaultValue, options);
  }

  /**
   * Every flag served to this visitor, from the handshake/stream flags map. Waits for the first
   * flags map like `variation`. Records nothing until a key is read; reading a key records its
   * exposure once, as `variation` does. `Object.keys` and `in` record nothing; a spread or
   * `JSON.stringify` reads, and so exposes, every key.
   */
  async allFlags(context?: FlagContext): Promise<Record<string, unknown>> {
    return this._flags.all(context);
  }

  /**
   * Registers the site's code block for a variant; the SDK runs it when that variant is served
   * (plan.md Decisions 8 Dec item 93). Safe to call before modification has loaded.
   */
  variant(
    experienceId: string,
    keyOrBlocks: string | Record<string, () => void | (() => void)>,
    block?: () => void | (() => void),
  ): void {
    registerVariantBlock(experienceId, keyOrBlocks, block);
  }

  /**
   * Row 61: the rendered JSON-object variant body for an experience, read by selector name
   * (like `variation()`) or experience id. Waits at most 2 s for this page's first
   * handshake/stream bodies map; control, absent and unknown return `fallback`. No request,
   * no exposure; the read never applies to the page (use `applyVariant` for that).
   */
  async experienceBody<T = unknown>(
    nameOrId: string,
    fallback: T | null = null,
  ): Promise<T | VariantBody | null> {
    if (!this.isUserOptIn()) return fallback;
    return readVariantBody(getSharedStore(), nameOrId, fallback);
  }

  /**
   * Row 61: applies the current effective body for `nameOrId` to the open page (the same body
   * controller live pushes use) and records exposure once per rendered arm. Returns 'applied'
   * for a DOM-change body, 'control' for a control/absent body (after tearing down an applied
   * body), or 'unavailable' for an unknown/read-only/not-yet-loaded body.
   */
  async applyVariant(nameOrId: string): Promise<ApplyVariantStatus> {
    if (!this.isUserOptIn()) return 'unavailable';
    const store = getSharedStore();
    await waitForVariantBodies(store);
    return applyVariantNow(store, nameOrId);
  }

  // The typed reads are `variation` with a typed default: a served value of another type answers
  // the default (TYPE_MISMATCH in the detail) and is never coerced.

  boolVariation(key: string, defaultValue: boolean): Promise<boolean>;
  boolVariation(
    key: string,
    context: FlagContext | undefined,
    defaultValue: boolean,
    options?: FlagReadOptions,
  ): Promise<boolean>;
  async boolVariation(key: string, ...rest: unknown[]): Promise<boolean> {
    const [context, defaultValue, options] = flagArgs<boolean>(rest);
    return this.variation(key, context, defaultValue, options);
  }

  stringVariation(key: string, defaultValue: string): Promise<string>;
  stringVariation(
    key: string,
    context: FlagContext | undefined,
    defaultValue: string,
    options?: FlagReadOptions,
  ): Promise<string>;
  async stringVariation(key: string, ...rest: unknown[]): Promise<string> {
    const [context, defaultValue, options] = flagArgs<string>(rest);
    return this.variation(key, context, defaultValue, options);
  }

  numberVariation(key: string, defaultValue: number): Promise<number>;
  numberVariation(
    key: string,
    context: FlagContext | undefined,
    defaultValue: number,
    options?: FlagReadOptions,
  ): Promise<number>;
  async numberVariation(key: string, ...rest: unknown[]): Promise<number> {
    const [context, defaultValue, options] = flagArgs<number>(rest);
    return this.variation(key, context, defaultValue, options);
  }

  /** Any JSON value. An object or array default accepts either; a null default accepts any type. */
  jsonVariation<T = unknown>(key: string, defaultValue: T): Promise<T>;
  jsonVariation<T = unknown>(
    key: string,
    context: FlagContext | undefined,
    defaultValue: T,
    options?: FlagReadOptions,
  ): Promise<T>;
  async jsonVariation<T = unknown>(
    key: string,
    ...rest: unknown[]
  ): Promise<T> {
    const [context, defaultValue, options] = flagArgs<T>(rest);
    return this.variation(key, context, defaultValue, options);
  }

  /**
   * Resolves when this page's first handshake flags map lands (at most 2 s), or after `timeoutMs`,
   * whichever is first. Never rejects: a failed or missing handshake still resolves, and reads
   * answer defaults.
   */
  async waitForInitialization(timeoutMs?: number): Promise<void> {
    return this._flags.ready(timeoutMs);
  }

  async recommendation(params: RecommendationParams) {
    if (!this.isUserOptIn()) return null;

    const { token } = this._config;
    const { id, quantity, fields, userId } = params;
    const url = buildRouteUrl(this._api, `/feeds/${id}/data`);
    const subject = userId
      ? { id: userId, type: 'user' }
      : { id: this._autoTracker.getProfileId(), type: 'profile' };
    const body = {
      ...subject,
      limit: quantity,
      fields,
    };

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authorizationHeader(token),
        },
        body: JSON.stringify({ ...body }),
        keepalive: true,
      });
      // A non-2xx (INT-3772) is not a recommendation payload, whatever the
      // body parses to.
      // INT-3896: still `null` (public API), but no longer silent.
      if (!response?.ok) {
        log.warn('recommendation failed', { status: response?.status });
        return null;
      }
      // `await` keeps a non-JSON body (HTML error page, empty 204) inside this
      // try. Without it the returned promise rejects after the catch is gone.
      return await response.json();
    } catch (error) {
      // Resolved to `null` deliberately: a failed recommendation fetch must not
      // throw into the customer's own render code. Logged so a broken feed is
      // distinguishable from an empty one (INT-3896).
      log.warn('recommendation failed', error);
      return null;
    }
  }

  /**
   * Searches the shop's products. `null` without consent and on any failure. The first page of a
   * search is recorded as one 'Searched' event.
   */
  async search(params: SearchParams = {}): Promise<SearchResult | null> {
    if (!this.isUserOptIn()) return null;

    try {
      const body = maskSearchParams(this._config.piiScrubbing, params);
      let result: SearchResult;
      if (body === null) {
        log.warn('search text held only personal data; not sent');
        result = emptySearchResult(params);
      } else {
        const response = await fetch(
          buildRouteUrl(this._api, '/catalog/search'),
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: authorizationHeader(this._config.token),
            },
            body: JSON.stringify(body),
          },
        );
        if (!response?.ok) {
          log.warn('search failed', { status: response?.status });
          return null;
        }
        result = (await response.json()) as SearchResult;
      }
      if (params.query?.trim() && !params.offset) {
        this.track({
          eventTitle: 'Searched',
          data: { query: params.query.trim(), results_count: result.count },
        });
      }
      return result;
    } catch (error) {
      log.warn('search failed', error);
      return null;
    }
  }
}
