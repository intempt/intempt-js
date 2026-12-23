import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  runLauncher,
  type ChooseEntry,
  type LauncherDeps,
} from '../../src/entries/launcher.ts';
import {
  defineVariantElement,
  resetElementHold,
} from '../../src/modification/variantElement.ts';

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

function deps(over: Partial<LauncherDeps> = {}): LauncherDeps {
  return {
    cdnHost: CDN_HOST,
    fetchConfig: routedFetch(INDEX),
    startTracker: () => true,
    loadChoose: async () => entry(),
    ...over,
  };
}

function mountSlot(): HTMLElement {
  const slot = document.createElement('intempt-variant');
  slot.setAttribute('experience-id', 'e1');
  slot.innerHTML =
    '<span variant="control">control</span><span variant="v1">v1</span>';
  document.body.appendChild(slot);
  return slot;
}

// Computed display, not the hidden attribute: the pending hide is a stylesheet rule.
const shownKids = (slot: Element): boolean[] =>
  Array.from(slot.children).map(
    (el) => getComputedStyle(el).display !== 'none',
  );

beforeEach(() => {
  document.body.innerHTML = '';
  resetElementHold();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
  resetElementHold();
});

describe('launcher exits and the 1 s cap release slots to control', () => {
  // Must run before the first define in this file: test 6 registers the element and must stay last.
  it('1. a stand-down launcher neither defines the element nor loads choose', () => {
    const loadChoose = vi.fn(async () => entry());
    const slot = mountSlot();
    runLauncher(CONFIG, deps({ startTracker: () => false, loadChoose }));
    expect(customElements.get('intempt-variant')).toBeUndefined();
    expect(loadChoose).not.toHaveBeenCalled();
    expect(shownKids(slot)).toEqual([true, false]);
  });

  it('2. a missing config shows control, and choose never initialises', async () => {
    vi.useFakeTimers();
    const init = vi.fn(async () => {});
    runLauncher(
      CONFIG,
      deps({
        fetchConfig: async () => {
          throw new Error('offline');
        },
        loadChoose: async () => entry({ init }),
      }),
    );
    const slot = mountSlot();
    await vi.advanceTimersByTimeAsync(EXIT_WINDOW_MS);
    expect(shownKids(slot)).toEqual([true, false]);
    expect(init).not.toHaveBeenCalled();
  });

  it('3. a config with no experiences or flags shows control, no handshake', async () => {
    vi.useFakeTimers();
    const init = vi.fn(async () => {});
    runLauncher(
      CONFIG,
      deps({
        fetchConfig: routedFetch({
          v: 1,
          orgTimezone: 'UTC',
          generatedAt: '',
          experiences: [],
        }),
        loadChoose: async () => entry({ init }),
      }),
    );
    const slot = mountSlot();
    await vi.advanceTimersByTimeAsync(EXIT_WINDOW_MS);
    expect(shownKids(slot)).toEqual([true, false]);
    expect(init).not.toHaveBeenCalled();
  });

  it('4. a lazy file that fails to load or has the wrong version shows control, no throw', async () => {
    vi.useFakeTimers();
    runLauncher(
      CONFIG,
      deps({
        loadChoose: async () => {
          throw new Error('onerror');
        },
      }),
    );
    const slot = mountSlot();
    await vi.advanceTimersByTimeAsync(EXIT_WINDOW_MS);
    expect(shownKids(slot)).toEqual([true, false]);
  });

  it('4b. a choose file with another contract version shows control, init never runs', async () => {
    vi.useFakeTimers();
    const init = vi.fn(async () => {});
    runLauncher(
      CONFIG,
      deps({ loadChoose: async () => entry({ version: 2, init }) }),
    );
    const slot = mountSlot();
    await vi.advanceTimersByTimeAsync(EXIT_WINDOW_MS);
    expect(shownKids(slot)).toEqual([true, false]);
    expect(init).not.toHaveBeenCalled();
  });

  it('5. the 1 s cap: hidden at 999 ms, control at 1000 ms, with no entry and no config', async () => {
    vi.useFakeTimers();
    runLauncher(
      CONFIG,
      deps({
        fetchConfig: () => new Promise(() => {}),
        loadChoose: () => new Promise(() => {}),
      }),
    );
    const slot = mountSlot();
    await vi.advanceTimersByTimeAsync(999);
    expect(shownKids(slot)).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(shownKids(slot)).toEqual([true, false]);
  });

  // A slot already in the page is held by the stub before any fetch: computed display, not the attribute.
  it('5b. a slot in the page before the launcher runs is hidden synchronously', () => {
    const slot = mountSlot();
    runLauncher(CONFIG, deps({ fetchConfig: () => new Promise(() => {}) }));
    expect(shownKids(slot)).toEqual([false, false]);
  });

  // Claim refused, bad token, crawler or localhost: init resolves and the element is never defined.
  it('7. init that resolves without defining the element still shows control', async () => {
    vi.useFakeTimers();
    runLauncher(CONFIG, deps({ loadChoose: async () => entry() }));
    const slot = mountSlot();
    await vi.advanceTimersByTimeAsync(EXIT_WINDOW_MS);
    expect(customElements.get('intempt-variant')).toBeUndefined();
    expect(shownKids(slot)).toEqual([true, false]);
  });

  it('6. init that rejects after the element is defined releases through the element', async () => {
    vi.useFakeTimers();
    runLauncher(
      CONFIG,
      deps({
        loadChoose: async () =>
          entry({
            init: async () => {
              defineVariantElement();
              throw new Error('init failed');
            },
          }),
      }),
    );
    const slot = mountSlot();
    await vi.advanceTimersByTimeAsync(EXIT_WINDOW_MS);
    expect(shownKids(slot)).toEqual([true, false]);
  });
});
