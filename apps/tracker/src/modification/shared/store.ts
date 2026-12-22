import { createLogger } from '../../shared/logger/logger.ts';
import type { PagePattern } from './productPage.ts';
import type { PayloadExperience } from '../payload.types.ts';
import type { VariantBody } from '../variantBodyLimits.ts';

const log = createLogger('Store');

/** contracts.md C-6.1. A newer major in storage makes this build stand down. */
export const CONTRACT_VERSION = 1;

/**
 * Role claims live on `window` as well as in storage. A claim persisted in
 * localStorage outlives the page that wrote it, so storage alone would let a
 * closed tab's record block every later page; the window registry is what
 * detects two bundles on ONE page (same idea as `__intemptPatched`).
 */
export const ROLE_REGISTRY_KEY = '__intemptRoles';

/** In-page bus: the `storage` event never fires in the writing document, and two bundles hold separate listener maps. */
export const STORE_BUS_EVENT = 'intempt:store';

/**
 * Page-scoped flag readiness (C-5.2): whether modification wrote this page's flags map once.
 * Not persisted: a returning visitor's cached `flags` in storage must not satisfy this page's wait.
 * The timeout is remembered separately so a tracker-only page does not pay 2 s per flag read.
 */
export const FLAGS_PAGE_STATE_KEY = '__intemptFlagsPage';

export type FlagRequestErrorKind =
  'auth' | 'bad_request' | 'server' | 'timeout' | 'network' | 'parse';

export interface FlagRequestError {
  kind: FlagRequestErrorKind;
  status?: number;
}

export interface FlagsPageState {
  ready: boolean;
  timedOut: boolean;
  requestError?: FlagRequestError | null;
  authRefusalLogged?: boolean;
}

/** Null on a server render (no window), where flag reads never wait. */
export function flagsPageState(): FlagsPageState | null {
  if (typeof window === 'undefined') return null;
  const holder = window as unknown as Record<
    string,
    FlagsPageState | undefined
  >;
  return (holder[FLAGS_PAGE_STATE_KEY] ??= { ready: false, timedOut: false });
}

/** modification wrote this page's flags map (handshake, or an SSE flags update). */
export function markFlagsReady(): void {
  const state = flagsPageState();
  if (state) state.ready = true;
}

/** A standard flag wait already hit its cap on this page; later standard waits answer at once. */
export function markFlagsWaitTimedOut(): void {
  const state = flagsPageState();
  if (state) state.timedOut = true;
}

export function flagsRequestError(): FlagRequestError | null {
  return flagsPageState()?.requestError ?? null;
}

export function setFlagsRequestError(error: FlagRequestError | null): void {
  const state = flagsPageState();
  if (state) state.requestError = error;
}

export type StoreRole = 'tracker' | 'modification';

export interface RawAssignment {
  experienceId: string;
  variantId: string | null;
  variantKey: string | null;
  control: boolean;
  stored: boolean;
  priority?: number | null;
  at: number;
  /** Row 61: rendered JSON-object body for a served non-control arm; absent for control. */
  body?: VariantBody | null;
  /** Row 61: experience selector name for public reads by name (variation-like). */
  selectorName?: string | null;
  /** Row 61: body reads product/feed roots; product-free pushes keep the handshake body. */
  productScoped?: boolean;
}

/** Row 61: the effective answer + rendered body for one experience on this page. */
export interface EffectiveVariantBody {
  body: VariantBody | null;
  variantKey: string | null;
  variantId: string | null;
  control: boolean;
  selectorName: string | null;
  productScoped: boolean;
  at: number;
}

/**
 * C-5.2 `frequency` state: each entry lists a displayable the server already counts as shown,
 * with the flag saying which gate it satisfies. `displayableId` is `ed:<experienceId>` or
 * `vd:<variantId>` (the kvrocks DisplayKey uses `ed`/`vd` plus the numeric id).
 */
export interface FrequencySeed {
  displayableId: string;
  once?: boolean;
  perVisit?: boolean;
}

export interface StoreKeys {
  contract: { v: number };
  ids: { profileId: string; sessionId: string; userId?: string };
  consent: { optIn: boolean; dnt: boolean };
  segments: { ids: number[]; at: number };
  answers: Record<string, { variantKey: string | null; at: number }>;
  arms: Record<string, string>;
  display: Record<string, { once?: boolean; visit?: string }>;
  /** Written by modification after the handshake (C-5.2); the tracker sends it on expose. */
  session: { token: string; expiresAt: string; clientToken: string };
  /** The flags served to this visitor (C-5.2 / C-5.3 `flags` map), always the full set; the server evaluates, the SDK never buckets. */
  flags: Record<
    string,
    {
      value: unknown;
      valueType?: string;
      variationId?: number;
      variant?: string | null;
      experienceId?: number;
    }
  >;
  /** Live flag keys and valueTypes from the config file's `flags[]` (C-35.4); no values. */
  flagDefs: Record<string, string>;
  /** Written by modification from the domain payload (C-5.1); the tracker reads it for `Product viewed`. */
  pagePatterns: PagePattern[];
  /** Raw server assignments (the effective `answers` map is rebuilt from these). */
  assignments: Record<string, RawAssignment>;
  /** Row 61: effective body + arm per experience, rebuilt by reconcile for every live change. */
  variantBodies: Record<string, EffectiveVariantBody>;
  /** Effective answer release order (priority ascending, nulls last, tie id). */
  answerOrder: string[];
  /** Push state stored for the next navigation or load; never swaps what is on screen. */
  pendingAssignments: Record<string, RawAssignment>;
  /**
   * True when `pendingAssignments` holds a FULL server set (SSE push or staged
   * handshake): promotion replaces raw wholesale. Absent/false (incl. legacy
   * persisted pending) means a partial delta (bridge adopt): promotion merges.
   */
  pendingAssignmentsFull: boolean;
  pendingSegments: { ids: number[]; at: number };
  pendingFrequency: FrequencySeed[];
  pendingTimezone: string;
  /** Project timezone from the handshake (decision 134); payload orgTimezone is only fallback. */
  timezone: string;
  orgTimezone: string;
  /** Flag experience targeting from the CDN payload, keyed by flag key. */
  flagTargets: Record<string, PayloadExperience>;
}

export type StoreKey = keyof StoreKeys;
export type StoreListener<T = unknown> = (value: T | null) => void;

export interface Store {
  readonly active: boolean;
  get<K extends StoreKey>(key: K): StoreKeys[K] | null;
  set<K extends StoreKey>(key: K, value: StoreKeys[K]): void;
  /** Written since this page loaded (any bundle or tab), not only left in storage by a previous view. */
  writtenThisLoad(key: StoreKey): boolean;
  remove(key: StoreKey): void;
  subscribe<K extends StoreKey>(
    key: K,
    cb: StoreListener<StoreKeys[K]>,
  ): () => void;
  claimRole(role: StoreRole, version: string): boolean;
  ownsRole(role: StoreRole): boolean;
  hasRole(role: StoreRole): boolean;
  releaseRole(role: StoreRole): void;
}

export interface StoreOptions {
  storage?: Storage;
  /** `null` simulates a server render: no window, nothing touched. */
  win?: Window | null;
  onWarn?: (message: string, detail?: unknown) => void;
}

type Registry = Partial<Record<StoreRole, string>>;

const NEWER_CONTRACT = /^intempt:v(\d+):contract$/;

function newInstanceId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createStore(options: StoreOptions = {}): Store {
  const warn = options.onWarn ?? ((m, d) => log.warn(m, d));
  const win: (Window & typeof globalThis) | null =
    options.win === undefined
      ? typeof window === 'undefined'
        ? null
        : window
      : (options.win as (Window & typeof globalThis) | null);

  let storage: Storage | null = null;
  if (win) {
    try {
      storage = options.storage ?? win.localStorage;
    } catch {
      storage = null;
    }
  }

  const prefix = `intempt:v${CONTRACT_VERSION}:`;
  const instance = newInstanceId();
  const listeners = new Map<string, Set<StoreListener>>();
  let active = Boolean(win);

  const rawGet = (name: string): string | null => {
    try {
      return storage ? storage.getItem(prefix + name) : null;
    } catch {
      return null;
    }
  };

  const parse = (raw: string | null): unknown => {
    if (raw === null) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };

  const written = new Set<string>();

  const notify = (name: string, value: unknown) => {
    if (value !== null) written.add(name);
    listeners.get(name)?.forEach((cb) => {
      try {
        cb(value);
      } catch (err) {
        warn('subscriber threw', err);
      }
    });
  };

  const newerMajorPresent = (): boolean => {
    if (!storage) return false;
    try {
      for (let i = 0; i < storage.length; i++) {
        const m = NEWER_CONTRACT.exec(storage.key(i) ?? '');
        if (m && Number(m[1]) > CONTRACT_VERSION) return true;
      }
    } catch {
      return false;
    }
    return false;
  };

  const registry = (): Registry | null => {
    if (!win) return null;
    const holder = win as unknown as Record<string, Registry | undefined>;
    return (holder[ROLE_REGISTRY_KEY] ??= {});
  };

  if (active && newerMajorPresent()) {
    active = false;
    warn(
      `a newer storage contract is present (> v${CONTRACT_VERSION}); this build stands down`,
    );
  }

  if (active && storage) {
    try {
      storage.setItem(
        `${prefix}contract`,
        JSON.stringify({ v: CONTRACT_VERSION }),
      );
    } catch {
      // storage is blocked; reads and writes below degrade to null / no-op
    }
  }

  const publish = (name: string, value: unknown) => {
    if (!win) return;
    win.dispatchEvent(
      new CustomEvent(STORE_BUS_EVENT, { detail: { name, value } }),
    );
  };

  if (active && win) {
    win.addEventListener(STORE_BUS_EVENT, ((e: CustomEvent) => {
      const d = e.detail as { name: string; value: unknown } | undefined;
      if (d) notify(d.name, d.value);
    }) as EventListener);
    win.addEventListener('storage', (e: StorageEvent) => {
      if (e.key === null) {
        listeners.forEach((_set, name) => notify(name, null));
        return;
      }
      if (!e.key.startsWith(prefix)) return;
      const name = e.key.slice(prefix.length);
      notify(name, parse(e.newValue));
    });
  }

  return {
    get active() {
      return active;
    },
    get(key) {
      if (!active) return null;
      return parse(rawGet(key)) as never;
    },
    set(key, value) {
      if (!active || !storage) return;
      try {
        storage.setItem(prefix + key, JSON.stringify(value));
      } catch {
        return;
      }
      publish(key, value);
    },
    remove(key) {
      if (!active || !storage) return;
      try {
        storage.removeItem(prefix + key);
      } catch {
        return;
      }
      publish(key, null);
    },
    writtenThisLoad(key) {
      return written.has(key);
    },
    subscribe(key, cb) {
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(cb as StoreListener);
      return () => {
        set.delete(cb as StoreListener);
      };
    },
    claimRole(role, version) {
      const reg = registry();
      if (!active || !reg) return false;
      if (reg[role] && reg[role] !== instance) {
        warn(`role "${role}" is already owned on this page; standing down`);
        return false;
      }
      reg[role] = instance;
      try {
        storage?.setItem(
          `${prefix}role:${role}`,
          JSON.stringify({ instance, version }),
        );
      } catch {
        // the window registry still holds the claim
      }
      return true;
    },
    ownsRole(role) {
      return registry()?.[role] === instance;
    },
    hasRole(role) {
      return Boolean(registry()?.[role]);
    },
    releaseRole(role) {
      const reg = registry();
      if (!reg || reg[role] !== instance) return;
      delete reg[role];
      try {
        storage?.removeItem(`${prefix}role:${role}`);
      } catch {
        // ignore
      }
    },
  };
}

let sharedStore: Store | null = null;

/** One store per bundle; created on first use so importing this module touches nothing (SSR). */
export function getSharedStore(): Store {
  return (sharedStore ??= createStore());
}

/** Tests only: drop the cached instance and the page-scoped flags state. */
export function resetSharedStore(): void {
  sharedStore = null;
  if (typeof window !== 'undefined') {
    delete (window as unknown as Record<string, unknown>)[FLAGS_PAGE_STATE_KEY];
  }
}
