import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyHandshake,
  applySegments,
  getAssignment,
  mergeAssignments,
  type Assignment,
  type HandshakeResponse,
} from '../../src/modification/assignments.ts';
import { createStore, type Store } from '../../src/modification/shared/store.ts';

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

describe('applyHandshake flags', () => {
  it('stores the served flags and replaces an earlier set', () => {
    const s = createStore({ storage: window.localStorage });
    const f = {
      value: true,
      valueType: 'boolean' as const,
      variationId: 'v1',
      variant: null,
    };
    applyHandshake(s, res({ flags: { checkout: f } }), 1);
    expect(s.get('flags')).toEqual({ checkout: f });
    applyHandshake(s, res({ flags: {} }), 2);
    expect(s.get('flags')).toEqual({});
  });

  it('treats a response without flags (bot, older server) as {}', () => {
    const s = createStore({ storage: window.localStorage });
    applyHandshake(s, res(), 1);
    expect(s.get('flags')).toEqual({});
  });
});
