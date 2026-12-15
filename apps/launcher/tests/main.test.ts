import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const init = vi.fn(() => ({}));
vi.mock('intemptjs', () => ({ init }));

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';

describe('launcher main', () => {
  beforeEach(() => {
    vi.resetModules();
    init.mockClear();
    delete (globalThis as { __INTEMPT_TOKEN__?: string }).__INTEMPT_TOKEN__;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('initialises the tracker with the injected token', async () => {
    (globalThis as { __INTEMPT_TOKEN__?: string }).__INTEMPT_TOKEN__ = TOKEN;
    await import('../src/main.ts');
    expect(init).toHaveBeenCalledWith({ token: TOKEN });
  });

  it('initialises the tracker on a localhost page', async () => {
    vi.stubGlobal('location', {
      hostname: 'localhost',
      href: 'http://localhost:5173/',
      origin: 'http://localhost:5173',
    });
    (globalThis as { __INTEMPT_TOKEN__?: string }).__INTEMPT_TOKEN__ = TOKEN;
    await import('../src/main.ts');
    expect(init).toHaveBeenCalledWith({ token: TOKEN });
  });

  it('does nothing and does not throw when no token is found', async () => {
    await import('../src/main.ts');
    expect(init).not.toHaveBeenCalled();
  });
});
