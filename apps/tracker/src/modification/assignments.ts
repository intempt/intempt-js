import {
  markFlagsReady,
  type FrequencySeed,
  type RawAssignment,
  type Store,
  type StoreKeys,
} from './shared/store.ts';
import {
  applyFrequencySeeds,
  hasListedExperience,
  hasListedFlag,
  onHandshakeApplied,
  reconcile,
} from './targetingRuntime.ts';
import {
  MAX_TOTAL_VARIANT_BODY_BYTES,
  isVariantBodyObject,
  normalizeVariantBody,
  variantBodyBytes,
  type VariantBody,
} from './variantBodyLimits.ts';

/** contracts.md C-5.2 / C-5.3. The SDK stores what the server decided; it never buckets. */
export interface Assignment {
  experienceId: string | number;
  variantId: string | number | null;
  variantKey: string | null;
  control: boolean;
  stored: boolean;
  priority?: number | null;
  /** Row 61: rendered JSON-object variant body (absent/null for control). */
  body?: VariantBody | null;
  /** Row 61: selector name used for public reads by name. */
  selectorName?: string | null;
  /** Row 61: body reads product/feed roots; a product-free push keeps the handshake body. */
  productScoped?: boolean;
}

export type { FrequencySeed } from './shared/store.ts';

export interface HandshakeResponse {
  token: string;
  expiresAt: string | number;
  segments: number[];
  assignments: Assignment[];
  /** Project timezone (decision 134); payload orgTimezone is only a fallback. */
  timezone?: string;
  frequency?: FrequencySeed[];
  flags?: StoreKeys['flags'];
  stream?: { url: string; token: string };
}

export interface ApplyHandshakeOptions {
  /** Reconnect: store the response for the next navigation instead of swapping the page. */
  stage?: boolean;
  killedIds?: ReadonlySet<string>;
}

export function controlAssignment(
  raw: RawAssignment,
  now: number,
): RawAssignment {
  const out: RawAssignment = {
    ...raw,
    variantKey: null,
    variantId: null,
    control: true,
    stored: false,
    at: now,
  };
  delete out.body;
  delete out.productScoped;
  return out;
}

export function dropKilledFlags(
  flags: StoreKeys['flags'] | undefined,
  killedIds?: ReadonlySet<string>,
): StoreKeys['flags'] | undefined {
  if (
    !flags ||
    typeof flags !== 'object' ||
    !killedIds ||
    killedIds.size === 0
  ) {
    return flags;
  }
  const out: StoreKeys['flags'] = {};
  for (const [key, entry] of Object.entries(flags)) {
    const id =
      entry && typeof entry === 'object' ? entry.experienceId : undefined;
    if (id !== undefined && id !== null && killedIds.has(String(id))) continue;
    out[key] = entry;
  }
  return out;
}

function toRaw(a: Assignment, now: number): RawAssignment {
  const raw: RawAssignment = {
    experienceId: String(a.experienceId),
    variantId:
      a.variantId === null || a.variantId === undefined
        ? null
        : String(a.variantId),
    variantKey: a.variantKey,
    control: a.control,
    stored: a.stored,
    priority: a.priority ?? null,
    at: now,
  };
  if (a.body !== undefined) {
    const body = normalizeVariantBody(a.body);
    if (body) raw.body = body;
  }
  if (a.selectorName !== undefined) raw.selectorName = a.selectorName;
  if (a.productScoped === true) raw.productScoped = true;
  return raw;
}

interface MapAssignmentOptions {
  preserveProductScoped?: boolean;
  existing?: Record<string, RawAssignment>;
  preserveSameArmBody?: boolean;
}

function mapAssignments(
  assignments: Assignment[],
  now: number,
  options: MapAssignmentOptions = {},
): Record<string, RawAssignment> {
  const out: Record<string, RawAssignment> = {};
  for (const a of assignments) {
    const raw = toRaw(a, now);
    const previous = options.existing?.[raw.experienceId];
    if (options.preserveProductScoped && a.productScoped === true) {
      if (
        previous &&
        previous.variantId === raw.variantId &&
        previous.variantKey === raw.variantKey &&
        previous.body &&
        isVariantBodyObject(previous.body)
      ) {
        raw.body = previous.body;
      } else {
        // A product-free push body must not be applied to a product-scoped arm; wait for the
        // page's own handshake (plan.md 368 / 369.2).
        delete raw.body;
      }
    }
    // A live handshake/resync that names the same served arm without a rendered body (and the
    // same selector name) keeps what that arm already had; a new arm never inherits the old body.
    if (
      options.preserveSameArmBody &&
      previous &&
      !raw.control &&
      previous.variantId === raw.variantId &&
      previous.variantKey === raw.variantKey
    ) {
      if (raw.body === undefined && isVariantBodyObject(previous.body)) {
        raw.body = previous.body;
        if (previous.productScoped) raw.productScoped = true;
      }
      if (raw.selectorName === undefined) {
        raw.selectorName = previous.selectorName;
      }
    }
    out[raw.experienceId] = raw;
  }
  // Bound the localStorage copy: total bodies across the set stay under the total cap.
  let used = 0;
  for (const raw of Object.values(out)) {
    if (!raw.body) continue;
    const bytes = variantBodyBytes(raw.body);
    if (bytes === null || used + bytes > MAX_TOTAL_VARIANT_BODY_BYTES) {
      delete raw.body;
      continue;
    }
    used += bytes;
  }
  return out;
}

/** Plan 400 CDN guard: assignments for experiences missing from the loaded payload are dropped. */
function listedAssignments(
  store: Store,
  assignments: Assignment[],
): Assignment[] {
  return assignments.filter((a) => hasListedExperience(store, a.experienceId));
}

/**
 * The first event is the full state. A non-staged handshake replaces raw assignments, project
 * timezone, frequency seeds and flags, then reconciles effective `answers` (which releases
 * blocks); a staged handshake (reconnect) stores `pending*` state only and never swaps the page.
 */
export function applyHandshake(
  store: Store,
  res: HandshakeResponse,
  now: number = Date.now(),
  options: ApplyHandshakeOptions = {},
): void {
  if (options.stage === true) {
    store.set('pendingSegments', { ids: res.segments, at: now });
    store.set(
      'pendingAssignments',
      mapAssignments(listedAssignments(store, res.assignments), now),
    );
    store.set('pendingAssignmentsFull', true);
    store.set('pendingFrequency', res.frequency ?? []);
    if (typeof res.timezone === 'string' && res.timezone.trim() !== '') {
      store.set('pendingTimezone', res.timezone.trim());
    } else {
      store.remove('pendingTimezone');
    }
    applyFlags(store, dropKilledFlags(res.flags, options.killedIds));
    return;
  }
  store.remove('pendingSegments');
  store.remove('pendingAssignments');
  store.remove('pendingAssignmentsFull');
  store.remove('pendingFrequency');
  store.remove('pendingTimezone');
  store.set('segments', { ids: res.segments, at: now });
  store.set(
    'assignments',
    mapAssignments(listedAssignments(store, res.assignments), now, {
      existing: store.get('assignments') ?? {},
      preserveSameArmBody: true,
    }),
  );
  applyFrequencySeeds(store, res.frequency);
  // Timezone before applyFlags: a flag read woken by the flags write must see the project timezone.
  onHandshakeApplied(store, res.timezone);
  applyFlags(store, dropKilledFlags(res.flags, options.killedIds));
  reconcile(store, now, options.killedIds);
}

/** The server sends the FULL served set each time; a flag no longer served is simply absent. */
export function applyFlags(
  store: Store,
  flags: StoreKeys['flags'] | undefined,
): void {
  const listed: StoreKeys['flags'] = {};
  if (flags && typeof flags === 'object') {
    for (const [key, entry] of Object.entries(flags)) {
      if (hasListedFlag(store, key)) listed[key] = entry;
    }
  }
  // Before the write: subscribers on the `flags` event see readiness already set when it publishes.
  markFlagsReady();
  store.set('flags', listed);
}

/** Direct merge (tests / non-staged callers): applies immediately and reconciles. */
export function mergeAssignments(
  store: Store,
  assignments: Assignment[],
  now: number = Date.now(),
): void {
  const raw = { ...(store.get('assignments') ?? {}) };
  for (const a of listedAssignments(store, assignments)) {
    const item = toRaw(a, now);
    raw[item.experienceId] = item;
  }
  store.set('assignments', raw);
  reconcile(store, now);
}

/** SSE/bridge push path: merge into pending state for the next navigation or page load. */
export function stageAssignments(
  store: Store,
  assignments: Assignment[],
  now: number = Date.now(),
): void {
  const pending = { ...(store.get('pendingAssignments') ?? {}) };
  for (const a of listedAssignments(store, assignments)) {
    const item = toRaw(a, now);
    pending[item.experienceId] = item;
  }
  store.set('pendingAssignments', pending);
}

/**
 * SSE full-set path (C-5.3): the server sends the visitor's FULL assignment
 * set each time (segments event `arms`, assignments event `assignments`),
 * so pending is replaced wholesale — an id absent from the set is dropped,
 * mirroring `stageSegments`. The partial adopt path above stays a merge:
 * arrival order decides between them, never timestamp arbitration (S3).
 */
export function replaceStagedAssignments(
  store: Store,
  assignments: Assignment[],
  now: number = Date.now(),
): void {
  const existing =
    store.get('assignments') ?? store.get('pendingAssignments') ?? {};
  store.set(
    'pendingAssignments',
    mapAssignments(listedAssignments(store, assignments), now, {
      preserveProductScoped: true,
      existing,
    }),
  );
  store.set('pendingAssignmentsFull', true);
}

/**
 * Row 61 / plan.md 402 live push: apply a full assignment set immediately (no navigation
 * promotion needed), preserving the handshake body of a product-scoped push, and reconcile
 * effective answers/bodies live. Live state replaces any staged snapshot instead of mirroring it.
 */
export function applyAssignmentSetLive(
  store: Store,
  assignments: Assignment[],
  now: number = Date.now(),
  killedIds?: ReadonlySet<string>,
): Record<string, RawAssignment> {
  const existing = store.get('assignments') ?? {};
  const next = mapAssignments(listedAssignments(store, assignments), now, {
    preserveProductScoped: true,
    existing,
  });
  if (killedIds && killedIds.size > 0) {
    for (const id of Object.keys(next)) {
      if (killedIds.has(id)) next[id] = controlAssignment(next[id], now);
    }
  }
  store.set('assignments', next);
  store.remove('pendingAssignments');
  store.remove('pendingAssignmentsFull');
  reconcile(store, now, killedIds);
  return next;
}

export function applySegments(
  store: Store,
  ids: number[],
  now: number = Date.now(),
): void {
  store.set('segments', { ids, at: now });
}

export function getAssignment(
  store: Store,
  experienceId: string,
): { variantKey: string | null; variantId: string | null } | null {
  const answer = store.get('answers')?.[experienceId];
  if (!answer) return null;
  return {
    variantKey: answer.variantKey,
    variantId: store.get('arms')?.[experienceId] ?? null,
  };
}
