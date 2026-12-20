import {
  applyAssignmentSetLive,
  applyFlags,
  applySegments,
  controlAssignment,
  dropKilledFlags,
  stageFrequency,
  stageSegments,
  type Assignment,
} from './assignments.ts';
import { silenceExposure, unsilenceExposure } from './exposure.ts';
import type { Store, StoreKeys } from './shared/store.ts';
import {
  applyFrequencySeeds,
  reconcile,
} from './targetingRuntime.ts';
import type { FrequencySeed } from './shared/store.ts';

export interface StatePayload {
  ts?: number;
  segments?: number[];
  assignments?: Assignment[];
  frequency?: FrequencySeed[];
  flags?: StoreKeys['flags'];
}

export interface StateCursor {
  lastTs: number | null;
}

function forceControlAssignment(a: Assignment): Assignment {
  const out: Assignment = {
    ...a,
    variantKey: null,
    variantId: null,
    control: true,
    stored: false,
  };
  delete out.body;
  delete out.productScoped;
  return out;
}

/**
 * Row 61 / plan.md 402 live push: segments, assignments (with their rendered bodies), frequency
 * and flags update the open page immediately (reconcile + the variant-body controller). The
 * legacy pending* snapshot is still mirrored for older readers/tests, but it is not a gate.
 */
export function applyState(
  store: Store,
  payload: StatePayload,
  now: number,
  killedIds?: ReadonlySet<string>,
  cursor?: StateCursor,
): boolean {
  if (cursor) {
    const ts = payload.ts;
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return false;
    if (cursor.lastTs !== null && ts <= cursor.lastTs) return false;
    cursor.lastTs = ts;
  }
  const killed = killedIds && killedIds.size > 0 ? killedIds : undefined;
  let reconcileNeeded = false;
  if (Array.isArray(payload.segments)) {
    applySegments(store, payload.segments, now);
    stageSegments(store, payload.segments, now);
    reconcileNeeded = true;
  }
  if (Array.isArray(payload.frequency)) {
    applyFrequencySeeds(store, payload.frequency);
    stageFrequency(store, payload.frequency);
    reconcileNeeded = true;
  }
  if (Array.isArray(payload.assignments)) {
    const assignments = killed
      ? payload.assignments.map((a) =>
          killed.has(String(a.experienceId)) ? forceControlAssignment(a) : a,
        )
      : payload.assignments;
    applyAssignmentSetLive(store, assignments, now, killed);
    reconcileNeeded = false;
  }
  if (payload.flags && typeof payload.flags === 'object') {
    applyFlags(
      store,
      killed ? dropKilledFlags(payload.flags, killed) : payload.flags,
    );
  }
  if (reconcileNeeded) {
    reconcile(store, now, killed);
  }
  return true;
}

export function applyKill(
  store: Store,
  ids: readonly string[],
  killedIds: Set<string>,
  now: number,
): void {
  if (ids.length === 0) return;
  const raw = { ...(store.get('assignments') ?? {}) };
  const pending = { ...(store.get('pendingAssignments') ?? {}) };
  const flags = { ...(store.get('flags') ?? {}) };
  let rawChanged = false;
  let pendingChanged = false;
  let flagsChanged = false;
  const matched: string[] = [];
  for (const rawId of ids) {
    const id = String(rawId);
    let hit = false;
    if (raw[id]) {
      raw[id] = controlAssignment(raw[id], now);
      rawChanged = true;
      hit = true;
    }
    if (pending[id]) {
      pending[id] = controlAssignment(pending[id], now);
      pendingChanged = true;
      hit = true;
    }
    for (const [key, entry] of Object.entries(flags)) {
      if (
        entry &&
        typeof entry === 'object' &&
        entry.experienceId !== undefined &&
        String(entry.experienceId) === id
      ) {
        delete flags[key];
        flagsChanged = true;
        hit = true;
      }
    }
    if (hit) matched.push(id);
  }
  if (rawChanged) store.set('assignments', raw);
  if (pendingChanged) store.set('pendingAssignments', pending);
  if (flagsChanged) store.set('flags', flags);
  if (matched.length === 0) return;
  for (const id of matched) {
    killedIds.add(id);
    silenceExposure(id);
  }
  reconcile(store, now, killedIds);
}

export function applyRestore(
  ids: readonly string[],
  killedIds: Set<string>,
): void {
  for (const rawId of ids) {
    const id = String(rawId);
    killedIds.delete(id);
    unsilenceExposure(id);
  }
}
