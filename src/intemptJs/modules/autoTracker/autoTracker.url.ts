import { IntemptConfig } from '../../types/intemptJs.types.ts';

/**
 * Build the `/track` URL both auto-tracker send paths post to.
 *
 * A bare (dot-less) source token carries no claims, so the gateway resolves the
 * source from it and the SDK posts to `/track` (C-7.2b); a long `a.b.c` token or
 * the legacy write key keeps the per-source route.
 *
 * `?ip=1` asks the platform to derive country/region/city from the address the
 * request already arrives on; `?ip=0` when the customer has set
 * `useIpAddressForGeolocation: false`. Written once so the two send sites
 * (`autoTracker.eventPool.ts` and `autoTracker.transport.ts`) cannot drift.
 */
export function buildTrackUrl(api: string, config: IntemptConfig): string {
  const { organization, sourceId, project, token } = config;
  const ip = config.useIpAddressForGeolocation === false ? '0' : '1';

  if (token && !token.includes('.')) {
    return `${api}/track?ip=${ip}`;
  }

  return `${api}/${organization}/projects/${project}/sources/${sourceId}/track?ip=${ip}`;
}
