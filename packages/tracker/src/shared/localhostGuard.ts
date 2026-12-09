/**
 * The frozen core blocks `localhost` and `127.0.0.1` (guard `block-localhost`); the new tracker
 * and modification entries do the same, plus `*.localhost` and the IPv6 loopback (plan 111).
 * Matched on the whole host or a `.localhost` suffix, so `mylocalhost.com` is not blocked.
 */
export function isLocalHost(
  hostname: string = typeof location === 'undefined' ? '' : location.hostname,
): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    host.endsWith('.localhost')
  );
}
