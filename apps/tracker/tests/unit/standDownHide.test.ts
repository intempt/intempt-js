import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom's origin is localhost, which the npm entry refuses; the launcher case stubs startTracker instead.
vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));

import {
  runLauncher,
  type ChooseEntry,
  type LauncherDeps,
} from '../../src/entries/launcher.ts';
import { init as initChoose } from '../../src/entries/choose.ts';
import { RELEASED_ATTR } from '../../src/modification/hideContract.ts';
import { clearHide } from '../../src/modification/hideStub.ts';

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const CDN_HOST = 'https://cdn.example.com/';
const CRAWLER =
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

function mountSlot(): HTMLElement {
  const slot = document.createElement('intempt-variant');
  slot.setAttribute('experience-id', 'e1');
  slot.innerHTML =
    '<span variant="control">control</span><span variant="v1">v1</span>';
  document.body.appendChild(slot);
  return slot;
}

// Computed display: the hide is a stylesheet rule, not an attribute on the children.
const shownKids = (slot: Element): boolean[] =>
  Array.from(slot.children).map(
    (el) => getComputedStyle(el).display !== 'none',
  );

beforeEach(() => {
  // The hide rule lives in a stylesheet that survives body and storage cleanup: without this the
  // npm test passes on the rule the launcher test left behind.
  clearHide();
  document.body.innerHTML = '';
  document.documentElement.removeAttribute(RELEASED_ATTR);
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('a launcher that stands down shows control only', () => {
  it('hides the variant children and loads neither the config nor choose', async () => {
    const fetchConfig = vi.fn(async (): Promise<unknown> => ({}));
    const loadChoose = vi.fn(async (): Promise<ChooseEntry> => ({
      version: 1,
      init: async () => {},
      release: () => {},
    }));
    const deps: LauncherDeps = {
      cdnHost: CDN_HOST,
      fetchConfig,
      startTracker: () => false,
      loadChoose,
    };
    const slot = mountSlot();
    runLauncher({ token: TOKEN }, deps);
    expect(shownKids(slot)).toEqual([true, false]);
    expect(document.documentElement.hasAttribute(RELEASED_ATTR)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchConfig).not.toHaveBeenCalled();
    expect(loadChoose).not.toHaveBeenCalled();
  });
});

describe('the npm modification entry on a crawler shows control only', () => {
  it('hides the variant children and makes no network call', async () => {
    vi.stubGlobal('navigator', { userAgent: CRAWLER });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const slot = mountSlot();
    await initChoose({ token: TOKEN });
    expect(shownKids(slot)).toEqual([true, false]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
