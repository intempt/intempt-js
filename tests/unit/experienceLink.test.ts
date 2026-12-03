import { afterEach, describe, expect, it } from 'vitest';
import { findExperienceLink } from '../../src/modification/shared/experienceLink.ts';

function addLink(attrs: Record<string, string>): HTMLLinkElement {
  const l = document.createElement('link');
  for (const [k, v] of Object.entries(attrs)) l.setAttribute(k, v);
  document.head.appendChild(l);
  return l;
}

describe('findExperienceLink', () => {
  afterEach(() => {
    document.head.querySelectorAll('link').forEach((l) => l.remove());
  });

  it('finds the preload fetch link of an experiences json', () => {
    const l = addLink({
      rel: 'preload',
      as: 'fetch',
      href: 'https://cdn.intempt.com/experiences/abc.def.ghi.json',
    });
    expect(findExperienceLink()).toBe(l);
  });

  it('returns null when there is no link', () => {
    expect(findExperienceLink()).toBeNull();
  });

  it.each([
    [
      'wrong rel',
      { rel: 'prefetch', as: 'fetch', href: 'https://x.io/experiences/a.json' },
    ],
    [
      'wrong as',
      { rel: 'preload', as: 'script', href: 'https://x.io/experiences/a.json' },
    ],
    [
      'other json',
      { rel: 'preload', as: 'fetch', href: 'https://x.io/config/a.json' },
    ],
    [
      'not json',
      { rel: 'preload', as: 'fetch', href: 'https://x.io/experiences/a.txt' },
    ],
  ])('ignores %s', (_n, attrs) => {
    addLink(attrs);
    expect(findExperienceLink()).toBeNull();
  });
});
