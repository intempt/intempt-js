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

describe('extractProductId: anchored regex patterns (C-7.1)', () => {
  it('without a named group the id is the last path segment', () => {
    expect(
      extractProductId([p('^/products/[^/]+$')], at('/products/abc')),
    ).toBe('abc');
  });

  it('ignores a trailing slash when taking the last segment', () => {
    expect(
      extractProductId([p('^/products/[^/]+/?$')], at('/products/abc/')),
    ).toBe('abc');
  });

  it('a named id group wins over the last segment', () => {
    expect(
      extractProductId([p('^/p/(?<id>[^/]+)/extra$')], at('/p/abc/extra')),
    ).toBe('abc');
  });

  it('reads another named group through path:<name>', () => {
    expect(
      extractProductId([p('^/s/(?<sku>[^/]+)/x$', 'path:sku')], at('/s/red/x')),
    ).toBe('red');
  });

  it('an optional group that did not match is not an id', () => {
    expect(
      extractProductId(
        [p('^/p/(?<sku>\\d+)(?:/(?<v>x))?$', 'path:v')],
        at('/p/5'),
      ),
    ).toBeNull();
  });

  it('the root path has no last segment, so no id', () => {
    expect(extractProductId([p('^/$')], at('/'))).toBeNull();
  });

  it('decodes the last segment', () => {
    expect(extractProductId([p('^/p/.+$')], at('/p/a%20b'))).toBe('a b');
  });
});

describe('extractProductId: pattern edges', () => {
  it('a lone ":" segment is literal, not a param', () => {
    expect(extractProductId([p('/p/:', 'path:')], at('/p/x'))).toBeNull();
  });

  it('a template that does not match yields null even when a query id exists', () => {
    expect(
      extractProductId([p('/about', 'query:pid')], at('/other', '?pid=7')),
    ).toBeNull();
  });

  it('skips a pattern whose kind is not product', () => {
    const other = {
      ...p('/p/:id'),
      kind: 'collection',
    } as unknown as PagePattern;
    expect(extractProductId([other], at('/p/1'))).toBeNull();
  });

  it('an unknown idFrom kind reads nothing, even with a document', () => {
    document.body.innerHTML = '<meta id="m" content="m-1">';
    expect(
      extractProductId([p('/x', 'weird:#m')], at('/x'), document),
    ).toBeNull();
  });
});

describe('extractProductId: path:<name> without a named group', () => {
  it.each([
    '^/products/[^/]+$',
    '^/products/[^/]+/?$',
    '^/products/([^/]+)$',
    '^/products/(?:[^/]+)/?$',
  ])('%s reads the last segment', (pattern) => {
    expect(
      extractProductId(
        [p(pattern, 'path:slug')],
        at(
          pattern.includes('/?')
            ? '/products/blue%20shirt/'
            : '/products/blue%20shirt',
        ),
      ),
    ).toBe('blue shirt');
  });

  it.each([
    ['^/products/[^/]+/reviews$', '/products/abc/reviews'],
    ['^/c/[^/]+/[^/]+$', '/c/shoes/abc'],
    ['^/c/(?<kind>[^/]+)/[^/]+$', '/c/shoes/abc'],
    ['^/products/.+$', '/products/abc'],
  ])('%s does not guess for another name', (pattern, path) => {
    expect(extractProductId([p(pattern, 'path:slug')], at(path))).toBeNull();
  });
});
