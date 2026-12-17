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
    delete (document as { currentScript?: unknown }).currentScript;
  });

  it('initialises the tracker with the injected token', async () => {
    (globalThis as { __INTEMPT_TOKEN__?: string }).__INTEMPT_TOKEN__ = TOKEN;
    await import('../src/main.ts');
    expect(init).toHaveBeenCalledWith({ token: TOKEN, shopify: false });
  });

  it('passes shopify=true from the script URL to init', async () => {
    Object.defineProperty(document, 'currentScript', {
      configurable: true,
      value: { src: `https://cdn.intempt.com/v1/${TOKEN}?shopify=true` },
    });
    await import('../src/main.ts');
    expect(init).toHaveBeenCalledWith({ token: TOKEN, shopify: true });
  });

  it('does nothing and does not throw when no token is found', async () => {
    await import('../src/main.ts');
    expect(init).not.toHaveBeenCalled();
  });
});
