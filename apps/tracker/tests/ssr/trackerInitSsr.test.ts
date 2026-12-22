// @vitest-environment node
import { describe, expect, it } from 'vitest';

describe('intemptjs entry in a plain Node environment (SSR)', () => {
  it('imports without touching window or document', async () => {
    expect(typeof window).toBe('undefined');
    await expect(import('../../src/entries/tracker.ts')).resolves.toBeDefined();
  });

  it('init() is a no-op that returns null on the server', async () => {
    const { init } = await import('../../src/entries/tracker.ts');
    expect(init({ token: 'x'.repeat(24) })).toBeNull();
  });

  it('flag reads and the flags wait resolve immediately without a window', async () => {
    const { TokenFlags } =
      await import('../../src/intemptJs/modules/flags/tokenFlags.ts');
    const flags = new TokenFlags(() => true);
    const detail = await flags.detail('k', undefined, 'dflt');
    expect(detail).toEqual({
      value: 'dflt',
      reason: 'error',
      errorCode: 'FLAG_NOT_FOUND',
    });
    const settled = await Promise.race([
      flags.ready().then(() => 'ready'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 100)),
    ]);
    expect(settled).toBe('ready');
  });
});
