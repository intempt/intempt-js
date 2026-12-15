import { afterEach, describe, expect, it } from 'vitest';
import {
  configIndexUrl,
  DEFAULT_CDN_HOST,
  resolveCdnHost,
} from '../../src/modification/shared/configUrl.ts';
import { EnvConfig } from '../../src/shared/envConfig.ts';

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';

afterEach(() => {
  EnvConfig.reset();
  EnvConfig.initFromValues({ VITE_ENV: 'production' });
});

describe('loopback http CDN base is gated to the lsl build', () => {
  it('allows http loopback cdnHost and base link when VITE_ENV is lsl', () => {
    EnvConfig.initFromValues({ VITE_ENV: 'lsl' });
    expect(resolveCdnHost('http://localhost:9300/cdn/')).toBe(
      'http://localhost:9300/cdn/',
    );
    expect(resolveCdnHost(undefined, 'http://localhost:9300/cdn/')).toBe(
      'http://localhost:9300/cdn/',
    );
    expect(configIndexUrl(TOKEN, 'http://localhost:9300/cdn/')).toBe(
      `http://localhost:9300/cdn/${TOKEN}/experiences/index.json`,
    );
  });

  it('rejects http loopback cdnHost and base link in production', () => {
    EnvConfig.initFromValues({ VITE_ENV: 'production' });
    expect(resolveCdnHost('http://localhost:9300/cdn/')).toBe(DEFAULT_CDN_HOST);
    expect(resolveCdnHost(undefined, 'http://localhost:9300/cdn/')).toBe(
      DEFAULT_CDN_HOST,
    );
    expect(configIndexUrl(TOKEN, 'http://localhost:9300/cdn/')).toBe(
      `https://cdn.intempt.com/${TOKEN}/experiences/index.json`,
    );
  });

  it('rejects non-loopback http even in lsl', () => {
    EnvConfig.initFromValues({ VITE_ENV: 'lsl' });
    expect(resolveCdnHost('http://insecure.test/cdn/')).toBe(DEFAULT_CDN_HOST);
  });
});
