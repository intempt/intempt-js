export const SECTION_ID_ATTR = 'data-section-id';

export const SECTION_SELECTOR = `[${SECTION_ID_ATTR}]`;

export function sectionIdOf(target: unknown): string | undefined {
  if (typeof Node === 'undefined' || !(target instanceof Node)) {
    return undefined;
  }
  const start = target instanceof Element ? target : target.parentElement;
  const id = start?.closest(SECTION_SELECTOR)?.getAttribute(SECTION_ID_ATTR);
  return id ? id : undefined;
}

export function currentEventTarget(): EventTarget | null | undefined {
  return (globalThis as { event?: Event }).event?.target;
}

export function withSectionId<T extends Record<string, unknown>>(
  data: T | undefined,
  element: unknown,
): T | undefined {
  const sectionId = sectionIdOf(element ?? currentEventTarget());
  if (!sectionId || data?.section_id !== undefined) return data;
  return { ...(data ?? {}), section_id: sectionId } as unknown as T;
}

export const OID_ATTR = 'data-oid';

export function oidOf(target: unknown): string | undefined {
  if (typeof Node === 'undefined' || !(target instanceof Node)) {
    return undefined;
  }
  const start = target instanceof Element ? target : target.parentElement;
  const oid = start?.closest(`[${OID_ATTR}]`)?.getAttribute(OID_ATTR);
  return oid ? oid : undefined;
}
