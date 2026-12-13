import { describe, expect, it } from 'vitest';
import {
  authorizationHeader,
  isShortToken,
} from '../../src/modification/shared/sourceAuth.ts';

const SHORT = 'abcdefghjkmnpqrstvwxyz01';

describe('authorizationHeader', () => {
  it('sends the short token as Source', () => {
    expect(authorizationHeader(SHORT)).toBe(`Source ${SHORT}`);
  });
});

describe('isShortToken (C-7.2b)', () => {
  it('accepts 24 lowercase Crockford base32 characters', () => {
    expect(isShortToken(SHORT)).toBe(true);
  });

  it.each([
    ['a three-part JWT', 'aaa.bbb.ccc'],
    ['a legacy write key', 'prefix.secret'],
    ['too short', SHORT.slice(1)],
    ['too long', `${SHORT}a`],
    ['an excluded letter (i, l, o, u)', `${SHORT.slice(1)}u`],
    ['uppercase', SHORT.toUpperCase()],
    ['empty', ''],
    ['null', null],
    ['undefined', undefined],
  ])('rejects %s', (_label, token) => {
    expect(isShortToken(token)).toBe(false);
  });
});
