import { describe, expect, it } from 'vitest';
import {
  evaluate,
  experienceApplies,
  inDateRange,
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
  timezone: 'UTC',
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

describe('date range in epoch seconds (server parity: strict start/end)', () => {
  const start = Math.floor(Date.parse('2026-03-10T00:00:00Z') / 1000);
  const end = start + 86_400;
  const range = { start, end };

  it('requires start < now < end at second precision', () => {
    expect(
      experienceApplies(
        exp({ dateRange: range }),
        ctx({ now: new Date(start * 1000) }),
      ),
    ).toBe(false);
    expect(
      experienceApplies(
        exp({ dateRange: range }),
        ctx({ now: new Date((start + 1) * 1000) }),
      ),
    ).toBe(true);
    expect(
      experienceApplies(
        exp({ dateRange: range }),
        ctx({ now: new Date(end * 1000) }),
      ),
    ).toBe(false);
    expect(
      experienceApplies(
        exp({ dateRange: range }),
        ctx({ now: new Date((start - 1) * 1000) }),
      ),
    ).toBe(false);
  });

  it('open ended sides are unbounded', () => {
    expect(
      experienceApplies(exp({ dateRange: { start: null, end: null } }), ctx()),
    ).toBe(true);
    expect(
      experienceApplies(exp({ dateRange: { start: end, end: null } }), ctx()),
    ).toBe(false);
  });

  it('inDateRange is exported and numeric', () => {
    expect(inDateRange(range, new Date((start + 10) * 1000))).toBe(true);
    expect(inDateRange(range, new Date(start * 1000))).toBe(false);
  });
});

describe('time window parity (project timezone, days string, seconds of day)', () => {
  const at = (iso: string) => new Date(iso);

  it('is evaluated in the project timezone, not UTC', () => {
    const w = { days: '["TUESDAY"]', from: 8 * 3600, to: 9 * 3600 };
    const now = at('2026-03-10T12:30:00Z'); // 08:30 in New York (EDT, UTC-4 after Mar 8)
    expect(inTimeWindow(w, now, 'America/New_York')).toBe(true);
    expect(inTimeWindow(w, now, 'UTC')).toBe(false);
  });

  it('accepts JSON-array day names, raw day names, null and [] as every day', () => {
    const now = at('2026-03-10T12:00:00Z'); // Tuesday
    expect(
      inTimeWindow(
        { days: '["MONDAY","TUESDAY"]', from: 0, to: 86_400 },
        now,
        'UTC',
      ),
    ).toBe(true);
    expect(
      inTimeWindow({ days: 'TUESDAY', from: 0, to: 86_400 }, now, 'UTC'),
    ).toBe(true);
    expect(inTimeWindow({ days: null, from: 0, to: 86_400 }, now, 'UTC')).toBe(
      true,
    );
    expect(inTimeWindow({ days: '[]', from: 0, to: 86_400 }, now, 'UTC')).toBe(
      true,
    );
    expect(
      inTimeWindow({ days: '["WEDNESDAY"]', from: 0, to: 86_400 }, now, 'UTC'),
    ).toBe(false);
  });

  it('blank or malformed days fail closed', () => {
    const now = at('2026-03-10T12:00:00Z');
    expect(inTimeWindow({ days: '', from: 0, to: 86_400 }, now, 'UTC')).toBe(
      false,
    );
    expect(
      inTimeWindow({ days: '[TUESDAY', from: 0, to: 86_400 }, now, 'UTC'),
    ).toBe(false);
    expect(
      inTimeWindow({ days: ' [] ', from: 0, to: 86_400 }, now, 'UTC'),
    ).toBe(false);
    expect(
      inTimeWindow(
        { days: ' ["TUESDAY"]', from: 0, to: 86_400 },
        now,
        'UTC',
      ),
    ).toBe(false);
    expect(
      inTimeWindow(
        { days: 5 as unknown as string, from: 0, to: 86_400 },
        now,
        'UTC',
      ),
    ).toBe(false);
  });

  it('uses strict boundaries: from < local < to', () => {
    const w = { days: '["TUESDAY"]', from: 10 * 3600, to: 12 * 3600 };
    expect(inTimeWindow(w, at('2026-03-10T10:00:00Z'), 'UTC')).toBe(false);
    expect(inTimeWindow(w, at('2026-03-10T11:59:00Z'), 'UTC')).toBe(true);
    expect(inTimeWindow(w, at('2026-03-10T12:00:00Z'), 'UTC')).toBe(false);
  });

  it('a window crossing midnight belongs to the day it started', () => {
    const w = { days: '["TUESDAY"]', from: 22 * 3600, to: 2 * 3600 };
    expect(inTimeWindow(w, at('2026-03-10T23:00:00Z'), 'UTC')).toBe(true); // Tue 23:00
    expect(inTimeWindow(w, at('2026-03-11T01:00:00Z'), 'UTC')).toBe(true); // Wed 01:00
    expect(inTimeWindow(w, at('2026-03-10T01:00:00Z'), 'UTC')).toBe(false); // Tue 01:00 is Mon's night
    expect(inTimeWindow(w, at('2026-03-11T03:00:00Z'), 'UTC')).toBe(false);
  });

  it('Sunday window crossing midnight spills into Monday', () => {
    const w = { days: '["SUNDAY"]', from: 23 * 3600, to: 3600 };
    expect(inTimeWindow(w, at('2026-03-09T00:30:00Z'), 'UTC')).toBe(true); // Mon 00:30
  });

  it('follows DST: the same wall clock time maps to a different UTC instant', () => {
    const w = { days: '["SATURDAY"]', from: 9 * 3600, to: 10 * 3600 };
    expect(
      inTimeWindow(w, at('2026-03-07T14:30:00Z'), 'America/New_York'),
    ).toBe(true); // EST, UTC-5 -> 09:30
    expect(
      inTimeWindow(w, at('2026-03-14T13:30:00Z'), 'America/New_York'),
    ).toBe(true); // EDT, UTC-4 -> 09:30
    expect(
      inTimeWindow(w, at('2026-03-14T14:30:00Z'), 'America/New_York'),
    ).toBe(false); // 10:30
  });

  it('fails closed on a bad zone, null times or unreadable seconds', () => {
    const now = at('2026-03-10T12:00:00Z');
    expect(
      inTimeWindow(
        { days: '["TUESDAY"]', from: 0, to: 86_400 },
        now,
        'Not/AZone',
      ),
    ).toBe(false);
    expect(
      inTimeWindow({ days: '["TUESDAY"]', from: null, to: 86_400 }, now, 'UTC'),
    ).toBe(false);
    expect(
      inTimeWindow({ days: '["TUESDAY"]', from: 0, to: null }, now, 'UTC'),
    ).toBe(false);
    expect(
      inTimeWindow(
        { days: '["TUESDAY"]', from: Number.NaN, to: 86_400 },
        now,
        'UTC',
      ),
    ).toBe(false);
    expect(
      inTimeWindow({ days: '["TUESDAY"]', from: -1, to: 86_400 }, now, 'UTC'),
    ).toBe(false);
  });

  it('is applied by experienceApplies', () => {
    const e = exp({
      timeWindow: { days: '["TUESDAY"]', from: 13 * 3600, to: 14 * 3600 },
    });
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
