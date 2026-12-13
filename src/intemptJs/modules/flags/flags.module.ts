import {
  FlagContext,
  FlagDetail,
  FlagError,
  FlagErrorCode,
  FlagReadOptions,
  FlagReason,
} from '../../types/intemptJs.types.ts';
import { detectDevice } from '../../../shared/shared.utils.ts';
import { noEnrichRequested } from '../autoTracker/autoTracker.noEnrich.ts';
import { createLogger } from '../../../shared/logger/logger.ts';
import {
  BACKOFF_MAX_MS,
  BACKOFF_START_MS,
  FlagStream,
  openSse,
} from './flags.stream.ts';

const log = createLogger('Flags');

/** S11 and D19: one flag/choose timeout, 2 s, in every SDK. */
export const FLAG_TIMEOUT_MS = 2000;

/** `FlagAllRequest.keys` is `@Pattern("^[a-zA-Z0-9_-]*$")`, tightened here to reject the empty key. */
const KEY_PATTERN = /^[a-zA-Z0-9_-]+$/;

/** Bounded so a stream of distinct bad keys cannot grow memory (= intempt-swift `warnedMax`). */
const WARNED_MAX = 1_000;

type Served = {
  value: unknown;
  variationId?: number;
  valueType?: string;
  reason?: string;
  rule?: number;
  variant?: string;
};

type Who = { userId?: string; profileId?: string };

type Loaded = { flags: Map<string, Served> } | { error: FlagError };

type Entry = {
  who: Who;
  /** null until a load succeeded; a failed load is asked again by the next read. */
  flags: Map<string, Served> | null;
  load: Promise<Loaded> | null;
  /** Keys a `flags_changed` dropped and the reload has not answered yet; 'all' for a full reload. */
  dropped: Set<string> | 'all';
  /** Only the newest reload applies, so an older answer cannot bring back a key dropped after it. */
  version: number;
  /** Consecutive failed reloads; reset by an answer, so the backoff restarts after a recovery. */
  failures: number;
};

export type FlagsDeps = {
  baseUrl: string;
  organization: string;
  project: string;
  sourceId: string;
  writeKey: string;
  profileId: () => string;
  sessionId: () => string;
  optedIn: () => boolean;
  onError: (error: FlagError) => void;
};

const RELOAD_JITTER_MS = 1_000;

/**
 * A reload that keeps failing stops after this many retries: the keys stay dropped, so the next
 * `flags_changed` or the page becoming visible again asks for them once more.
 */
const RELOAD_RETRIES_MAX = 5;

/**
 * Flags for the page (PLAN.md §7 ruling 13): one `/flags/all` on load, reads answered from memory,
 * `/flags/expose` on the first read of each served flag per page view, and `/flags/stream` while
 * the page is visible. Imports only core (F33).
 */
export class FlagsModule {
  private readonly entries = new Map<string, Entry>();
  private readonly exposed = new Set<string>();
  private readonly warned = new Set<string>();
  private readonly stream: FlagStream;
  private authLogged = false;
  private watching = false;

  constructor(private readonly deps: FlagsDeps) {
    this.stream = new FlagStream({
      open: (handlers) =>
        openSse(this.url('stream'), this.authorization() ?? '', handlers),
      schedule: (ms, fn) => {
        setTimeout(fn, ms);
      },
      onChange: (keys) => this.changed(keys),
      onState: () => undefined,
      onReconnect: () => this.resume(),
    });
  }

  /** The page-load prefetch. Its failure is reported by the reads it fails, not here. */
  load(): void {
    if (!this.deps.optedIn()) return;
    const who = this.who();
    if (this.answerable(who)) void this.read(who);
  }

  /** A suspended or opted-out page holds no socket; the next visible + opted-in moment reopens. */
  pause(): void {
    this.stream.pause();
  }

  ready(timeoutMs?: number): Promise<void> {
    const load = this.entries.get(idOf(this.who()))?.load;
    if (!load) return Promise.resolve();
    const done = load.then(() => undefined);
    if (timeoutMs === undefined) return done;
    return Promise.race([
      done,
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  async detail<T>(
    key: string,
    context: FlagContext | undefined,
    defaultValue: T,
    options?: FlagReadOptions,
  ): Promise<FlagDetail<T>> {
    if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
      this.warnOnce(
        `key:${String(key)}`,
        `flag "${String(key)}" is not a valid key (^[a-zA-Z0-9_-]+$); returning the default`,
      );
      return this.coded(defaultValue, 'FLAG_NOT_FOUND');
    }
    if (!this.deps.optedIn()) return { value: defaultValue, reason: 'off' };
    const who = this.who(context);
    if (!this.answerable(who)) {
      this.warnOnce(
        'identity',
        `flag "${key}": context needs either userId, or a profileId; returning the default`,
      );
      return this.coded(defaultValue, 'TARGETING_KEY_MISSING');
    }

    const loaded = await this.read(who);
    if ('error' in loaded) {
      const error = { ...loaded.error, key };
      this.report(error);
      return { value: defaultValue, reason: 'error', error };
    }
    const served = loaded.flags.get(key);
    if (!served) return { value: defaultValue, reason: 'off' };
    if (!accepts(served.value, defaultValue)) {
      this.warnOnce(
        `type:${key}`,
        `flag "${key}" served a value of another type than the default; returning the default`,
      );
      return this.coded(defaultValue, 'TYPE_MISMATCH');
    }
    if (!options?.disableExposure && this.deps.optedIn())
      this.expose(who, key, served);

    const detail: FlagDetail<T> = {
      value: served.value as T,
      reason: (served.reason ?? 'targeted') as FlagReason,
    };
    if (served.variationId !== undefined)
      detail.variationId = served.variationId;
    if (served.valueType !== undefined) detail.valueType = served.valueType;
    if (served.rule !== undefined) detail.rule = served.rule;
    if (served.variant !== undefined) detail.variant = served.variant;
    return detail;
  }

  /**
   * Every served flag. Reading a key records its exposure once, as `variation` would; `Object.keys`
   * and `in` record nothing (= intempt-reactnative's allFlags Proxy, intempt-swift `FlagValues`).
   */
  async all(context?: FlagContext): Promise<Record<string, unknown>> {
    if (!this.deps.optedIn()) return {};
    const who = this.who(context);
    if (!this.answerable(who)) return {};
    const loaded = await this.read(who);
    if ('error' in loaded) {
      this.report({ ...loaded.error, key: null });
      return {};
    }
    const served = new Map(loaded.flags);
    const values: Record<string, unknown> = {};
    for (const [key, s] of served) values[key] = s.value;
    return new Proxy(values, {
      get: (target, property, receiver) => {
        const s = typeof property === 'string' ? served.get(property) : null;
        if (s && this.deps.optedIn()) this.expose(who, property as string, s);
        return Reflect.get(target, property, receiver);
      },
    });
  }

  private read(who: Who): Promise<Loaded> {
    const id = idOf(who);
    const existing = this.entries.get(id);
    if (existing?.flags) return Promise.resolve({ flags: existing.flags });
    if (existing?.load) return existing.load;
    const entry: Entry = existing ?? {
      who,
      flags: null,
      load: null,
      dropped: new Set(),
      version: 0,
      failures: 0,
    };
    this.entries.set(id, entry);
    const load = this.request(who).then((loaded) => {
      if (entry.load === load) entry.load = null;
      if ('flags' in loaded) {
        entry.flags = loaded.flags;
        this.connect();
      }
      return loaded;
    });
    entry.load = load;
    return load;
  }

  private async request(who: Who, keys?: string[]): Promise<Loaded> {
    const authorization = this.authorization();
    if (!authorization) return { error: { key: null, kind: 'bad_request' } };
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), FLAG_TIMEOUT_MS);
    try {
      const body: Record<string, unknown> = this.identified(who);
      if (keys) body.keys = keys;
      const response = await fetch(this.url('all'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authorization,
        },
        body: JSON.stringify(body),
        signal: abort.signal,
      });
      if (!response?.ok) {
        const status = response?.status;
        return { error: { key: null, kind: kindOf(status), status } };
      }
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch (error) {
        if (abort.signal.aborted) throw error;
        return { error: { key: null, kind: 'parse' } };
      }
      const flags = (parsed as { flags?: unknown } | null)?.flags;
      if (!Array.isArray(flags)) return { error: { key: null, kind: 'parse' } };
      const map = new Map<string, Served>();
      for (const flag of flags as Array<Record<string, unknown> | null>) {
        // A null value is "nothing served", so the caller's default applies (FlagValue.value).
        if (!flag || typeof flag.key !== 'string' || !flag.key) continue;
        if (flag.value === null || flag.value === undefined) continue;
        map.set(flag.key, {
          value: flag.value,
          variationId: numberOrUndefined(flag.variationId),
          valueType: stringOrUndefined(flag.valueType),
          reason: stringOrUndefined(flag.reason),
          rule: numberOrUndefined(flag.rule),
          variant: stringOrUndefined(flag.variant),
        });
      }
      return { flags: map };
    } catch {
      return {
        error: {
          key: null,
          kind: abort.signal.aborted ? 'timeout' : 'network',
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fire-and-forget: the read was already answered, so a lost exposure costs one data point and
   * never a value or a wait. Not an `onFlagError`: no read failed (= intempt-swift).
   */
  private expose(who: Who, key: string, served: Served): void {
    // `FlagExposeRequest.variationId` is @NotNull: without one there is nothing to record.
    if (served.variationId === undefined) return;
    const id = `${idOf(who)}|${key}|${served.variationId}`;
    if (this.exposed.has(id)) return;
    this.exposed.add(id);
    const authorization = this.authorization();
    if (!authorization) return;
    const body: Record<string, unknown> = {
      ...this.identified(who),
      key,
      variationId: served.variationId,
    };
    const sessionId = this.deps.sessionId();
    if (sessionId) body.sessionId = sessionId;
    if (noEnrichRequested()) body.noEnrich = true;
    const lost = (reason: string) =>
      this.warnOnce(
        `expose:${reason}`,
        `flag exposure for "${key}" was not recorded (${reason}); further ${reason} failures are not logged`,
      );
    try {
      fetch(this.url('expose'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authorization,
        },
        body: JSON.stringify(body),
        // The read that triggers it is often the click that leaves the page.
        keepalive: true,
      }).then(
        (response) => {
          if (!response?.ok) lost(kindOf(response?.status));
        },
        () => lost('network'),
      );
    } catch {
      lost('network');
    }
  }

  private changed(keys: string[]): void {
    for (const entry of this.entries.values()) {
      if (!entry.flags) continue;
      // The served values stay readable until the reload answers: dropping them here would turn
      // every key into its default whenever that reload fails (timeout, 5xx, 401).
      if (keys.length === 0) entry.dropped = 'all';
      else
        for (const key of keys)
          if (entry.dropped !== 'all') entry.dropped.add(key);
      // Invalidates a reload already in flight: its answer would clear keys it never asked for.
      entry.version++;
      this.reload(entry);
    }
  }

  /**
   * Events missed while hidden or while the stream was down cannot be replayed (no Last-Event-ID),
   * so a page coming back, or a stream reconnecting, reloads everything.
   */
  private resume(): void {
    for (const entry of this.entries.values()) {
      if (!entry.flags) continue;
      entry.dropped = 'all';
      entry.version++;
      this.reload(entry);
    }
  }

  /** Spread over up to RELOAD_JITTER_MS so one change does not make every page reload at once. */
  private reload(entry: Entry): void {
    setTimeout(() => this.refresh(entry), Math.random() * RELOAD_JITTER_MS);
  }

  private refresh(entry: Entry): void {
    if (!this.deps.optedIn()) return;
    const version = ++entry.version;
    const keys = entry.dropped === 'all' ? undefined : [...entry.dropped];
    void this.request(entry.who, keys).then((loaded) => {
      if (entry.version !== version) return;
      if ('error' in loaded) return this.retry(entry);
      entry.failures = 0;
      if (!keys || !entry.flags) {
        entry.flags = loaded.flags;
        entry.dropped = new Set();
        return;
      }
      for (const key of keys) {
        const served = loaded.flags.get(key);
        if (served) entry.flags.set(key, served);
        else entry.flags.delete(key);
        if (entry.dropped !== 'all') entry.dropped.delete(key);
      }
    });
  }

  /** The keys stay dropped; backoff with jitter, as the stream's, so a down server is not hammered. */
  private retry(entry: Entry): void {
    if (entry.failures >= RELOAD_RETRIES_MAX) return;
    const delay = Math.min(
      BACKOFF_START_MS * 2 ** entry.failures++,
      BACKOFF_MAX_MS,
    );
    setTimeout(
      () => this.refresh(entry),
      Math.round(delay * (0.5 + Math.random() / 2)),
    );
  }

  private connect(): void {
    // A read after `optIn()` is what first opens the stream for a visitor who loaded opted out.
    this.watchVisibility();
    if (
      this.deps.optedIn() &&
      this.authorization() &&
      document.visibilityState !== 'hidden'
    )
      this.stream.start();
  }

  private watchVisibility(): void {
    if (this.watching) return;
    this.watching = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') return this.stream.pause();
      if (!this.deps.optedIn()) return;
      if (![...this.entries.values()].some((e) => e.flags)) return;
      this.connect();
      this.resume();
    });
  }

  /**
   * The SDK's own profile id unless the caller supplied one; no userId is added (= intempt-swift
   * `resolvedFlagContext`): the profile id survives sign-in, so the assignment stays stable.
   */
  private who(context?: FlagContext): Who {
    const who: Who = {};
    const profileId = context?.profileId || this.deps.profileId();
    if (profileId) who.profileId = profileId;
    if (context?.userId) who.userId = context.userId;
    return who;
  }

  /** The routes answer 400 unless there is a userId, or a profileId together with a sourceId. */
  private answerable(who: Who): boolean {
    return !!who.userId || (!!who.profileId && !!this.deps.sourceId);
  }

  /** choose-api's `Identification`, which the flag routes share. */
  private identified(who: Who): Record<string, unknown> {
    const identification: Record<string, unknown> = {
      sourceId: this.deps.sourceId,
    };
    if (who.profileId) identification.profileId = who.profileId;
    if (who.userId) identification.userId = who.userId;
    // `ExperienceDevice` reads the lowercase wire value; expose re-runs the assignment with it,
    // so all and expose must send the same one.
    return { identification, device: detectDevice() };
  }

  private url(route: 'all' | 'expose' | 'stream'): string {
    const { baseUrl, organization, project } = this.deps;
    return `${baseUrl}/${organization}/projects/${project}/flags/${route}`;
  }

  /** null when the write key cannot be encoded: `btoa` throws on a non-Latin1 key. */
  private authorization(): string | null {
    try {
      const [username, password] = String(this.deps.writeKey ?? '').split('.');
      if (!username || !password) return null;
      return `Basic ${btoa(`${username}:${password}`)}`;
    } catch {
      return null;
    }
  }

  private coded<T>(defaultValue: T, errorCode: FlagErrorCode): FlagDetail<T> {
    return { value: defaultValue, reason: 'error', errorCode };
  }

  private report(error: FlagError): void {
    if (error.kind === 'auth') {
      const message = `[intempt] /flags rejected the write key of source ${this.deps.sourceId} (${error.status}); flags return their defaults`;
      if (this.authLogged) log.debug(message);
      else log.error(message);
      this.authLogged = true;
    } else {
      log.warn('flag read failed, using the default', error);
    }
    try {
      this.deps.onError(error);
    } catch (hookError) {
      log.error('onFlagError hook threw', hookError);
    }
  }

  private warnOnce(id: string, message: string): void {
    if (this.warned.has(id)) return;
    if (this.warned.size >= WARNED_MAX) this.warned.clear();
    this.warned.add(id);
    log.warn(message);
  }
}

function idOf(who: Who): string {
  return JSON.stringify([who.userId ?? null, who.profileId ?? null]);
}

/** 408 is the gateway's timeout and 429 the service's capacity (= intempt-swift/-node mapping). */
function kindOf(status: number | undefined): FlagError['kind'] {
  if (status === 401 || status === 403) return 'auth';
  if (status === 408) return 'timeout';
  if (status === 429 || (status !== undefined && status >= 500))
    return 'server';
  return 'bad_request';
}

/**
 * PLAN §7 ruling 15: the default types the read. A boolean, string or number default wants that
 * type; an object or array default wants JSON; a null or undefined default accepts anything.
 */
function accepts(value: unknown, defaultValue: unknown): boolean {
  if (defaultValue === null || defaultValue === undefined) return true;
  if (typeof defaultValue === 'object')
    return typeof value === 'object' && value !== null;
  if (typeof defaultValue === 'number')
    return typeof value === 'number' && Number.isFinite(value);
  return typeof value === typeof defaultValue;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
