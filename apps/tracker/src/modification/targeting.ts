import type {
  DomainPayload,
  PayloadExperience,
  PayloadVariant,
  TargetingFields,
  TimeWindow,
} from './payload.types.ts';

export interface TargetingContext {
  url: string;
  device: 'mobile' | 'desktop';
  now: Date;
  /** Project timezone (handshake value; payload orgTimezone is only a fallback). */
  timezone: string;
  segmentIds: number[];
}

export const ALL_SEGMENTS = -1;
const DAY_NAMES = [
  'SUNDAY',
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
];

/** Day index (0 = Sunday) and seconds of day at `now` in `timeZone`; null if the zone is unknown. */
function zonedClock(
  now: Date,
  timeZone: string,
): { day: number; second: number } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'long',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    const day = DAY_NAMES.indexOf(get('weekday').toUpperCase());
    const hour = Number(get('hour')) % 24;
    const minute = Number(get('minute'));
    const second = Number(get('second'));
    if (
      day < 0 ||
      !Number.isFinite(hour) ||
      !Number.isFinite(minute) ||
      !Number.isFinite(second)
    ) {
      return null;
    }
    return { day, second: hour * 3600 + minute * 60 + second };
  } catch {
    return null;
  }
}

/**
 * Server parity (`Targeting.matchesTimeWindow`): only null or `"[]"` days means every day;
 * stored JSON-array day names (or a raw day-name string) are matched case-insensitively;
 * malformed bracketed text or a blank string fails closed.
 */
function matchesDays(days: unknown, day: number): boolean {
  if (days === null) return true;
  if (typeof days !== 'string') return false;
  const raw = days;
  if (raw === '[]') return true;
  if (raw === '') return false;
  const trimmed = raw.trim();
  if (trimmed !== raw && trimmed.startsWith('[')) return false;
  const dayName = DAY_NAMES[day] as string;
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return false;
      return parsed
        .map((value) => String(value).trim().toUpperCase())
        .includes(dayName);
    } catch {
      return false;
    }
  }
  return raw
    .toUpperCase()
    .split(/[^A-Z]+/)
    .filter(Boolean)
    .includes(dayName);
}

/**
 * Exact server parity (`Targeting.matchesTimeWindow`): strict boundaries
 * (`from < local < to`), overnight (`from > to`) as `local > from || local < to`,
 * and an after-midnight part belongs to the previous local day. Null from/to,
 * unreadable values or an unknown timezone fail closed.
 */
export function inTimeWindow(
  w: TimeWindow,
  now: Date,
  timeZone: string,
): boolean {
  if (!w || w.from === null || w.to === null) return false;
  const from = w.from;
  const to = w.to;
  if (
    !Number.isFinite(from) ||
    !Number.isFinite(to) ||
    from < 0 ||
    to < 0 ||
    from > 86_400 ||
    to > 86_400
  ) {
    return false;
  }
  const clock = zonedClock(now, timeZone);
  if (!clock) return false;
  const local = clock.second;
  const overnight = from > to;
  const inWindow = overnight
    ? from < local || local < to
    : from < local && local < to;
  if (!inWindow) return false;
  const day = overnight && local < to ? (clock.day + 6) % 7 : clock.day;
  return matchesDays(w.days, day);
}

export function matchesUrl(conditions: string[], url: string): boolean {
  if (conditions.length === 0) return true;
  return conditions.some((source) => {
    try {
      return new RegExp(source).test(url);
    } catch {
      return false;
    }
  });
}

export function matchesTargeting(
  t: TargetingFields,
  ctx: TargetingContext,
): boolean {
  if (t.segmentId !== ALL_SEGMENTS && !ctx.segmentIds.includes(t.segmentId)) {
    return false;
  }
  if (t.device && t.device !== 'all' && t.device !== ctx.device) return false;
  if (!matchesUrl(t.urlConditions, ctx.url)) return false;
  if (t.timeWindow && !inTimeWindow(t.timeWindow, ctx.now, ctx.timezone)) {
    return false;
  }
  return true;
}

/** Epoch seconds, strict start and end, matching server `Targeting.matchesDateRange`. */
export function inDateRange(
  range: PayloadExperience['dateRange'],
  now: Date,
): boolean {
  if (!range) return true;
  const t = Math.floor(now.getTime() / 1000);
  if (range.start !== null && !(range.start < t)) return false;
  if (range.end !== null && !(range.end > t)) return false;
  return true;
}

export function experienceApplies(
  exp: PayloadExperience,
  ctx: TargetingContext,
): boolean {
  return inDateRange(exp.dateRange, ctx.now) && matchesTargeting(exp, ctx);
}

/** An assigned variant with its own targeting that fails renders control. */
export function variantApplies(
  variant: PayloadVariant,
  ctx: TargetingContext,
): boolean {
  return matchesTargeting(variant, ctx);
}

/**
 * Pure: no network, no storage. Experiences absent from the payload are never
 * returned, even when a stored answer exists (30 Nov ruling).
 */
export function evaluate(
  payload: DomainPayload,
  ctx: TargetingContext,
): PayloadExperience[] {
  return payload.experiences.filter((e) => experienceApplies(e, ctx));
}
