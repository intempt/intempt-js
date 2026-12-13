import { describe, expect, it } from 'vitest';
import {
  evaluate,
  experienceApplies,
  inTimeWindow,
  matchesUrl,
  variantApplies,
  type TargetingContext,
} from '../../src/modification/targeting.ts';
import type {
  DomainPayload,
  PayloadExperience,
  PayloadVariant,
} from '../../src/modification/payload.types.ts';

const ctx = (over: Partial<TargetingContext> = {}): TargetingContext => ({
  url: 'https://shop.example.com/p/1',
  device: 'desktop',
  now: new Date('2026-03-10T12:00:00Z'),
  orgTimezone: 'UTC',
  segmentIds: [],
  ...over,
});

const exp = (over: Partial<PayloadExperience> = {}): PayloadExperience => ({
  id: 'e1',
  type: 'web',
  priority: null,
  exclusionGroup: null,
  segmentId: -1,
  device: 'all',
  dateRange: null,
  timeWindow: null,
  urlConditions: [],
  display: 'always',
  variants: [],
  control: { split: 50 },
  ...over,
});

describe('segment', () => {
  it('-1 applies to everyone', () => {
    expect(experienceApplies(exp(), ctx())).toBe(true);
  });
  it('a specific segment needs membership', () => {
    expect(experienceApplies(exp({ segmentId: 7 }), ctx())).toBe(false);
    expect(
      experienceApplies(exp({ segmentId: 7 }), ctx({ segmentIds: [3, 7] })),
    ).toBe(true);
  });
});

describe('device', () => {
  it('all and null match both', () => {
    expect(
      experienceApplies(exp({ device: 'all' }), ctx({ device: 'mobile' })),
    ).toBe(true);
    expect(
      experienceApplies(exp({ device: null }), ctx({ device: 'mobile' })),
    ).toBe(true);
  });
  it('a named device must equal the context device', () => {
    expect(experienceApplies(exp({ device: 'mobile' }), ctx())).toBe(false);
    expect(
      experienceApplies(exp({ device: 'mobile' }), ctx({ device: 'mobile' })),
    ).toBe(true);
  });
});

describe('url conditions', () => {
  it('empty list matches any url', () => {
    expect(matchesUrl([], 'https://x/')).toBe(true);
  });
  it('matches when any regex matches', () => {
    expect(matchesUrl(['^https://a/', '/cart$'], 'https://b/cart')).toBe(true);
    expect(matchesUrl(['^https://a/'], 'https://b/cart')).toBe(false);
  });
  it('an invalid regex never matches and does not throw', () => {
    expect(matchesUrl(['('], 'https://b/')).toBe(false);
  });
});

describe('date range', () => {
  const range = { start: '2026-03-10T00:00:00Z', end: '2026-03-11T00:00:00Z' };
  it('includes start, excludes end', () => {
    expect(
      experienceApplies(
        exp({ dateRange: range }),
        ctx({ now: new Date(range.start) }),
      ),
    ).toBe(true);
    expect(
      experienceApplies(
        exp({ dateRange: range }),
        ctx({ now: new Date(range.end) }),
      ),
    ).toBe(false);
    expect(
      experienceApplies(
        exp({ dateRange: range }),
        ctx({ now: new Date('2026-03-09T23:59:59Z') }),
      ),
    ).toBe(false);
  });
  it('open ended sides are unbounded', () => {
    expect(
      experienceApplies(exp({ dateRange: { start: null, end: null } }), ctx()),
    ).toBe(true);
    expect(
      experienceApplies(
        exp({ dateRange: { start: '2026-03-11T00:00:00Z', end: null } }),
        ctx(),
      ),
    ).toBe(false);
  });
});

describe('time window in the org timezone', () => {
  // 2026-03-10 is a Tuesday (2).
  it('is evaluated in the org timezone, not UTC', () => {
    const w = { days: [2], from: '08:00', to: '09:00' };
    const at = new Date('2026-03-10T12:30:00Z'); // 08:30 in New York (EDT, UTC-4 after Mar 8)
    expect(inTimeWindow(w, at, 'America/New_York')).toBe(true);
    expect(inTimeWindow(w, at, 'UTC')).toBe(false);
  });
  it('the day must be listed', () => {
    const w = { days: [3], from: '00:00', to: '23:59' };
    expect(inTimeWindow(w, new Date('2026-03-10T12:00:00Z'), 'UTC')).toBe(
      false,
    );
  });
  it('to is exclusive', () => {
    const w = { days: [2], from: '10:00', to: '12:00' };
    expect(inTimeWindow(w, new Date('2026-03-10T12:00:00Z'), 'UTC')).toBe(
      false,
    );
    expect(inTimeWindow(w, new Date('2026-03-10T11:59:00Z'), 'UTC')).toBe(true);
  });
  it('a window crossing midnight belongs to the day it started', () => {
    const w = { days: [2], from: '22:00', to: '02:00' }; // Tuesday night
    expect(inTimeWindow(w, new Date('2026-03-10T23:00:00Z'), 'UTC')).toBe(true); // Tue 23:00
    expect(inTimeWindow(w, new Date('2026-03-11T01:00:00Z'), 'UTC')).toBe(true); // Wed 01:00
    expect(inTimeWindow(w, new Date('2026-03-10T01:00:00Z'), 'UTC')).toBe(
      false,
    ); // Tue 01:00 is Mon's night
    expect(inTimeWindow(w, new Date('2026-03-11T03:00:00Z'), 'UTC')).toBe(
      false,
    );
  });
  it('Sunday window crossing midnight spills into Monday', () => {
    const w = { days: [0], from: '23:00', to: '01:00' };
    expect(inTimeWindow(w, new Date('2026-03-09T00:30:00Z'), 'UTC')).toBe(true); // Mon 00:30
  });
  it('follows DST: the same wall clock time maps to a different UTC instant', () => {
    const w = { days: [6], from: '09:00', to: '10:00' }; // Saturday
    expect(
      inTimeWindow(w, new Date('2026-03-07T14:30:00Z'), 'America/New_York'),
    ).toBe(true); // EST, UTC-5 -> 09:30
    expect(
      inTimeWindow(w, new Date('2026-03-14T13:30:00Z'), 'America/New_York'),
    ).toBe(true); // EDT, UTC-4 -> 09:30
    expect(
      inTimeWindow(w, new Date('2026-03-14T14:30:00Z'), 'America/New_York'),
    ).toBe(false); // 10:30
  });
  it('fails closed on a bad zone or unreadable times', () => {
    expect(
      inTimeWindow(
        { days: [2], from: '00:00', to: '23:59' },
        new Date(),
        'Not/AZone',
      ),
    ).toBe(false);
    expect(
      inTimeWindow(
        { days: [2], from: 'x', to: '23:59' },
        new Date('2026-03-10T12:00:00Z'),
        'UTC',
      ),
    ).toBe(false);
    expect(
      inTimeWindow(
        { days: [2], from: '25:00', to: '23:59' },
        new Date('2026-03-10T12:00:00Z'),
        'UTC',
      ),
    ).toBe(false);
  });
  it('is applied by experienceApplies', () => {
    const e = exp({ timeWindow: { days: [2], from: '13:00', to: '14:00' } });
    expect(experienceApplies(e, ctx())).toBe(false);
    expect(
      experienceApplies(e, ctx({ now: new Date('2026-03-10T13:10:00Z') })),
    ).toBe(true);
  });
});

describe('evaluate and variantApplies', () => {
  const payload = (experiences: PayloadExperience[]): DomainPayload => ({
    v: 1,
    sourceId: 's',
    orgTimezone: 'UTC',
    generatedAt: '2026-03-10T00:00:00Z',
    experiences,
  });

  it('returns only the applying experiences', () => {
    const out = evaluate(
      payload([exp({ id: 'a' }), exp({ id: 'b', device: 'mobile' })]),
      ctx(),
    );
    expect(out.map((e) => e.id)).toEqual(['a']);
  });

  it('re-evaluates against a new url (SPA navigation)', () => {
    const p = payload([exp({ urlConditions: ['/cart$'] })]);
    expect(evaluate(p, ctx({ url: 'https://x/home' }))).toHaveLength(0);
    expect(evaluate(p, ctx({ url: 'https://x/cart' }))).toHaveLength(1);
  });

  it('a removed experience is not returned', () => {
    expect(evaluate(payload([]), ctx())).toEqual([]);
  });

  it('variant targeting uses the same rules', () => {
    const v: PayloadVariant = {
      id: 'v1',
      key: 'k1',
      split: 50,
      segmentId: 9,
      device: 'all',
      timeWindow: null,
      urlConditions: [],
    };
    expect(variantApplies(v, ctx())).toBe(false);
    expect(variantApplies(v, ctx({ segmentIds: [9] }))).toBe(true);
  });
});
