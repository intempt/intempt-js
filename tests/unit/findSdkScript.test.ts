import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnvConfig } from '../../src/shared/envConfig.ts';
import {
  findSdkScript,
  readEmbedToken,
} from '../../src/shared/findSdkScript.ts';

const CDN_LINK = 'https://cdn.example.com/v1/intempt.min.js';

describe('findSdkScript', () => {
  beforeEach(() => {
    EnvConfig.initFromValues({ VITE_CDN_LINK: CDN_LINK });
    document.querySelectorAll('script').forEach((s) => s.remove());
  });
  afterEach(() => {
    document.querySelectorAll('script').forEach((s) => s.remove());
  });

  it('returns the script whose src matches the CDN link', () => {
    const other = document.createElement('script');
    other.src = 'https://other.example.com/x.js';
    document.body.appendChild(other);
    const ours = document.createElement('script');
    ours.src = `${CDN_LINK}?organization=acme`;
    document.body.appendChild(ours);
    expect(findSdkScript()).toBe(ours);
  });

  it('returns null when no script matches', () => {
    const other = document.createElement('script');
    other.src = 'https://other.example.com/x.js';
    document.body.appendChild(other);
    expect(findSdkScript()).toBeNull();
  });
});

describe('findSdkScript, token embed (C-7.4)', () => {
  const b64 = (v: unknown) =>
    btoa(JSON.stringify(v))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  const TOKEN = `${b64({ alg: 'ES256' })}.${b64({ org: 'acme', project: 'shop', source: '1841503112918048768' })}.sig`;

  beforeEach(() => {
    EnvConfig.initFromValues({ VITE_CDN_LINK: CDN_LINK });
    document.querySelectorAll('script').forEach((s) => s.remove());
  });
  afterEach(() => {
    document.querySelectorAll('script').forEach((s) => s.remove());
  });

  it('matches cdn origin + token path', () => {
    const ours = document.createElement('script');
    ours.src = `https://cdn.example.com/${TOKEN}`;
    document.body.appendChild(ours);
    expect(findSdkScript()).toBe(ours);
  });

  it('ignores a token path on another origin', () => {
    const other = document.createElement('script');
    other.src = `https://evil.example.com/${TOKEN}`;
    document.body.appendChild(other);
    expect(findSdkScript()).toBeNull();
  });

  it('ignores a cdn path that is not a token', () => {
    const other = document.createElement('script');
    other.src = 'https://cdn.example.com/sdk.js';
    document.body.appendChild(other);
    expect(findSdkScript()).toBeNull();
  });

  it('readEmbedToken returns the token only for the path form', () => {
    expect(readEmbedToken(`https://cdn.example.com/${TOKEN}`)).toBe(TOKEN);
    expect(readEmbedToken(`${CDN_LINK}?organization=acme`)).toBeNull();
    expect(readEmbedToken('not a url')).toBeNull();
  });
});
