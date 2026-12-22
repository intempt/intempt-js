import { EnvConfig } from './envConfig.ts';

/**
 * The frozen core blocks `localhost` and `127.0.0.1` (guard `block-localhost`); the new tracker
 * and modification entries do the same, plus `*.localhost` and the IPv6 loopback (plan 111).
 * Matched on the whole host or a `.localhost` suffix, so `mylocalhost.com` is not blocked.
 *
 * The local `lsl` build is developed on a localhost test app and opts out of the guard.
 */
export function isLocalHost(
  hostname: string = typeof location === 'undefined' ? '' : location.hostname,
): boolean {
  if (EnvConfig.getEnv() === 'lsl') return false;
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    host.endsWith('.localhost')
  );
}
