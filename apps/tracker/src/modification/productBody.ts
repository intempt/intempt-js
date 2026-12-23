import type { RawAssignment, Store } from './shared/store.ts';
import { isVariantBodyObject, type VariantBody } from './variantBodyLimits.ts';

/**
 * Product-scoped bodies stay in the tab that rendered them. 'assignments', 'pendingAssignments'
 * and 'variantBodies' are shared storage: a product body written there re-renders every open tab
 * with the last tab's product (JS-97). The copy lives on globalThis, like the release state, so the
 * core and choose bundles read the same map.
 */
interface HeldBody {
  variantId: string | null;
  variantKey: string | null;
  body: VariantBody;
}

interface ProductBodies {
  current: Map<string, HeldBody>;
  staged: Map<string, HeldBody>;
}

type Records = Record<string, RawAssignment>;

const STATE_KEY = '__intemptProductBodies';
const watched = new WeakSet<Store>();

function bodies(): ProductBodies {
  const g = globalThis as unknown as Record<string, ProductBodies | undefined>;
  return (g[STATE_KEY] ??= { current: new Map(), staged: new Map() });
}

export function clearProductBodies(): void {
  const b = bodies();
  b.current.clear();
  b.staged.clear();
}

function watch(store: Store): void {
  if (watched.has(store)) return;
  watched.add(store);
  // `ids` going null is a logout or opt-out in any tab (storage event); the bodies belong to that visitor.
  store.subscribe('ids', (ids) => {
    if (!ids) clearProductBodies();
  });
}

function heldFor(
  map: Map<string, HeldBody>,
  experienceId: string,
  record: RawAssignment | null | undefined,
): VariantBody | null {
  const held = map.get(String(experienceId));
  if (!held || !record) return null;
  if (
    held.variantId !== (record.variantId ?? null) ||
    held.variantKey !== record.variantKey
  ) {
    return null;
  }
  return held.body;
}

/** The product body this tab holds for the served arm of `record`; a changed arm never matches. */
export function productBodyFor(
  experienceId: string,
  record: RawAssignment | null | undefined,
): VariantBody | null {
  return heldFor(bodies().current, experienceId, record);
}

/** The rendered body of a record: product-scoped from this tab's map, otherwise the stored body. */
export function bodyOfRecord(
  experienceId: string,
  record: RawAssignment | null | undefined,
): VariantBody | null {
  if (!record) return null;
  if (record.productScoped === true) {
    return productBodyFor(experienceId, record);
  }
  return isVariantBodyObject(record.body) ? record.body : null;
}

/** Moves a staged body to the current map when the promoted record is the same served arm. */
export function promoteStagedBody(
  experienceId: string,
  record: RawAssignment,
): void {
  const b = bodies();
  const id = String(experienceId);
  const body = heldFor(b.staged, id, record);
  b.staged.delete(id);
  if (body) {
    b.current.set(id, {
      variantId: record.variantId ?? null,
      variantKey: record.variantKey,
      body,
    });
  }
}

/**
 * The one write path for 'assignments', 'pendingAssignments' and 'variantBodies' records.
 * ORDER: the body is remembered BEFORE the record is stripped and BEFORE store.set, because the
 * write publishes synchronously to this tab's subscribers, which read the map.
 */
export function storeRecords(
  store: Store,
  key: 'assignments' | 'pendingAssignments',
  records: Records,
): void {
  watch(store);
  const map = key === 'assignments' ? bodies().current : bodies().staged;
  const out: Records = {};
  for (const [id, record] of Object.entries(records)) {
    if (record.productScoped === true && isVariantBodyObject(record.body)) {
      map.set(String(id), {
        variantId: record.variantId ?? null,
        variantKey: record.variantKey,
        body: record.body,
      });
    }
    if (record.productScoped === true && record.body !== undefined) {
      const stripped = { ...record };
      delete stripped.body;
      out[id] = stripped;
    } else {
      out[id] = record;
    }
  }
  store.set(key, out);
}
