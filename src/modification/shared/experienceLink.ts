/**
 * The Studio-inserted `<link rel="preload" as="fetch" href=".../experiences/<id-or-token>.json">`
 * (contracts.md C-5.1, C-6.3). Its presence is the only switch that starts modification.
 */
const EXPERIENCE_PATH = /\/experiences\/[^/?#]+\.json(?:[?#]|$)/;

export function findExperienceLink(
  doc: Document = document,
): HTMLLinkElement | null {
  const links = doc.head?.querySelectorAll<HTMLLinkElement>(
    'link[rel="preload"][as="fetch"]',
  );
  return (
    Array.from(links ?? []).find((l) => EXPERIENCE_PATH.test(l.href)) ?? null
  );
}
