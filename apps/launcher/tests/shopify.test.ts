import { describe, expect, it } from 'vitest';
import { resolveShopify } from '../src/shopify.ts';

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const script = (src: string) => ({ src }) as HTMLScriptElement;

describe('resolveShopify (reads ?shopify from the launcher script URL)', () => {
  it('is true for ?shopify=true', () => {
    expect(
      resolveShopify(
        script(`https://cdn.intempt.com/v1/${TOKEN}?shopify=true`),
      ),
    ).toBe(true);
  });

  it('is true for a bare ?shopify, ?shopify=1 and ?shopify=yes (shared helper rules)', () => {
    expect(
      resolveShopify(script(`https://cdn.intempt.com/v1/${TOKEN}?shopify`)),
    ).toBe(true);
    expect(
      resolveShopify(script(`https://cdn.intempt.com/v1/${TOKEN}?shopify=1`)),
    ).toBe(true);
    expect(
      resolveShopify(script(`https://cdn.intempt.com/v1/${TOKEN}?shopify=yes`)),
    ).toBe(true);
  });

  it('is false when the parameter is absent', () => {
    expect(resolveShopify(script(`https://cdn.intempt.com/v1/${TOKEN}`))).toBe(
      false,
    );
  });

  it('is false for ?shopify=false, even with other parameters', () => {
    expect(
      resolveShopify(
        script(`https://cdn.intempt.com/v1/${TOKEN}?shopify=false&x=1`),
      ),
    ).toBe(false);
  });

  it('is false when there is no script element', () => {
    expect(resolveShopify(null)).toBe(false);
  });

  it('is false for an unparsable script src', () => {
    expect(resolveShopify(script('not a url?shopify=true'))).toBe(false);
  });
});
