import { afterEach, describe, expect, it } from 'vitest';
import { isLocalHost } from '../../src/shared/localhostGuard.ts';
import { EnvConfig } from '../../src/shared/envConfig.ts';

afterEach(() => {
  EnvConfig.reset();
});

describe('localhost guard in the lsl build', () => {
  it('does not treat localhost as blocked when VITE_ENV is lsl', () => {
    EnvConfig.initFromValues({ VITE_ENV: 'lsl' });
    expect(isLocalHost('localhost')).toBe(false);
    expect(isLocalHost('127.0.0.1')).toBe(false);
  });

  it('still blocks localhost in production', () => {
    EnvConfig.initFromValues({ VITE_ENV: 'production' });
    expect(isLocalHost('localhost')).toBe(true);
    expect(isLocalHost('127.0.0.1')).toBe(true);
  });
});
