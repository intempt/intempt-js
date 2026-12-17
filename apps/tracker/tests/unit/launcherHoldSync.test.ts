import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLauncher, type LauncherDeps } from '../../src/entries/launcher.ts';
import {
  releaseHeldElements,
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

function routedFetch(index: unknown): LauncherDeps['fetchConfig'] {
  return async (url: string): Promise<unknown> => {
    if (url === `${CDN_HOST}${TOKEN}/experiences/index.json`) return index;
    if (url === `${CDN_HOST}${TOKEN}/experiences/e1.json?v=v1abc`) {
      return EXPERIENCE;
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

function deps(over: Partial<LauncherDeps> = {}): LauncherDeps {
  return {
    cdnHost: CDN_HOST,
    fetchConfig: routedFetch(INDEX),
    startTracker: () => true,
    startChoose: async () => {},
    ...over,
  };
}

function mountSlot(): HTMLElement[] {
  const slot = document.createElement('intempt-variant');
  slot.setAttribute('experience-id', 'e1');
  slot.innerHTML =
    '<span variant="control">control</span><span variant="v1">v1</span>';
  document.body.appendChild(slot);
  return Array.from(slot.children) as HTMLElement[];
}

function mountEmptySlot(): HTMLElement {
  const slot = document.createElement('intempt-variant');
  slot.setAttribute('experience-id', 'e1');
  document.body.appendChild(slot);
  return slot;
}

function variantChildren(): HTMLElement[] {
  const control = document.createElement('span');
  control.setAttribute('variant', 'control');
  const v1 = document.createElement('span');
  v1.setAttribute('variant', 'v1');
  return [control, v1];
}

const hidden = (kids: HTMLElement[]): boolean[] => kids.map((k) => k.hidden);

const EXIT_WINDOW_MS = 100;

const nextTask = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  document.body.innerHTML = '';
  resetElementHold();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
  resetElementHold();
});

describe('launcher holds slots from its own start', () => {
  // Must run before the first define in this file: the element is registered by the next test.
  it('a stand-down launcher neither defines the element nor holds slots', () => {
    const kids = mountSlot();
    runLauncher(CONFIG, deps({ startTracker: () => false }));
    expect(customElements.get('intempt-variant')).toBeUndefined();
    expect(hidden(kids)).toEqual([false, false]);
  });

  it('holds every slot synchronously at launcher start, before the config fetch', () => {
    const inPage = mountSlot();
    runLauncher(CONFIG, deps({ fetchConfig: () => new Promise(() => {}) }));
    const later = mountSlot();
    expect(hidden(inPage)).toEqual([true, true]);
    expect(hidden(later)).toEqual([true, true]);
  });

  // The parser connects a slot before it parses its children: the children arrive after the hold.
  it('holds children that are parsed into a slot after the launcher runs', async () => {
    runLauncher(CONFIG, deps({ fetchConfig: () => new Promise(() => {}) }));
    const slot = mountEmptySlot();
    slot.append(...variantChildren());
    await Promise.resolve();
    expect(hidden(Array.from(slot.children) as HTMLElement[])).toEqual([
      true,
      true,
    ]);
  });

  it('holds children that arrive in a later task too', async () => {
    runLauncher(CONFIG, deps({ fetchConfig: () => new Promise(() => {}) }));
    const slot = mountEmptySlot();
    const [control, v1] = variantChildren();
    slot.append(control);
    await nextTask();
    expect(control.hidden).toBe(true);
    slot.append(v1);
    await nextTask();
    expect(hidden(Array.from(slot.children) as HTMLElement[])).toEqual([
      true,
      true,
    ]);
  });

  it('shows control for a child parsed after the release, and hides the variants', async () => {
    runLauncher(CONFIG, deps({ fetchConfig: () => new Promise(() => {}) }));
    const slot = mountEmptySlot();
    releaseHeldElements();
    slot.append(...variantChildren());
    await Promise.resolve();
    expect(hidden(Array.from(slot.children) as HTMLElement[])).toEqual([
      false,
      true,
    ]);
  });

  // Well under the 1 s cap: only an exit-path release can turn the slot to control in this window.
  it('releases to control when the config fetch fails, well before the 1 s cap', async () => {
    vi.useFakeTimers();
    runLauncher(
      CONFIG,
      deps({
        fetchConfig: async () => {
          throw new Error('offline');
        },
      }),
    );
    const kids = mountSlot();
    await vi.advanceTimersByTimeAsync(EXIT_WINDOW_MS);
    expect(hidden(kids)).toEqual([false, true]);
  });

  it('releases to control when the config has no experiences or flags, well before the 1 s cap', async () => {
    vi.useFakeTimers();
    const startChoose = vi.fn(async () => {});
    runLauncher(
      CONFIG,
      deps({
        fetchConfig: routedFetch({
          v: 1,
          orgTimezone: 'UTC',
          generatedAt: '',
          experiences: [],
        }),
        startChoose,
      }),
    );
    const kids = mountSlot();
    await vi.advanceTimersByTimeAsync(EXIT_WINDOW_MS);
    expect(hidden(kids)).toEqual([false, true]);
    expect(startChoose).not.toHaveBeenCalled();
  });

  it('releases to control when startChoose rejects, well before the 1 s cap', async () => {
    vi.useFakeTimers();
    const startChoose = vi.fn(async () => {
      throw new Error('boom');
    });
    runLauncher(CONFIG, deps({ startChoose }));
    const kids = mountSlot();
    await vi.advanceTimersByTimeAsync(EXIT_WINDOW_MS);
    expect(startChoose).toHaveBeenCalledTimes(1);
    expect(hidden(kids)).toEqual([false, true]);
  });

  it('releases to control at the 1 s cap when the config never arrives', () => {
    vi.useFakeTimers();
    runLauncher(CONFIG, deps({ fetchConfig: () => new Promise(() => {}) }));
    const kids = mountSlot();
    vi.advanceTimersByTime(999);
    expect(hidden(kids)).toEqual([true, true]);
    vi.advanceTimersByTime(1);
    expect(hidden(kids)).toEqual([false, true]);
  });
});
