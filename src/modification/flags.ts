import type { ServedFlag } from '../shared/flagTypes.ts';
import { dispatchExposure } from '../shared/events.ts';
import { createLogger } from '../shared/logger/logger.ts';
import type { Store } from '../shared/store.ts';

const log = createLogger('Flags');

let exposed = new Set<string>();

/** Tests only. */
export function resetFlagExposureDedupe(): void {
  exposed = new Set();
}

/** Once per flag key + variationId per session (T6.9(b)); a changed variation counts as a new exposure. */
function exposeServed(store: Store, key: string, flag: ServedFlag): void {
  if (!store.hasRole('tracker')) {
    log.warn(`no tracker on this page; exposure for flag ${key} not sent`);
    return;
  }
  const sessionId = store.get('ids')?.sessionId ?? '';
  const dedupe = `${sessionId}|${key}|${flag.variationId}`;
  if (exposed.has(dedupe)) return;
  exposed.add(dedupe);
  dispatchExposure({
    experienceId: key,
    variantKey: flag.variant,
    source: 'flag',
    flag: { key, variationId: flag.variationId, variant: flag.variant },
  });
}

function isServedFlag(v: unknown): v is ServedFlag {
  return (
    typeof v === 'object' &&
    v !== null &&
    'value' in v &&
    typeof (v as ServedFlag).valueType === 'string'
  );
}

/** The SSE set is always the full served set: a flag missing from it stopped being served. */
export function applyFlags(store: Store, raw: unknown): void {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
  const flags: Record<string, ServedFlag> = {};
  for (const [key, v] of Object.entries(raw)) {
    if (isServedFlag(v)) flags[key] = v;
  }
  store.set('flags', flags);
}

/** Absent means not served to this visitor (C-5.2): the caller's code default. */
export function getFlag<T>(store: Store, key: string, fallback: T): T {
  const flag = store.get('flags')?.[key];
  if (!flag) return fallback;
  exposeServed(store, key, flag);
  return flag.value as T;
}

export function getServedFlag(store: Store, key: string): ServedFlag | null {
  const flag = store.get('flags')?.[key] ?? null;
  if (flag) exposeServed(store, key, flag);
  return flag;
}
