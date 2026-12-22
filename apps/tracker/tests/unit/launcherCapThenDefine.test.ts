import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  runLauncher,
  type ChooseEntry,
  type LauncherDeps,
} from '../../src/entries/launcher.ts';
import {
  HIDE_CAP_MS,
  RELEASED_ATTR,
} from '../../src/modification/hideContract.ts';
import {
  getSharedStore,
  resetSharedStore,
  ROLE_REGISTRY_KEY,
} from '../../src/modification/shared/store.ts';
import {
  defineVariantElement,
  resetElementHold,
} from '../../src/modification/variantElement.ts';

// One define per file: the cap fires before the element exists, then choose defines it late.
const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const CDN_HOST = 'https://cdn.example.com/';
const CONFIG = { token: TOKEN };
const INDEX = {
  v: 1,
  sourceId: 'src-1',
  orgTimezone: 'UTC',
  generatedAt: '2026-12-15T00:00:00Z',
  experiences: [{ id: 'e1', version: 'v1abc' }],
};
const EXPERIENCE = { id: 'e1', type: 'web', variants: [] };
const EXIT_WINDOW_MS = 100;

function routedFetch(index: unknown): LauncherDeps['fetchConfig'] {
  return async (url: string): Promise<unknown> => {
    if (url === `${CDN_HOST}${TOKEN}/experiences/index.json`) return index;
    if (url === `${CDN_HOST}${TOKEN}/experiences/e1.json?v=v1abc`) {
      return EXPERIENCE;
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

function entry(over: Partial<ChooseEntry> = {}): ChooseEntry {
  return { version: 1, init: async () => {}, release: () => {}, ...over };
}

function mountSlot(): HTMLElement {
  const slot = document.createElement('intempt-variant');
  slot.setAttribute('experience-id', 'e1');
  slot.innerHTML =
    '<span variant="control">control</span><span variant="v1">v1</span>';
  document.body.appendChild(slot);
  return slot;
}

const shownKids = (slot: Element): boolean[] =>
  Array.from(slot.children).map(
    (el) => getComputedStyle(el).display !== 'none',
  );

beforeEach(() => {
  document.body.innerHTML = '';
  document.documentElement.removeAttribute(RELEASED_ATTR);
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  getSharedStore().claimRole('tracker', '1.0.0');
  resetElementHold();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
  resetElementHold();
});

it('8. the cap, then a late define and settle: a navigation with an answer shows the variant', async () => {
  let loadLate: (loaded: ChooseEntry) => void = () => {};
  runLauncher(CONFIG, {
    cdnHost: CDN_HOST,
    fetchConfig: routedFetch(INDEX),
    startTracker: () => true,
    loadChoose: () =>
      new Promise<ChooseEntry>((resolve) => {
        loadLate = resolve;
      }),
  });
  const slot = mountSlot();
  await vi.advanceTimersByTimeAsync(HIDE_CAP_MS);
  expect(document.documentElement.hasAttribute(RELEASED_ATTR)).toBe(true);
  expect(shownKids(slot)).toEqual([true, false]);

  loadLate(entry({ init: async () => defineVariantElement() }));
  await vi.advanceTimersByTimeAsync(EXIT_WINDOW_MS);
  expect(document.documentElement.hasAttribute(RELEASED_ATTR)).toBe(false);
  expect(shownKids(slot)).toEqual([true, false]);

  // The answer lands after the navigation: the element's reopen path renders it.
  window.dispatchEvent(new Event('locationchange'));
  getSharedStore().set('answers', { e1: { variantKey: 'v1', at: 10 } });
  await vi.advanceTimersByTimeAsync(0);
  expect(shownKids(slot)).toEqual([false, true]);
});
