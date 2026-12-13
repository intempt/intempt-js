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
});
