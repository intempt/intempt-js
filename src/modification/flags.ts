import type { ServedFlag } from '../shared/flagTypes.ts';
import type { Store } from '../shared/store.ts';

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
  return flag ? (flag.value as T) : fallback;
}

export function getServedFlag(store: Store, key: string): ServedFlag | null {
  return store.get('flags')?.[key] ?? null;
}
