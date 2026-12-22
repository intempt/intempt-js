import type {
  DomainPayload,
  PayloadExperience,
  PayloadVariant,
} from './payload.types.ts';
import type {
  EffectiveVariantBody,
  FrequencySeed,
  RawAssignment,
  Store,
  StoreKeys,
} from './shared/store.ts';
import { isVariantBodyObject, type VariantBody } from './variantBodyLimits.ts';
import { modificationDevice } from './device.ts';
import { readPreview } from './shared/preview.ts';
import { shouldDisplay, markDisplayed } from './frequency.ts';
import {
  experienceApplies,
  variantApplies,
  type TargetingContext,
} from './targeting.ts';

/** Server parity for the returning-visitor handshake context wait (plan 3 s cap). */
export const TARGETING_WAIT_MS = 3000;

type FrequencyState = 'waiting' | 'ready' | 'fallback';
type DisplayMode = PayloadExperience['display'] | undefined;

interface TargetingPageState {
  payload: DomainPayload | null;
  handshakeApplied: boolean;
  timezoneReady: boolean;
  timezoneFallback: boolean;
  frequencyReady: FrequencyState;
  timezoneTimer: ReturnType<typeof setTimeout> | null;
  frequencyTimer: ReturnType<typeof setTimeout> | null;
  waiters: Set<() => void>;
  /** Timestamp of the last reconcile, shared by gate checks for boundary parity. */
  lastNow: number;
  /** Experiences whose served arm does not apply on this page: they render control with no exposure. */
  notApplicable: Set<string>;
  /** Gate keys spent by what this view rendered; their frequency gate must not drop it. */
  rendered: Set<string>;
  renderedView: string;
}

const states = new WeakMap<Store, TargetingPageState>();
const liveStates = new Set<TargetingPageState>();

function state(store: Store): TargetingPageState {
  let s = states.get(store);
  if (!s) {
    s = {
      payload: null,
      handshakeApplied: false,
      timezoneReady: false,
      timezoneFallback: false,
      frequencyReady: 'waiting',
      timezoneTimer: null,
      frequencyTimer: null,
      waiters: new Set(),
      lastNow: Date.now(),
      notApplicable: new Set(),
      rendered: new Set(),
      renderedView: '',
    };
    states.set(store, s);
    liveStates.add(s);
  }
  return s;
}

function notify(s: TargetingPageState): void {
  for (const waiter of Array.from(s.waiters)) {
    try {
      waiter();
    } catch {
      // a waiter must never break the store update
    }
  }
}

/**
 * A plain anchor hash is the same view; a hash route is not. Compared on use: a `locationchange`
 * listener added here would run after the ones that already reconcile.
 */
export function currentView(): string {
  return globalThis.location?.href.replace(/#(?![/!]).*/, '') ?? '';
}

function forgetPreviousView(s: TargetingPageState): void {
  const view = currentView();
  if (s.renderedView === view) return;
  s.renderedView = view;
  s.rendered.clear();
}

function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
  if (timer !== null) clearTimeout(timer);
  return null;
}

/** Tests only: drop page state and timers. */
export function resetTargetingRuntime(store?: Store): void {
  if (store) {
    const s = states.get(store);
    if (s) {
      clearTimer(s.timezoneTimer);
      clearTimer(s.frequencyTimer);
      states.delete(store);
      liveStates.delete(s);
      s.payload = null;
      notify(s);
      s.waiters.clear();
    }
    return;
  }
  for (const s of liveStates) {
    clearTimer(s.timezoneTimer);
    clearTimer(s.frequencyTimer);
    s.payload = null;
    s.notApplicable.clear();
    notify(s);
    s.waiters.clear();
  }
  liveStates.clear();
}

export function setRuntimePayload(
  store: Store,
  payload: DomainPayload | null,
): void {
  state(store).payload = payload;
}

function payloadHas(
  store: Store,
  match: (experience: PayloadExperience) => boolean,
): boolean {
  const experiences = state(store).payload?.experiences;
  return !experiences || experiences.some(match);
}

export function hasListedExperience(
  store: Store,
  id: string | number,
): boolean {
  return payloadHas(store, (e) => String(e.id) === String(id));
}

export function hasListedFlag(store: Store, key: string): boolean {
  if (payloadHas(store, (e) => e.key === key)) return true;
  const payload = state(store).payload;
  return (
    payload !== null &&
    Array.isArray(payload.flags) &&
    payload.flags.some((f) => f?.kind === 'flag' && f.key === key)
  );
}

/** Writes the payload's flag defs/targets, timezone, page patterns and runtime payload. */
export function applyPayloadMetadata(
  store: Store,
  body: DomainPayload,
  initial = true,
): void {
  const flagDefs: Record<string, string> = {};
  if (Array.isArray(body.flags)) {
    for (const f of body.flags) {
      if (f?.kind === 'flag' && typeof f.key === 'string') {
        flagDefs[f.key] = String(f.valueType);
      }
    }
  }
  const flagTargets: Record<string, PayloadExperience> = {};
  for (const e of body.experiences) {
    const key = e.key;
    if (typeof key === 'string' && key) {
      flagTargets[key] = e;
      if (typeof e.valueType === 'string' && e.valueType) {
        flagDefs[key] = e.valueType;
      }
    }
  }
  setRuntimePayload(store, body);
  store.set('flagDefs', flagDefs);
  store.set('flagTargets', flagTargets);
  const timezone = body.orgTimezone?.trim();
  if (timezone) store.set('orgTimezone', timezone);
  else if (initial) store.set('orgTimezone', '');
  if (initial) store.remove('timezone');
  if (body.pagePatterns) store.set('pagePatterns', body.pagePatterns);
  else store.remove('pagePatterns');
}

/** Drops stored raw assignments and flags that the loaded payload no longer lists. */
export function pruneToPayload(store: Store): void {
  if (!state(store).payload) return;
  for (const key of ['assignments', 'pendingAssignments'] as const) {
    const records = store.get(key);
    if (!records) continue;
    const kept: Record<string, RawAssignment> = {};
    for (const id in records) {
      if (hasListedExperience(store, id)) kept[id] = records[id]!;
    }
    store.set(key, kept);
  }
  const flags = store.get('flags');
  if (flags) {
    const kept: StoreKeys['flags'] = {};
    for (const key in flags) {
      if (hasListedFlag(store, key)) kept[key] = flags[key]!;
    }
    store.set('flags', kept);
  }
}

/** Live CDN refresh: rebuild metadata, prune dropped entries and reconcile the open page. */
export function applyRefreshedPayload(store: Store, body: DomainPayload): void {
  applyPayloadMetadata(store, body, false);
  pruneToPayload(store);
  reconcile(store);
}

export function hasHandshakeApplied(store: Store): boolean {
  return state(store).handshakeApplied;
}

/** First non-staged handshake: write the project timezone before flags become readable. */
export function onHandshakeApplied(store: Store, timezone?: string): void {
  const s = state(store);
  s.handshakeApplied = true;
  if (typeof timezone === 'string' && timezone.trim() !== '') {
    store.set('timezone', timezone.trim());
    s.timezoneReady = true;
    s.timezoneFallback = false;
  } else {
    // Older backend without timezone: fall back to the payload orgTimezone without a wait.
    s.timezoneReady = true;
    s.timezoneFallback = true;
  }
  s.timezoneTimer = clearTimer(s.timezoneTimer);
  s.frequencyReady = 'ready';
  s.frequencyTimer = clearTimer(s.frequencyTimer);
  notify(s);
}

export function applyFrequencySeeds(
  store: Store,
  seeds: FrequencySeed[] | undefined,
): void {
  if (!seeds || seeds.length === 0) return;
  const consent = store.get('consent');
  if (consent && (consent.optIn === false || consent.dnt)) return;
  const sessionId = store.get('ids')?.sessionId;
  const display = { ...(store.get('display') ?? {}) };
  let touched = false;
  for (const f of seeds) {
    const entry = { ...(display[f.displayableId] ?? {}) };
    if (f.once) entry.once = true;
    if (f.perVisit && sessionId) entry.visit = sessionId;
    display[f.displayableId] = entry;
    touched = true;
  }
  if (touched) store.set('display', display);
}

/** Seed raw assignments from legacy stored `answers`/`arms` on first load. */
export function seedFromStoredAnswers(store: Store): void {
  if (store.get('assignments') !== null) return;
  const answers = store.get('answers');
  if (!answers) return;
  const arms = store.get('arms') ?? {};
  const raw: Record<string, RawAssignment> = {};
  for (const [experienceId, answer] of Object.entries(answers)) {
    const id = String(experienceId);
    const arm = arms[experienceId];
    raw[id] = {
      experienceId: id,
      variantId: arm === undefined || arm === null ? null : String(arm),
      variantKey: answer.variantKey,
      control: answer.variantKey === null,
      stored: false,
      priority: null,
      at: answer.at,
    };
  }
  store.set('assignments', raw);
}

/**
 * Apply persisted push state on the next navigation or page load. A FULL
 * pending set (SSE push / staged handshake, `pendingAssignmentsFull`) IS the
 * new raw set — ids absent from it are dropped (S3). A partial pending set
 * (bridge adopt delta, or legacy persisted state without the flag) merges
 * over raw. No pending set means no push since the last promotion — raw
 * stays untouched (legacy seeded answers survive).
 */
export function promotePending(store: Store): boolean {
  let changed = false;
  const pending = store.get('pendingAssignments');
  if (pending) {
    const raw: Record<string, RawAssignment> =
      store.get('pendingAssignmentsFull') === true
        ? {}
        : { ...(store.get('assignments') ?? {}) };
    for (const [id, assignment] of Object.entries(pending)) {
      const experienceId = String(assignment.experienceId ?? id);
      raw[experienceId] = {
        ...assignment,
        experienceId,
        variantId:
          assignment.variantId === null || assignment.variantId === undefined
            ? null
            : String(assignment.variantId),
      };
    }
    store.set('assignments', raw);
    store.remove('pendingAssignments');
    store.remove('pendingAssignmentsFull');
    changed = true;
  }
  const segments = store.get('pendingSegments');
  if (segments) {
    store.set('segments', segments);
    store.remove('pendingSegments');
    changed = true;
  }
  const s = state(store);
  const frequency = store.get('pendingFrequency');
  if (frequency) {
    applyFrequencySeeds(store, frequency);
    store.remove('pendingFrequency');
    s.frequencyReady = 'ready';
    s.frequencyTimer = clearTimer(s.frequencyTimer);
    changed = true;
  }
  const timezone = store.get('pendingTimezone');
  if (timezone) {
    store.set('timezone', timezone);
    s.timezoneReady = true;
    s.timezoneFallback = false;
    s.timezoneTimer = clearTimer(s.timezoneTimer);
    store.remove('pendingTimezone');
    changed = true;
  }
  if (changed) notify(s);
  return changed;
}

export function buildContext(
  store: Store,
  now: Date = new Date(),
): TargetingContext {
  const s = state(store);
  const timezone =
    store.get('timezone') ??
    store.get('orgTimezone') ??
    s.payload?.orgTimezone ??
    '';
  return {
    url:
      typeof window !== 'undefined' && window.location
        ? window.location.href
        : '',
    device: modificationDevice(),
    now,
    timezone,
    segmentIds: store.get('segments')?.ids ?? [],
  };
}

function findExperience(
  payload: DomainPayload,
  experienceId: string | number,
): PayloadExperience | undefined {
  return payload.experiences.find((e) => String(e.id) === String(experienceId));
}

function findVariant(
  exp: PayloadExperience,
  raw: RawAssignment,
): PayloadVariant | undefined {
  if (raw.variantId) {
    const byId = exp.variants.find(
      (v) => String(v.id) === String(raw.variantId),
    );
    if (byId) return byId;
  }
  if (raw.variantKey !== null) {
    return exp.variants.find((v) => v.key === raw.variantKey);
  }
  return undefined;
}

function needsTimezoneGate(
  exp: PayloadExperience,
  variant: PayloadVariant | undefined,
): boolean {
  return Boolean(exp.timeWindow || variant?.timeWindow);
}

interface ResolvedAnswer {
  key: string | null;
  variant: PayloadVariant | undefined;
  variantId: string | null;
}

/**
 * The answer this page renders. The server's assigned variant when it applies here; otherwise
 * control. Row 61 / MAP-BODY-61-R1 4.7: the server renders one body for the served arm, so a
 * local personalization fall-through to another variant key has no body and resolves to control.
 */
function resolveAnswer(
  raw: RawAssignment,
  variant: PayloadVariant | undefined,
  ctx: TargetingContext,
): ResolvedAnswer {
  const rawVariantId =
    raw.variantId === null || raw.variantId === undefined
      ? null
      : String(raw.variantId);
  if (
    raw.variantKey === null ||
    (variant !== undefined && variantApplies(variant, ctx))
  ) {
    return { key: raw.variantKey, variant, variantId: rawVariantId };
  }
  return { key: null, variant: undefined, variantId: null };
}

function isFrequencyMode(mode: string | undefined): boolean {
  return mode === 'once' || mode === 'once_per_visit';
}

function ensureFrequencyTimer(store: Store, s: TargetingPageState): void {
  if (s.frequencyTimer !== null) return;
  s.frequencyTimer = setTimeout(() => {
    s.frequencyTimer = null;
    s.frequencyReady = 'fallback';
    notify(s);
    reconcile(store);
  }, TARGETING_WAIT_MS);
}

function ensureTimezoneTimer(store: Store, s: TargetingPageState): void {
  if (s.timezoneTimer !== null) return;
  s.timezoneTimer = setTimeout(() => {
    s.timezoneTimer = null;
    s.timezoneFallback = true;
    notify(s);
    reconcile(store);
  }, TARGETING_WAIT_MS);
}

function compareCandidates(
  a: { id: string; priority: number | null },
  b: { id: string; priority: number | null },
): number {
  if (a.priority === null && b.priority !== null) return 1;
  if (b.priority === null && a.priority !== null) return -1;
  if (a.priority !== null && b.priority !== null && a.priority !== b.priority) {
    return a.priority - b.priority;
  }
  return a.id.localeCompare(b.id, undefined, { numeric: true });
}

interface Candidate {
  id: string;
  priority: number | null;
  answer: { variantKey: string | null; at: number };
  variantId: string | null;
  body: VariantBody | null;
  selectorName: string | null;
  productScoped: boolean;
}

/**
 * Rebuilds the effective `answers`/`arms` for the current page from raw server assignments,
 * payload targeting, page preview, frequency state and project timezone. Pure CPU + store.
 */
export function reconcile(
  store: Store,
  nowMs: number = Date.now(),
  killedIds?: ReadonlySet<string>,
): void {
  if (!store.active) return;
  const s = state(store);
  s.lastNow = nowMs;
  s.notApplicable.clear();
  forgetPreviousView(s);
  const payload = s.payload;
  const now = new Date(nowMs);
  const rawMap = store.get('assignments') ?? {};
  const candidates: Candidate[] = [];

  for (const raw of Object.values(rawMap)) {
    const id = String(raw.experienceId);
    const exp = payload ? findExperience(payload, id) : undefined;
    if (payload && !exp) continue; // absent from the loaded CDN config is never rendered
    if (killedIds?.has(id)) {
      s.notApplicable.add(id);
      candidates.push({
        id,
        priority: raw.priority ?? null,
        answer: { variantKey: null, at: raw.at },
        variantId: null,
        body: null,
        selectorName: raw.selectorName ?? null,
        productScoped: false,
      });
      continue;
    }
    const rawVariantId =
      raw.variantId === null || raw.variantId === undefined
        ? null
        : String(raw.variantId);
    if (!payload) {
      const body =
        raw.variantKey !== null && raw.body && isVariantBodyObject(raw.body)
          ? raw.body
          : null;
      candidates.push({
        id,
        priority: raw.priority ?? null,
        answer: { variantKey: raw.variantKey, at: raw.at },
        variantId: raw.variantKey !== null ? rawVariantId : null,
        body,
        selectorName: raw.selectorName ?? null,
        productScoped: raw.productScoped === true && body !== null,
      });
      continue;
    }
    if (!exp) continue;
    const variant = findVariant(exp, raw);
    if (
      needsTimezoneGate(exp, variant) &&
      !s.timezoneReady &&
      !s.timezoneFallback
    ) {
      ensureTimezoneTimer(store, s);
      continue;
    }
    const ctx = buildContext(store, now);
    if (!experienceApplies(exp, ctx)) {
      // Present in the payload but not targeted here: render control (original page).
      s.notApplicable.add(id);
      candidates.push({
        id,
        priority: raw.priority ?? exp.priority ?? null,
        answer: { variantKey: null, at: raw.at },
        variantId: null,
        body: null,
        selectorName: raw.selectorName ?? null,
        productScoped: false,
      });
      continue;
    }

    const resolved = resolveAnswer(raw, variant, ctx);
    const effectiveKey = resolved.key;
    if (effectiveKey === null && raw.variantKey !== null) {
      // A served arm with no applicable variant here (sticky for experiments, no local fall-through
      // body for personalizations): control, and the visitor was not targeted, so no exposure.
      s.notApplicable.add(id);
    }
    if (effectiveKey !== null) {
      const modes: Array<[string, DisplayMode]> = [
        [`ed:${exp.id}`, exp.display],
      ];
      if (resolved.variant) {
        modes.push([`vd:${resolved.variant.id}`, resolved.variant.display]);
      }
      const gated = modes.some(([, mode]) => isFrequencyMode(mode));
      if (gated) {
        if (s.frequencyReady === 'waiting') {
          ensureFrequencyTimer(store, s);
          continue;
        }
        if (
          modes.some(
            ([key, mode]) =>
              !s.rendered.has(key) && !shouldDisplay(store, key, mode),
          )
        ) {
          continue;
        }
      }
    }
    // Row 61 / MAP-BODY-61-R1 4.7: one rendered body for the served arm; a served arm that does
    // not apply here resolves to control above and never carries a body.
    const body =
      effectiveKey !== null &&
      effectiveKey === raw.variantKey &&
      raw.body &&
      isVariantBodyObject(raw.body)
        ? raw.body
        : null;
    candidates.push({
      id,
      priority: raw.priority ?? exp.priority ?? null,
      answer: { variantKey: effectiveKey, at: raw.at },
      variantId:
        effectiveKey !== null
          ? (resolved.variantId ??
            (resolved.variant ? String(resolved.variant.id) : null))
          : null,
      body,
      selectorName: raw.selectorName ?? null,
      productScoped: raw.productScoped === true && body !== null,
    });
  }

  const preview = readPreview();
  if (preview && preview.experienceId && preview.variantKey) {
    const id = String(preview.experienceId);
    const raw = rawMap[id];
    const exp = payload ? findExperience(payload, id) : undefined;
    const previewBody =
      raw &&
      raw.variantKey === preview.variantKey &&
      raw.body &&
      isVariantBodyObject(raw.body)
        ? raw.body
        : null;
    const forced: Candidate = {
      id,
      priority: raw?.priority ?? exp?.priority ?? null,
      answer: { variantKey: preview.variantKey, at: raw?.at ?? nowMs },
      variantId:
        raw?.variantId === null || raw?.variantId === undefined
          ? null
          : String(raw.variantId),
      body: previewBody,
      selectorName: raw?.selectorName ?? null,
      productScoped: raw?.productScoped === true && previewBody !== null,
    };
    const index = candidates.findIndex((c) => c.id === id);
    if (index >= 0) candidates[index] = forced;
    else candidates.push(forced);
  }

  candidates.sort(compareCandidates);
  const answers: Record<string, { variantKey: string | null; at: number }> = {};
  const arms: Record<string, string> = {};
  const variantBodies: Record<string, EffectiveVariantBody> = {};
  for (const c of candidates) {
    answers[c.id] = c.answer;
    if (c.variantId) arms[c.id] = c.variantId;
    variantBodies[c.id] = {
      body: c.body ?? null,
      variantKey: c.answer.variantKey,
      variantId: c.variantId,
      control: c.answer.variantKey === null,
      selectorName: c.selectorName ?? null,
      productScoped: Boolean(c.productScoped),
      at: c.answer.at,
    };
  }
  store.set('arms', arms);
  store.set(
    'answerOrder',
    candidates.map((c) => c.id),
  );
  store.set('variantBodies', variantBodies);
  store.set('answers', answers);
}

/** True when this experience's served arm does not apply on the current page (control, no exposure). */
export function isNotApplicable(store: Store, experienceId: string): boolean {
  return state(store).notApplicable.has(String(experienceId));
}

/** True when this experience's effective answer is withheld waiting for the handshake context. */
export function gatePendingFor(store: Store, experienceId: string): boolean {
  if (!store.active) return false;
  const s = state(store);
  const payload = s.payload;
  if (!payload) return false;
  const preview = readPreview();
  if (
    preview &&
    String(preview.experienceId) === String(experienceId) &&
    preview.variantKey
  ) {
    return false;
  }
  const raw = store.get('assignments')?.[String(experienceId)];
  if (!raw) return false;
  const exp = findExperience(payload, experienceId);
  if (!exp) return false;
  const variant = findVariant(exp, raw);
  const timezoneWaiting =
    needsTimezoneGate(exp, variant) && !s.timezoneReady && !s.timezoneFallback;
  let gated = false;
  if (!timezoneWaiting) {
    const ctx = buildContext(store, new Date(s.lastNow));
    if (!experienceApplies(exp, ctx)) return false;
    const resolved = resolveAnswer(raw, variant, ctx);
    gated =
      resolved.key !== null &&
      (isFrequencyMode(exp.display) ||
        isFrequencyMode(resolved.variant?.display));
  }
  const frequencyWaiting = gated && s.frequencyReady === 'waiting';
  return timezoneWaiting || frequencyWaiting;
}

/** Waits for an experience's handshake-context gate up to `timeoutMs`. */
export function waitForTargetingGates(
  store: Store,
  experienceId: string,
  timeoutMs: number = TARGETING_WAIT_MS,
): Promise<void> {
  if (!store.active || !gatePendingFor(store, experienceId)) {
    return Promise.resolve();
  }
  const s = state(store);
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      s.waiters.delete(check);
      resolve();
    };
    const check = () => {
      if (!gatePendingFor(store, experienceId)) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    s.waiters.add(check);
    check();
  });
}

/** Mark a rendered non-control arm as displayed for the local frequency gates. */
export function markRendered(
  store: Store,
  experienceId: string,
  variantKey: string,
): boolean {
  const s = state(store);
  const payload = s.payload;
  if (!payload) return false;
  const exp = findExperience(payload, experienceId);
  if (!exp) return false;
  const armId = store.get('arms')?.[String(experienceId)];
  const variant =
    (armId
      ? exp.variants.find((v) => String(v.id) === String(armId))
      : undefined) ?? exp.variants.find((v) => v.key === variantKey);
  forgetPreviousView(s);
  let gated = false;
  const spend = (key: string, mode: DisplayMode): void => {
    s.rendered.add(key);
    gated ||= Boolean(mode) && mode !== 'always';
    markDisplayed(store, key, mode);
  };
  spend(`ed:${String(exp.id)}`, exp.display);
  if (variant) spend(`vd:${String(variant.id)}`, variant.display);
  return gated;
}
