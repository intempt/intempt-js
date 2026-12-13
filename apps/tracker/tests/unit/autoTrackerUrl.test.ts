import { describe, expect, it } from 'vitest';
import {
  buildRouteUrl,
  buildTrackUrl,
} from '../../src/intemptJs/modules/autoTracker/autoTracker.url.ts';
import type { IntemptConfig } from '../../src/intemptJs/types/intemptJs.types.ts';

const API = 'https://api.example.com/v1';
const cfg = (over: Partial<IntemptConfig> = {}) =>
  ({ token: 'abcdefghjkmnpqrstvwxyz01', ...over }) as IntemptConfig;

describe('buildTrackUrl (TL-7, C-7.2b)', () => {
  it('posts to /v1/track with no org, project or source in the URL', () => {
    expect(buildTrackUrl(API, cfg())).toBe(`${API}/track?ip=1`);
  });

  it('keeps the ip=0 switch', () => {
    expect(buildTrackUrl(API, cfg({ useIpAddressForGeolocation: false }))).toBe(
      `${API}/track?ip=0`,
    );
  });
});

describe('buildRouteUrl', () => {
  it('appends the route to the api and nothing else', () => {
    expect(buildRouteUrl(API, '/consents/data')).toBe(`${API}/consents/data`);
    expect(buildRouteUrl(API, '/feeds/7/data')).toBe(`${API}/feeds/7/data`);
  });
});
