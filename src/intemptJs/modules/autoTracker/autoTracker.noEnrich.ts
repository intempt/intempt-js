type NoEnrichGlobal = { __intemptNoEnrich?: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function noEnrichRequested(): boolean {
  return (globalThis as NoEnrichGlobal).__intemptNoEnrich === true;
}

function stampEvent(event: unknown): unknown {
  if (!isRecord(event)) return event;
  const stamped: Record<string, unknown> = { ...event, noEnrich: true };
  if (isRecord(event.data)) stamped.data = { ...event.data, noEnrich: true };
  return stamped;
}

export function withNoEnrich(events: unknown[]): unknown[] {
  return noEnrichRequested() ? events.map(stampEvent) : events;
}
