import { beforeEach, describe, expect, it } from 'vitest';
import {
  bodyOfRecord,
  clearProductBodies,
  productBodyFor,
  promoteStagedBody,
  storeRecords,
} from '../../src/modification/productBody.ts';
import type {
  RawAssignment,
  Store,
} from '../../src/modification/shared/store.ts';
import type { VariantBody } from '../../src/modification/variantBodyLimits.ts';

type Listener = (value: unknown) => void;

function fakeStore() {
  const values: Record<string, unknown> = {};
  const listeners = new Map<string, Listener[]>();
  const seen: Array<{ key: string; hasBody: boolean; held: unknown }> = [];
  const store = {
    active: true,
    values,
    seen,
    get: (key: string) => values[key] ?? null,
    set: (key: string, value: unknown) => {
      const records = value as Record<string, RawAssignment>;
      for (const r of Object.values(records)) {
        seen.push({
          key,
          hasBody: r.body !== undefined,
          held: productBodyFor(r.experienceId, r),
        });
      }
      values[key] = value;
      for (const cb of listeners.get(key) ?? []) cb(value);
    },
    remove: (key: string) => {
      delete values[key];
      for (const cb of listeners.get(key) ?? []) cb(null);
    },
    subscribe: (key: string, cb: Listener) => {
      listeners.set(key, [...(listeners.get(key) ?? []), cb]);
      return () => {};
    },
  };
  return store;
}

const BODY_A = { name: 'Maya' } as unknown as VariantBody;
const BODY_B = { name: 'Nino' } as unknown as VariantBody;

function record(
  experienceId: string,
  variantKey: string | null,
  extra: Partial<RawAssignment> = {},
): RawAssignment {
  return {
    experienceId,
    variantId: variantKey === null ? null : `v-${variantKey}`,
    variantKey,
    control: variantKey === null,
    stored: false,
    priority: null,
    at: 1,
    productScoped: true,
    ...extra,
  };
}

describe('product bodies are held per tab (JS-97)', () => {
  beforeEach(() => {
    clearProductBodies();
  });

  it('a product body is remembered and stripped before the shared write publishes', () => {
    const store = fakeStore();
    const first = record('e1', 'k1', { body: BODY_A });
    storeRecords(store as unknown as Store, 'assignments', { e1: first });

    expect(store.seen).toEqual([
      { key: 'assignments', hasBody: false, held: BODY_A },
    ]);
    expect(store.values.assignments).toEqual({ e1: record('e1', 'k1') });
    expect(productBodyFor('e1', record('e1', 'k1'))).toEqual(BODY_A);
  });

  it('a write of product B on the shared key keeps this tab body for product A', () => {
    const store = fakeStore();
    storeRecords(store as unknown as Store, 'assignments', {
      e1: record('e1', 'k1', { body: BODY_A }),
    });
    // The other tab writes the same shared key with its own product (e2) and body.
    storeRecords(store as unknown as Store, 'assignments', {
      e2: record('e2', 'k1', { body: BODY_B }),
    });

    expect(productBodyFor('e1', record('e1', 'k1'))).toEqual(BODY_A);
    expect(productBodyFor('e2', record('e2', 'k1'))).toEqual(BODY_B);
  });

  it('a body is never applied to another variant key of the same experience', () => {
    storeRecords(fakeStore() as unknown as Store, 'assignments', {
      e1: record('e1', 'k1', { body: BODY_A }),
    });

    expect(productBodyFor('e1', record('e1', 'k2'))).toBeNull();
  });

  it('a body-less write of the same arm keeps the remembered body', () => {
    const store = fakeStore();
    storeRecords(store as unknown as Store, 'assignments', {
      e1: record('e1', 'k1', { body: BODY_A }),
    });
    storeRecords(store as unknown as Store, 'assignments', {
      e1: record('e1', 'k1'),
    });

    expect(productBodyFor('e1', record('e1', 'k1'))).toEqual(BODY_A);
  });

  it('a product-free record never reads the map', () => {
    storeRecords(fakeStore() as unknown as Store, 'assignments', {
      e1: record('e1', 'k1', { body: BODY_A }),
    });

    expect(
      bodyOfRecord(
        'e1',
        record('e1', 'k1', { productScoped: false, body: BODY_B }),
      ),
    ).toEqual(BODY_B);
  });

  it('a staged body of another arm is dropped on promotion and never comes back', () => {
    const store = fakeStore();
    storeRecords(store as unknown as Store, 'pendingAssignments', {
      e1: record('e1', 'k1', { body: BODY_A }),
    });
    expect(productBodyFor('e1', record('e1', 'k1'))).toBeNull();

    // promotePending consumes the pending set once: an unmatched staged body is stale.
    promoteStagedBody('e1', record('e1', 'k2'));
    expect(productBodyFor('e1', record('e1', 'k1'))).toBeNull();

    promoteStagedBody('e1', record('e1', 'k1'));
    expect(productBodyFor('e1', record('e1', 'k1'))).toBeNull();
  });

  it('a freshly staged body moves to the current map when its own arm is promoted', () => {
    const store = fakeStore();
    storeRecords(store as unknown as Store, 'pendingAssignments', {
      e1: record('e1', 'k1', { body: BODY_A }),
    });

    promoteStagedBody('e1', record('e1', 'k1'));
    expect(productBodyFor('e1', record('e1', 'k1'))).toEqual(BODY_A);
  });

  it('clearing the map drops every body', () => {
    storeRecords(fakeStore() as unknown as Store, 'assignments', {
      e1: record('e1', 'k1', { body: BODY_A }),
    });
    clearProductBodies();

    expect(productBodyFor('e1', record('e1', 'k1'))).toBeNull();
  });

  it('ids going null in any tab clears the map', () => {
    const store = fakeStore();
    storeRecords(store as unknown as Store, 'assignments', {
      e1: record('e1', 'k1', { body: BODY_A }),
    });
    store.remove('ids');

    expect(productBodyFor('e1', record('e1', 'k1'))).toBeNull();
  });
});
