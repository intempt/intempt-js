import { markFlagsReady, type Store, type StoreKeys } from './shared/store.ts';

/** contracts.md C-5.2 / C-5.3. The SDK stores what the server decided; it never buckets. */
export interface Assignment {
  experienceId: string;
  variantId: string | null;
  variantKey: string | null;
  control: boolean;
  stored: boolean;
}

/**
 * ASSUMPTION (C-5.2 writes `once|perVisit`): each entry lists a displayable the server
 * already counts as shown, with the flag saying which gate it satisfies.
 */
export interface FrequencySeed {
  displayableId: string;
  once?: boolean;
  perVisit?: boolean;
}

export interface HandshakeResponse {
  token: string;
  expiresAt: string | number;
  segments: number[];
  assignments: Assignment[];
  frequency?: FrequencySeed[];
  flags?: StoreKeys['flags'];
}

function writeAssignments(
  store: Store,
  assignments: Assignment[],
  base: {
    answers: Record<string, { variantKey: string | null; at: number }>;
    arms: Record<string, string>;
  },
  now: number,
): void {
  const answers = { ...base.answers };
  const arms: Record<string, string> = { ...base.arms };
  for (const a of assignments) {
    answers[a.experienceId] = { variantKey: a.variantKey, at: now };
    if (a.variantId) arms[a.experienceId] = a.variantId;
    else delete arms[a.experienceId];
  }
  // arms first: setting answers releases variant blocks, whose exposure reads the arm.
  store.set('arms', arms);
  store.set('answers', answers);
}

/** The first event is the full state: the store ends up holding exactly these assignments. */
export function applyHandshake(
  store: Store,
  res: HandshakeResponse,
  now: number = Date.now(),
): void {
  store.set('segments', { ids: res.segments, at: now });
  writeAssignments(store, res.assignments, { answers: {}, arms: {} }, now);
  for (const f of res.frequency ?? []) seedDisplay(store, f);
  applyFlags(store, res.flags);
}

/** The server sends the FULL served set each time; a flag no longer served is simply absent. */
export function applyFlags(
  store: Store,
  flags: StoreKeys['flags'] | undefined,
): void {
  // Before the write: subscribers on the `flags` event see readiness already set when it publishes.
  markFlagsReady();
  store.set('flags', flags && typeof flags === 'object' ? flags : {});
}

/** An experience activated mid-session (SSE `assignments`): merged over what is stored. */
export function mergeAssignments(
  store: Store,
  assignments: Assignment[],
  now: number = Date.now(),
): void {
  writeAssignments(
    store,
    assignments,
    { answers: store.get('answers') ?? {}, arms: store.get('arms') ?? {} },
    now,
  );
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

function seedDisplay(store: Store, f: FrequencySeed): void {
  const consent = store.get('consent');
  if (consent && (consent.optIn === false || consent.dnt)) return;
  const display = { ...(store.get('display') ?? {}) };
  const entry = { ...(display[f.displayableId] ?? {}) };
  if (f.once) entry.once = true;
  const sessionId = store.get('ids')?.sessionId;
  if (f.perVisit && sessionId) entry.visit = sessionId;
  display[f.displayableId] = entry;
  store.set('display', display);
}
