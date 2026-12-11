import type { PagePattern } from './shared/productPage.ts';

/** contracts.md C-5.1 domain payload, as the SDK reads it. */
export interface TimeWindow {
  /** 0 = Sunday .. 6 = Saturday, in the org timezone. Day of the window's START. */
  days: number[];
  /** "HH:mm" in the org timezone. from > to means the window crosses midnight. */
  from: string;
  to: string;
}

export interface TargetingFields {
  segmentId: number;
  device: 'all' | 'desktop' | 'mobile' | null;
  timeWindow: TimeWindow | null;
  urlConditions: string[];
}

export interface PayloadVariant extends TargetingFields {
  id: string;
  key: string;
  split: number;
}

export interface PayloadExperience extends TargetingFields {
  id: string;
  type: string;
  priority: number | null;
  exclusionGroup: { id: string; offset: number; share: number } | null;
  /** ISO-8601 instants; null = open ended. */
  dateRange: { start: string | null; end: string | null } | null;
  display: 'once' | 'once_per_visit' | 'always';
  variants: PayloadVariant[];
  control: { split: number };
}

export interface DomainPayload {
  v: 1;
  sourceId: string;
  orgTimezone: string;
  generatedAt: string;
  experiences: PayloadExperience[];
  /**
   * ASSUMPTION (gap for Lanes 5/7): no delivery of Lane 7's `pagePatterns` to the SDK exists
   * (they sit in the internal RSocket `sources.getSecurity` record); read from the payload when
   * Lane 5 adds them to C-5.1.
   */
  pagePatterns?: PagePattern[];
  /** C-35.4: live flags, keys and types only; values come from the handshake/stream. */
  flags?: { kind: 'flag'; key: string; valueType: string }[];
}
