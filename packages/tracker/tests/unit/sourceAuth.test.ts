import { describe, expect, it } from 'vitest';
import {
  authorizationHeader,
  basicAuthorization,
  readTokenClaims,
} from '../../src/modification/shared/sourceAuth.ts';

const b64 = (v: unknown) =>
  btoa(JSON.stringify(v))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const tok = (payload: unknown) => `${b64({ alg: 'x' })}.${b64(payload)}.sig`;

describe('authorizationHeader', () => {
  it('prefers the client token over the write key', () => {
    expect(authorizationHeader({ token: 'a.b.c', writeKey: 'u.p' })).toBe(
      'Source a.b.c',
    );
  });

  it('falls back to Basic from the prefix.secret write key', () => {
    expect(authorizationHeader({ writeKey: 'user.secret' })).toBe(
      `Basic ${btoa('user:secret')}`,
    );
    expect(authorizationHeader({ token: null, writeKey: 'user.secret' })).toBe(
      `Basic ${btoa('user:secret')}`,
    );
  });

  it('builds Basic from a missing key as empty text', () => {
    expect(authorizationHeader({})).toBe(`Basic ${btoa(':undefined')}`);
    expect(basicAuthorization('a', 'b')).toBe(`Basic ${btoa('a:b')}`);
  });
});

describe('readTokenClaims', () => {
  const ok = { org: 'acme', project: 'shop', source: '184' };

  it('reads org, project and source', () => {
    expect(readTokenClaims(tok(ok))).toEqual({
      organization: 'acme',
      project: 'shop',
      sourceId: '184',
    });
  });

  it('reads base64url with - and _ and unpadded segments', () => {
    const payload = { org: '>>>???', project: '~~~', source: 's' };
    expect(readTokenClaims(tok(payload))?.organization).toBe('>>>???');
  });

  it('rejects the wrong segment count or an empty segment', () => {
    expect(readTokenClaims('a.b')).toBeNull();
    expect(readTokenClaims('a.b.c.d')).toBeNull();
    expect(readTokenClaims(`${b64({})}..sig`)).toBeNull();
    expect(readTokenClaims(`.${b64(ok)}.sig`)).toBeNull();
    expect(readTokenClaims(`${b64({})}.${b64(ok)}.`)).toBeNull();
  });

  it('rejects a payload that is not an object or not valid', () => {
    expect(readTokenClaims(tok(null))).toBeNull();
    expect(readTokenClaims(tok('str'))).toBeNull();
    expect(readTokenClaims('a.@@@.c')).toBeNull();
  });

  it('rejects a missing, empty or non-string claim (a number would round)', () => {
    for (const k of ['org', 'project', 'source']) {
      expect(readTokenClaims(tok({ ...ok, [k]: '' }))).toBeNull();
      expect(readTokenClaims(tok({ ...ok, [k]: 5 }))).toBeNull();
      const { [k]: _, ...rest } = ok as Record<string, string>;
      expect(readTokenClaims(tok(rest))).toBeNull();
    }
  });
});
