import { describe, expect, it } from 'vitest';
import { resolveToken } from '../src/token.ts';

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const script = (src: string) => ({ src }) as HTMLScriptElement;

describe('resolveToken (contracts.md C-7.4 PROPOSED, lane 34)', () => {
  it('reads the token from the last path segment of its own script URL', () => {
    expect(resolveToken(script(`https://cdn.intempt.com/v1/${TOKEN}`))).toBe(
      TOKEN,
    );
  });

  it('ignores a query string and a trailing slash', () => {
    expect(
      resolveToken(script(`https://cdn.intempt.com/v1/${TOKEN}/?x=1`)),
    ).toBe(TOKEN);
  });

  it('prefers an injected token over the URL', () => {
    const other = 'zzzzzzzzzzzzzzzzzzzzzzzz'.replace(/z/g, 'a');
    expect(
      resolveToken(script(`https://cdn.intempt.com/v1/${TOKEN}`), other),
    ).toBe(other);
  });

  it('accepts an injected token with no script element (currentScript is null)', () => {
    expect(resolveToken(null, TOKEN)).toBe(TOKEN);
  });

  it('never reads the frozen /v1/intempt.min.js as a token', () => {
    expect(
      resolveToken(script('https://cdn.intempt.com/v1/intempt.min.js?key=x')),
    ).toBeNull();
  });

  it('never reads an old three-part signed token as a short token', () => {
    expect(resolveToken(script('https://cdn.intempt.com/a.b.c'))).toBeNull();
  });

  it('rejects an injected value that is not a short token', () => {
    expect(resolveToken(null, 'not a token')).toBeNull();
  });
});
