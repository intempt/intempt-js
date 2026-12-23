import type {
  FlagContext,
  FlagDetail,
  FlagError,
  FlagErrorCode,
  FlagReadOptions,
  FlagReason,
} from '../../types/intemptJs.types.ts';
import {
  flagsPageState,
  flagsRequestError,
  getSharedStore,
  markFlagsWaitTimedOut,
} from '../../../modification/shared/store.ts';
import { dispatchExposure } from '../../../modification/shared/events.ts';
import { flagTargetingApplies } from '../../../modification/flagTargeting.ts';
import { hasListedFlag } from '../../../modification/targetingRuntime.ts';

/** A flag read waits this long for this page's first handshake flags map, then answers defaults. */
export const FLAG_WAIT_MS = 2000;

/**
 * Flags on the short-token path: the keys and types come from the config file's `flags[]` and the
 * values from the server-evaluated handshake/stream `flags` map, both through the shared store
 * (contracts.md C-35.4, C-5.2). Nothing is requested here and nothing is bucketed.
 *
 * A read before this page's first flags map lands waits for it, at most {@link FLAG_WAIT_MS}; once
 * a standard wait has hit that cap on a tracker-only page, later waits answer at once.
 */
export class TokenFlags {
  private readonly exposed = new Set<string>();

  constructor(
    private readonly optedIn: () => boolean,
    private readonly reportError?: (error: FlagError) => void,
  ) {}

  /** A failed flag request only falls back to an error while no flags map was ever served here. */
  private requestFailed(key: string | null): FlagError | null {
    const failure = flagsRequestError();
    if (!failure || flagsPageState()?.ready === true) return null;
    return {
      key,
      kind: failure.kind,
      ...(failure.status !== undefined ? { status: failure.status } : {}),
    };
  }

  load(): void {}
  pause(): void {}

  /**
   * Resolves when this page's first flags map lands (handshake C-5.2 or a stream state push), or after
   * `timeoutMs` when modification never writes one. Never rejects. A standard wait that hits its
   * cap is remembered for the page; SSR (no window) and an inactive store answer at once.
   */
  ready(timeoutMs: number = FLAG_WAIT_MS): Promise<void> {
    const store = getSharedStore();
    const state = flagsPageState();
    if (!store.active || !state || state.ready || state.timedOut) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      let off = () => {};
      function finish(timedOut: boolean): void {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        off();
        if (timedOut && timeoutMs >= FLAG_WAIT_MS) markFlagsWaitTimedOut();
        resolve();
      }
      const timer = setTimeout(() => finish(true), timeoutMs);
      off = store.subscribe('flags', () => {
        if (state.ready) finish(false);
      });
      if (state.ready) finish(false);
    });
  }

  async detail<T>(
    key: string,
    _context: FlagContext | undefined,
    defaultValue: T,
    options?: FlagReadOptions,
  ): Promise<FlagDetail<T>> {
    if (!this.optedIn()) return { value: defaultValue, reason: 'off' };
    await this.ready();
    if (!this.optedIn()) return { value: defaultValue, reason: 'off' };
    const failed = this.requestFailed(key);
    if (failed) {
      this.reportError?.(failed);
      return { value: defaultValue, reason: 'error', error: failed };
    }
    const store = getSharedStore();
    const served = store.get('flags')?.[key];
    const declared = store.get('flagDefs')?.[key];
    if (!served && declared === undefined)
      return coded(defaultValue, 'FLAG_NOT_FOUND');
    if (!hasListedFlag(store, key))
      return { value: defaultValue, reason: 'off' };
    if (!served) return { value: defaultValue, reason: 'off' };
    if (!flagTargetingApplies(key, served.variationId, store)) {
      return { value: defaultValue, reason: 'not_targeted' };
    }
    const type = declared ?? served.valueType;
    const value = coerce(served.value, type);
    if (value === undefined || !accepts(value, defaultValue)) {
      return coded(defaultValue, 'TYPE_MISMATCH');
    }
    const detail: FlagDetail<T> = {
      value: value as T,
      reason: 'targeted' as FlagReason,
    };
    if (served.variationId !== undefined) {
      detail.variationId = served.variationId;
      // The read is the render: the caller is using the value now (plan.md item 95). `all()` hands
      // back a plain object, so it cannot tell which values get used and records nothing.
      const exposure = `${served.variationId}:${key}`;
      if (!options?.disableExposure && !this.exposed.has(exposure)) {
        this.exposed.add(exposure);
        dispatchExposure({
          kind: 'flag',
          flagKey: key,
          variationId: served.variationId,
        });
      }
    }
    if (type !== undefined) detail.valueType = type;
    if (typeof served.variant === 'string') detail.variant = served.variant;
    return detail;
  }

  async all(_context?: FlagContext): Promise<Record<string, unknown>> {
    if (!this.optedIn()) return {};
    await this.ready();
    if (!this.optedIn()) return {};
    const failed = this.requestFailed(null);
    if (failed) {
      this.reportError?.(failed);
      return {};
    }
    return this.snapshot();
  }

  /**
   * Subscribe to live flag changes (handshake or stream push). The listener receives the
   * current served flag values (`all()` shape) whenever the flags map, definitions or payload
   * targeting change. Returns an unsubscribe function; a throwing listener is ignored.
   */
  onChange(listener: (flags: Record<string, unknown>) => void): () => void {
    const store = getSharedStore();
    const notify = (): void => {
      try {
        listener(this.optedIn() ? this.snapshot() : {});
      } catch {
        // a listener must never break the store update
      }
    };
    const offs = (['flags', 'flagDefs', 'flagTargets'] as const).map((key) =>
      store.subscribe(key, notify),
    );
    return () => {
      for (const off of offs) off();
    };
  }

  private snapshot(): Record<string, unknown> {
    const store = getSharedStore();
    const flags = store.get('flags') ?? {};
    const defs = store.get('flagDefs') ?? {};
    const out: Record<string, unknown> = {};
    for (const [key, s] of Object.entries(flags)) {
      if (!hasListedFlag(store, key)) continue;
      if (!flagTargetingApplies(key, s.variationId, store)) continue;
      const v = coerce(s.value, defs[key] ?? s.valueType);
      if (v !== undefined) out[key] = v;
    }
    return out;
  }
}

function coded<T>(value: T, errorCode: FlagErrorCode): FlagDetail<T> {
  return { value, reason: 'error', errorCode };
}

/** Validates a served value against its declared valueType; `undefined` = unusable. */
function coerce(value: unknown, type: string | undefined): unknown {
  switch (type) {
    case 'boolean':
      if (typeof value === 'boolean') return value;
      if (value === 'true') return true;
      if (value === 'false') return false;
      return undefined;
    case 'number': {
      const n =
        typeof value === 'string' && value.trim() !== ''
          ? Number(value)
          : value;
      return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
    }
    case 'string':
      return typeof value === 'string' ? value : undefined;
    case 'json':
      return value === undefined ? undefined : value;
    default:
      return value === undefined ? undefined : value;
  }
}

/** Same rule as the legacy module: the caller's default fixes the type it accepts. */
function accepts(value: unknown, defaultValue: unknown): boolean {
  if (defaultValue === null || defaultValue === undefined) return true;
  if (typeof defaultValue === 'object')
    return typeof value === 'object' && value !== null;
  if (typeof defaultValue === 'number')
    return typeof value === 'number' && Number.isFinite(value);
  return typeof value === typeof defaultValue;
}
