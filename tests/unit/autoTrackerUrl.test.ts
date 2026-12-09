import { describe, expect, it } from 'vitest';
import { buildTrackUrl } from '../../src/intemptJs/modules/autoTracker/autoTracker.url.ts';
import { authorizationHeader } from '../../src/modification/shared/sourceAuth.ts';
import type { IntemptConfig } from '../../src/intemptJs/types/intemptJs.types.ts';

const API = 'https://api.example.com/v1';
const LEGACY = { organization: 'acme', project: 'proj-1', sourceId: 'src-1' };

const cfg = (over: Partial<IntemptConfig>) =>
  ({ ...LEGACY, ...over }) as IntemptConfig;

describe('buildTrackUrl (TL-7, C-7.2b)', () => {
  it('posts a bare source token to /v1/track', () => {
    expect(buildTrackUrl(API, cfg({ token: '0123456789abcdefghjkmnpq' }))).toBe(
      `${API}/track?ip=1`,
    );
  });

  it('keeps the ip=0 switch on the short route', () => {
    expect(
      buildTrackUrl(
        API,
        cfg({
          token: '0123456789abcdefghjkmnpq',
          useIpAddressForGeolocation: false,
        }),
      ),
    ).toBe(`${API}/track?ip=0`);
  });

  it('keeps the long source token on the per-source route', () => {
    expect(buildTrackUrl(API, cfg({ token: 'pk_1.claims.secret' }))).toBe(
      `${API}/acme/projects/proj-1/sources/src-1/track?ip=1`,
    );
  });

  it('keeps the legacy write key on the per-source route', () => {
    expect(buildTrackUrl(API, cfg({ writeKey: 'user.pass' }))).toBe(
      `${API}/acme/projects/proj-1/sources/src-1/track?ip=1`,
    );
  });

  it('sends the bare token as "Source <token>" and nothing else', () => {
    expect(authorizationHeader({ token: '0123456789abcdefghjkmnpq' })).toBe(
      'Source 0123456789abcdefghjkmnpq',
    );
  });
});
