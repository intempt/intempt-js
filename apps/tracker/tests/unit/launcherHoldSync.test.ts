import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLauncher, type LauncherDeps } from '../../src/entries/launcher.ts';
import { resetElementHold } from '../../src/modification/variantElement.ts';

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

const hidden = (kids: HTMLElement[]): boolean[] => kids.map((k) => k.hidden);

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
    runLauncher(CONFIG, deps({ fetchConfig: () => new Promise(() => {}) }));
    const kids = mountSlot();
    expect(hidden(kids)).toEqual([true, true]);
  });

  it('releases to control when the config fetch fails', async () => {
    runLauncher(
      CONFIG,
      deps({
        fetchConfig: async () => {
          throw new Error('offline');
        },
      }),
    );
    const kids = mountSlot();
    await vi.waitFor(() => expect(hidden(kids)).toEqual([false, true]));
  });

  it('releases to control when the config has no experiences or flags', async () => {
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
    await vi.waitFor(() => expect(hidden(kids)).toEqual([false, true]));
    expect(startChoose).not.toHaveBeenCalled();
  });

  it('releases to control when startChoose rejects', async () => {
    runLauncher(
      CONFIG,
      deps({
        startChoose: async () => {
          throw new Error('boom');
        },
      }),
    );
    const kids = mountSlot();
    await vi.waitFor(() => expect(hidden(kids)).toEqual([false, true]));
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
