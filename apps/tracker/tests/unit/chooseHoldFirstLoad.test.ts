import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// jsdom's origin is localhost, which the tracker refuses (plan 111).
vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));
vi.mock('../../src/guard/crawlerCheck.ts', () => ({
  isCrawlerPage: () => false,
}));
vi.mock('../../src/modification/stream.ts', () => ({
  startSession: () => ({ stop() {} }),
}));

import { EnvConfig } from '../../src/shared/envConfig.ts';
import { init } from '../../src/entries/choose.ts';
import {
  ROLE_REGISTRY_KEY,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';

// This file is the only place the element is registered for the first time: the slot is mounted
// before init(), so the test shows what a page sees before the bundle defines the element.
const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const CDN_LINK = 'https://cdn.example.com/v1/intempt.min.js';

beforeEach(() => {
  EnvConfig.initFromValues({ VITE_CDN_LINK: CDN_LINK });
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  document.head.innerHTML = '';
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

it('<intempt-variant> mounted before the bundle is hidden while the config is still loading', () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {})),
  );
  const slot = document.createElement('intempt-variant');
  slot.setAttribute('experience-id', 'e1');
  slot.innerHTML = '<div variant="control">C</div><div variant="k1">V</div>';
  document.body.append(slot);
  void init({ token: TOKEN });
  expect(
    Array.from(slot.children).map((child) => (child as HTMLElement).hidden),
  ).toEqual([true, true]);
});
