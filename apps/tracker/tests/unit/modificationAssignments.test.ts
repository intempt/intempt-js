import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyHandshake,
  applySegments,
  getAssignment,
  mergeAssignments,
  replaceStagedAssignments,
  stageAssignments,
  type Assignment,
  type HandshakeResponse,
} from '../../src/modification/assignments.ts';
import {
  createStore,
  type Store,
} from '../../src/modification/shared/store.ts';
import {
  promotePending,
  reconcile,
} from '../../src/modification/targetingRuntime.ts';

const a = (
  id: string,
  key: string | null,
  variantId: string | null,
): Assignment => ({
  experienceId: id,
  variantKey: key,
  variantId,
  control: key === null,
  stored: false,
});

const res = (over: Partial<HandshakeResponse> = {}): HandshakeResponse => ({
  token: 't',
  expiresAt: '2026-03-10T00:00:00Z',
  segments: [1, 2],
  assignments: [a('e1', 'k1', 'v1'), a('e2', null, null)],
  ...over,
});

let store: Store;
beforeEach(() => {
  store = createStore({ onWarn: () => {} });
});

describe('applyHandshake', () => {
  it('stores exactly the handshake assignments and segments', () => {
    applyHandshake(store, res(), 100);
    expect(store.get('segments')).toEqual({ ids: [1, 2], at: 100 });
    expect(store.get('answers')).toEqual({
      e1: { variantKey: 'k1', at: 100 },
      e2: { variantKey: null, at: 100 },
    });
    expect(store.get('arms')).toEqual({ e1: 'v1' });
  });

  it('a later handshake replaces the earlier set instead of merging', () => {
    applyHandshake(store, res(), 100);
    applyHandshake(store, res({ assignments: [a('e3', 'k3', 'v3')] }), 200);
    expect(Object.keys(store.get('answers') ?? {})).toEqual(['e3']);
    expect(store.get('arms')).toEqual({ e3: 'v3' });
  });

  it('seeds frequency state: once and per visit', () => {
    store.set('ids', { profileId: 'p', sessionId: 's1' });
    applyHandshake(
      store,
      res({
        frequency: [
          { displayableId: 'd1', once: true },
          { displayableId: 'd2', perVisit: true },
        ],
      }),
    );
    expect(store.get('display')).toEqual({
      d1: { once: true },
      d2: { visit: 's1' },
    });
  });

  it('writes no frequency state for an opted-out visitor', () => {
    store.set('consent', { optIn: false, dnt: false });
    applyHandshake(
      store,
      res({ frequency: [{ displayableId: 'd1', once: true }] }),
    );
    expect(store.get('display')).toBeNull();
  });

  it('keeps no bucketing code: assignments come only from the response', () => {
    applyHandshake(store, res({ assignments: [] }));
    expect(store.get('answers')).toEqual({});
  });

  it('stores project timezone before flags become readable and keeps priority', () => {
    let timezoneAtFlags: string | null = null;
    store.subscribe('flags', () => {
      timezoneAtFlags = store.get('timezone');
    });
    applyHandshake(
      store,
      res({
        timezone: 'Asia/Tbilisi',
        assignments: [
          {
            ...a('e1', 'k1', 'v1'),
            priority: 2,
          },
        ],
      }),
    );
    expect(timezoneAtFlags).toBe('Asia/Tbilisi');
    expect(store.get('assignments')?.e1?.priority).toBe(2);
  });

  it('a staged handshake stores pending state and never swaps answers', () => {
    applyHandshake(store, res(), 100);
    applyHandshake(
      store,
      res({
        assignments: [a('e9', 'k9', 'v9')],
        segments: [4],
        timezone: 'Asia/Tbilisi',
        frequency: [{ displayableId: 'ed:e9', once: true }],
      }),
      200,
      { stage: true },
    );
    expect(store.get('answers')).toEqual({
      e1: { variantKey: 'k1', at: 100 },
      e2: { variantKey: null, at: 100 },
    });
    expect(Object.keys(store.get('pendingAssignments') ?? {})).toEqual(['e9']);
    expect(store.get('pendingSegments')).toEqual({ ids: [4], at: 200 });
    expect(store.get('pendingFrequency')).toEqual([
      { displayableId: 'ed:e9', once: true },
    ]);
    expect(store.get('pendingTimezone')).toBe('Asia/Tbilisi');
    promotePending(store);
    reconcile(store);
    // The staged handshake response is a FULL set (C-5.2/C-5.3): promotion
    // replaces raw wholesale, so ids it omits (e1, e2 here) are dropped (S3).
    // Before S3 this promoted as a merge and kept e1/e2.
    expect(Object.keys(store.get('answers') ?? {})).toEqual(['e9']);
    expect(store.get('segments')).toEqual({ ids: [4], at: 200 });
    expect(store.get('timezone')).toBe('Asia/Tbilisi');
    expect(store.get('pendingAssignments')).toBeNull();
  });

  it('a staged handshake without a timezone clears an earlier pending timezone', () => {
    applyHandshake(store, res({ timezone: 'Asia/Tbilisi' }), 100, {
      stage: true,
    });
    expect(store.get('pendingTimezone')).toBe('Asia/Tbilisi');
    applyHandshake(store, res({ timezone: undefined }), 200, { stage: true });
    expect(store.get('pendingTimezone')).toBeNull();
  });
});

describe('mergeAssignments (SSE)', () => {
  it('adds a newly activated experience and keeps the others', () => {
    applyHandshake(store, res(), 100);
    mergeAssignments(store, [a('e9', 'k9', 'v9')], 300);
    expect(store.get('answers')?.e1).toEqual({ variantKey: 'k1', at: 100 });
    expect(store.get('answers')?.e9).toEqual({ variantKey: 'k9', at: 300 });
    expect(store.get('arms')).toEqual({ e1: 'v1', e9: 'v9' });
  });

  it('a control reassignment removes the stored arm', () => {
    applyHandshake(store, res(), 100);
    mergeAssignments(store, [a('e1', null, null)], 300);
    expect(store.get('arms')).toEqual({});
    expect(getAssignment(store, 'e1')).toEqual({
      variantKey: null,
      variantId: null,
    });
  });

  it('works on an empty store', () => {
    mergeAssignments(store, [a('e1', 'k', 'v')], 5);
    expect(getAssignment(store, 'e1')).toEqual({
      variantKey: 'k',
      variantId: 'v',
    });
  });
});

describe('applySegments and getAssignment', () => {
  it('writes the segment set with a timestamp', () => {
    applySegments(store, [4], 9);
    expect(store.get('segments')).toEqual({ ids: [4], at: 9 });
  });

  it('returns null for an experience with no assignment', () => {
    expect(getAssignment(store, 'nope')).toBeNull();
  });
});

describe('full-set staging replaces; partial adopt merges (S3)', () => {
  it('the bridge adopt stays a merge over a replaced set (arrival order is the semantics)', () => {
    applyHandshake(store, res(), 100);
    // Full set arrives first: replaces pending wholesale (e2 dropped).
    replaceStagedAssignments(store, [a('e1', 'k1', 'v1')], 200);
    // A late deduped-exposure adopt for the dropped id merges over it.
    // Arrival order decides; no timestamp arbitration (S3-1).
    stageAssignments(store, [{ ...a('e2', null, null), stored: true }], 300);
    promotePending(store);
    expect(store.get('assignments')?.e1?.variantKey).toBe('k1');
    expect(store.get('assignments')?.e2?.variantKey).toBeNull();
  });

  it('an adopt-only pending set (no full set staged) merges over raw at promotion', () => {
    applyHandshake(store, res(), 100);
    // Bridge dedupe-adopt with no SSE full set yet: partial pending must
    // merge at promotion, never replace raw wholesale.
    stageAssignments(store, [{ ...a('e9', 'k9', 'v9'), stored: true }], 200);
    promotePending(store);
    expect(store.get('assignments')?.e1?.variantKey).toBe('k1');
    expect(store.get('assignments')?.e2?.variantKey).toBeNull();
    expect(store.get('assignments')?.e9?.variantKey).toBe('k9');
  });

  it('two full pushes before one navigation: the second set wins wholesale', () => {
    applyHandshake(store, res(), 100);
    replaceStagedAssignments(
      store,
      [a('e1', 'k1', 'v1'), a('e2', null, null)],
      200,
    );
    replaceStagedAssignments(store, [a('e2', null, null)], 300);
    promotePending(store);
    expect(store.get('assignments')?.e1).toBeUndefined();
    expect(store.get('assignments')?.e2).toBeDefined();
  });

  it('staged handshake and replace-staged write the same pending shape', () => {
    applyHandshake(store, res(), 100);
    applyHandshake(store, res({ assignments: [a('e9', 'k9', 'v9')] }), 200, {
      stage: true,
    });
    expect(Object.keys(store.get('pendingAssignments') ?? {})).toEqual(['e9']);

    replaceStagedAssignments(store, [a('e1', 'k1', 'v1')], 300);
    expect(Object.keys(store.get('pendingAssignments') ?? {})).toEqual(['e1']);
  });
});
