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
  orgTimezone: string;
  segmentIds: number[];
}

const ALL_SEGMENTS = -1;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function minutes(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h > 23 || min > 59 ? null : h * 60 + min;
}

/** Day index (0 = Sunday) and minute of day at `now` in `timeZone`; null if the zone is unknown. */
function zonedClock(
  now: Date,
  timeZone: string,
): { day: number; minute: number } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    const day = WEEKDAYS.indexOf(get('weekday'));
    if (day < 0) return null;
    return { day, minute: Number(get('hour')) * 60 + Number(get('minute')) };
  } catch {
    return null;
  }
}

/**
 * Fails closed: an unreadable window or an unknown timezone means "outside", because
 * rendering a time-limited experience at the wrong time is worse than rendering control.
 */
export function inTimeWindow(
  w: TimeWindow,
  now: Date,
  timeZone: string,
): boolean {
  const from = minutes(w.from);
  const to = minutes(w.to);
  const clock = zonedClock(now, timeZone);
  if (from === null || to === null || !clock) return false;
  if (from <= to) {
    return (
      w.days.includes(clock.day) && clock.minute >= from && clock.minute < to
    );
  }
  if (clock.minute >= from) return w.days.includes(clock.day);
  if (clock.minute < to) return w.days.includes((clock.day + 6) % 7);
  return false;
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
  if (t.timeWindow && !inTimeWindow(t.timeWindow, ctx.now, ctx.orgTimezone)) {
    return false;
  }
  return true;
}

function inDateRange(
  range: PayloadExperience['dateRange'],
  now: Date,
): boolean {
  if (!range) return true;
  const t = now.getTime();
  if (range.start && t < Date.parse(range.start)) return false;
  if (range.end && t >= Date.parse(range.end)) return false;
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
