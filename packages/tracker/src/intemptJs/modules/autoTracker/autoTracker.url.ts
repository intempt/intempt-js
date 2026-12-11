import { IntemptConfig } from '../../types/intemptJs.types.ts';

/**
 * Build the `/track` URL both auto-tracker send paths post to. The gateway resolves the source
 * from the Source token, so no org, project or source id is in the URL (C-7.2b, plan 110).
 *
 * `?ip=1` asks the platform to derive country/region/city from the address the
 * request already arrives on; `?ip=0` when the customer has set
 * `useIpAddressForGeolocation: false`. Written once so the two send sites
 * (`autoTracker.eventPool.ts` and `autoTracker.transport.ts`) cannot drift.
 */
export function buildTrackUrl(api: string, config: IntemptConfig): string {
  const ip = config.useIpAddressForGeolocation === false ? '0' : '1';
  return `${api}/track?ip=${ip}`;
}

/** Every other call posts to the gateway's short `/v1/<route>`; `route` starts with a slash. */
export function buildRouteUrl(api: string, route: string): string {
  return `${api}${route}`;
}
