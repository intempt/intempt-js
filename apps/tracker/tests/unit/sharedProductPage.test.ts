import { describe, expect, it } from 'vitest';
import {
  extractProductId,
  type PagePattern,
} from '../../src/modification/shared/productPage.ts';

const p = (pattern: string, idFrom?: string): PagePattern => ({
  pattern,
  kind: 'product',
  idFrom,
});
const at = (pathname: string, search = '') => ({ pathname, search });

describe('extractProductId', () => {
  it('reads :id from /p/:id by default', () => {
    expect(extractProductId([p('/p/:id')], at('/p/sku-42'))).toBe('sku-42');
  });

  it('reads a named path param', () => {
    expect(
      extractProductId(
        [p('/shop/:slug/item', 'path:slug')],
        at('/shop/red-shoe/item'),
      ),
    ).toBe('red-shoe');
  });

  it('decodes the captured segment', () => {
    expect(extractProductId([p('/p/:id')], at('/p/a%20b'))).toBe('a b');
  });

  it('reads a query parameter', () => {
    expect(
      extractProductId([p('/product', 'query:pid')], at('/product', '?pid=77')),
    ).toBe('77');
  });

  it('reads a selector: content attribute first, then text', () => {
    document.body.innerHTML =
      '<meta id="m" content="m-1"><span id="s"> s-2 </span>';
    expect(extractProductId([p('/x', 'selector:#m')], at('/x'), document)).toBe(
      'm-1',
    );
    expect(extractProductId([p('/x', 'selector:#s')], at('/x'), document)).toBe(
      's-2',
    );
  });

  it('an invalid selector yields null instead of throwing', () => {
    expect(
      extractProductId([p('/x', 'selector:[[')], at('/x'), document),
    ).toBeNull();
  });

  it('no pattern, no match, or no id means null', () => {
    expect(extractProductId([], at('/p/1'))).toBeNull();
    expect(extractProductId([p('/p/:id')], at('/c/1'))).toBeNull();
    expect(
      extractProductId([p('/product', 'query:pid')], at('/product')),
    ).toBeNull();
    expect(extractProductId([p('/p/*')], at('/p/1'))).toBeNull();
  });

  it('wildcards and trailing slashes match', () => {
    expect(extractProductId([p('/a/*/p/:id')], at('/a/x/y/p/9/'))).toBe('9');
  });

  it('regex characters in a pattern are literal', () => {
    expect(extractProductId([p('/p.html/:id')], at('/pxhtml/1'))).toBeNull();
    expect(extractProductId([p('/p.html/:id')], at('/p.html/1'))).toBe('1');
  });

  it('the first pattern that yields an id wins; non-product kinds are skipped', () => {
    const other = {
      pattern: '/p/:id',
      kind: 'collection',
    } as unknown as PagePattern;
    expect(extractProductId([other, p('/p/:id')], at('/p/5'))).toBe('5');
  });

  it('an unusable idFrom falls through to the next pattern', () => {
    expect(
      extractProductId([p('/p/:id', 'bogus'), p('/p/:id')], at('/p/5')),
    ).toBe('5');
  });
});

describe('extractProductId with an anchored regex pattern (Lane 7, C-7.1)', () => {
  it('reads path:id as the last segment when the regex has no group', () => {
    expect(
      extractProductId(
        [p('^/products/[^/]+$', 'path:id')],
        at('/products/sku-9'),
      ),
    ).toBe('sku-9');
  });

  it('reads a named group, and a query param', () => {
    expect(
      extractProductId(
        [p('^/shop/(?<sku>[^/]+)/item$', 'path:sku')],
        at('/shop/red/item'),
      ),
    ).toBe('red');
    expect(
      extractProductId([p('^/product$', 'query:x')], at('/product', '?x=42')),
    ).toBe('42');
  });

  it('does not match a longer path', () => {
    expect(
      extractProductId([p('^/products/[^/]+$')], at('/products/a/reviews')),
    ).toBeNull();
  });
});
