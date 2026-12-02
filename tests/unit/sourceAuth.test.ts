import { describe, expect, it } from 'vitest';
import {
  authorizationHeader,
  readTokenClaims,
} from '../../src/intemptJs/modules/auth/sourceAuth.ts';
import { IntemptJsGuard } from '../../src/intemptJs/guards/intemptJs.guard.ts';

const b64 = (value: unknown): string =>
  btoa(JSON.stringify(value))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const tokenWith = (claims: unknown): string =>
  `${b64({ alg: 'ES256' })}.${b64(claims)}.sig`;
const SOURCE = '1841503112918048768';
const TOKEN = tokenWith({ org: 'acme', project: 'shop', source: SOURCE });

describe('readTokenClaims', () => {
  it('reads org, project and source from the payload', () => {
    expect(readTokenClaims(TOKEN)).toEqual({
      organization: 'acme',
      project: 'shop',
      sourceId: SOURCE,
    });
  });

  it.each([
    ['one segment', 'abc'],
    ['two segments', 'a.b'],
    ['empty segment', `${b64({})}..sig`],
    ['payload not base64 JSON', 'a.!!!.c'],
    ['payload not an object', `a.${b64('text')}.c`],
    [
      'numeric source (would be rounded)',
      tokenWith({ org: 'a', project: 'p', source: 1841503112918048768 }),
    ],
    ['missing claim', tokenWith({ org: 'a', project: 'p' })],
    ['empty claim', tokenWith({ org: '', project: 'p', source: '1' })],
  ])('returns null for %s', (_label, token) => {
    expect(readTokenClaims(token)).toBeNull();
  });
});

describe('authorizationHeader', () => {
  it('sends the token as Source and ignores the write key', () => {
    expect(authorizationHeader({ token: TOKEN, writeKey: 'p.s' })).toBe(
      `Source ${TOKEN}`,
    );
  });

  it('keeps Basic for a legacy write key', () => {
    expect(authorizationHeader({ writeKey: 'pfx.sec' })).toBe(
      `Basic ${btoa('pfx:sec')}`,
    );
  });

  it('keeps Basic when the token is empty', () => {
    expect(authorizationHeader({ token: '', writeKey: 'pfx.sec' })).toBe(
      `Basic ${btoa('pfx:sec')}`,
    );
  });
});

describe('IntemptJsGuard.isValidConfig with a token', () => {
  const guard = new IntemptJsGuard();

  it('accepts a token with no write key, org, project or source', () => {
    expect(guard.isValidConfig({ token: TOKEN })).toBe(true);
  });

  it('still requires the four fields without a token', () => {
    expect(() => guard.isValidConfig({ organization: 'a' })).toThrow(
      /must be provided/,
    );
  });
});
