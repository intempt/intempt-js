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
  releaseHeldElements,
  resetElementHold,
} from '../../src/modification/variantElement.ts';

// One define per file: init defines the element and never settles, so only the cap can release it.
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

it('8b. a define whose init never settles: the cap releases through the element, and a later slot shows its answer', async () => {
  const release = vi.fn(releaseHeldElements);
  runLauncher(CONFIG, {
    cdnHost: CDN_HOST,
    fetchConfig: routedFetch(INDEX),
    startTracker: () => true,
    loadChoose: async () =>
      entry({
        init: () => {
          defineVariantElement();
          return new Promise<void>(() => {});
        },
        release,
      }),
  });
  const slot = mountSlot();
  await vi.advanceTimersByTimeAsync(EXIT_WINDOW_MS);
  expect(customElements.get('intempt-variant')).toBeDefined();
  expect(release).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(HIDE_CAP_MS - EXIT_WINDOW_MS);
  expect(release).toHaveBeenCalledTimes(1);
  expect(document.documentElement.hasAttribute(RELEASED_ATTR)).toBe(false);
  expect(shownKids(slot)).toEqual([true, false]);

  getSharedStore().set('answers', { e1: { variantKey: 'v1', at: 10 } });
  const later = mountSlot();
  await vi.advanceTimersByTimeAsync(0);
  expect(shownKids(later)).toEqual([false, true]);
});
