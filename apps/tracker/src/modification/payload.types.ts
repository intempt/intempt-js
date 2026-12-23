import type { PagePattern } from './shared/productPage.ts';

/** contracts.md C-5.1 domain payload, as the SDK reads it. */
export interface TimeWindow {
  /** JSON-array day names as stored (e.g. `["MONDAY"]`), null or `"[]"` = every day. */
  days: string | null;
  /** Wall-clock seconds of day in the project timezone. */
  from: number | null;
  to: number | null;
}

export interface TargetingFields {
  segmentId: number;
  device: 'all' | 'desktop' | 'mobile' | null;
  timeWindow: TimeWindow | null;
  urlConditions: string[];
}

export interface PayloadVariant extends TargetingFields {
  id: string;
  key: string | null;
  split: number;
  display?: 'once' | 'once_per_visit' | 'always';
  /** Server order, lowest first. Absent on payload files published before C-5.1 priority; no fall-through then. */
  priority?: number | null;
}

export interface PayloadExperience extends Omit<TargetingFields, 'segmentId'> {
  /** Absent when the experience names segmentIds: the server then omits it on the wire (DomainPayloadBuilder.java:55). */
  segmentId?: number;
  /** Set when a rule names a segment pair (DomainPayload.java:22, ExperienceConfigStore.java:136-139). Non-empty gates the page. */
  segmentIds?: number[] | null;
  id: string;
  type: string;
  priority: number | null;
  exclusionGroup: { id: string; offset: number; share: number } | null;
  /** Epoch seconds; null = open ended. */
  dateRange: { start: number | null; end: number | null } | null;
  display: 'once' | 'once_per_visit' | 'always';
  variants: PayloadVariant[];
  control: { split: number };
  /** Flag key, present on flag experiences only. */
  key?: string;
  valueType?: string;
}

export interface DomainPayload {
  v: 1;
  sourceId: string;
  orgTimezone: string;
  generatedAt: string;
  experiences: PayloadExperience[];
  /** From the index's `source.pagePatterns`, or the top-level one an older index carries. */
  pagePatterns?: PagePattern[];
  /** C-35.4: live flags, keys and types only; values come from the handshake/stream. */
  flags?: { kind: 'flag'; key: string; valueType: string }[];
}
