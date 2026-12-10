import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoTrackerModule } from '../../src/intemptJs/modules/autoTracker/autoTracker.module.ts';
import {
  IntemptEventListenerName,
  IntemptEventName,
} from '../../src/intemptJs/types/constants.types.ts';
import { readStudioCapture } from '../../src/loaders/sdkLoader.ts';

type Entry = {
  target: Element;
  isIntersecting: boolean;
  intersectionRatio: number;
};

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  observed = new Set<Element>();
  constructor(
    public callback: (entries: Entry[]) => void,
    public options: IntersectionObserverInit,
  ) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(el: Element) {
    this.observed.add(el);
  }
  unobserve(el: Element) {
    this.observed.delete(el);
  }
  disconnect() {
    this.observed.clear();
  }
}

const io = () => FakeIntersectionObserver.instances.at(-1)!;

function see(id: string, ratio: number) {
  const target = document.querySelector(`[data-section-id="${id}"]`)!;
  io().callback([
    { target, isIntersecting: ratio > 0, intersectionRatio: ratio },
  ]);
}

let tracker: AutoTrackerModule | undefined;
let optedIn = true;
let pageId = 'page-1';
let seen: Array<{ name: string; data: any; type: string }>;
const listener = (e: Event) => {
  const event = (e as CustomEvent).detail.event;
  seen.push({
    name: event.name,
    data: event.payload[0].data,
    type: event.type,
  });
};

function build(config: Record<string, unknown>) {
  tracker = new AutoTrackerModule(
    { shopify: false, magento: false, ...config } as any,
    'https://api.example.com',
  );
  vi.spyOn(tracker, 'isUserOptIn').mockImplementation(() => optedIn);
  vi.spyOn(tracker, 'getProfileId').mockReturnValue('prof-1');
  vi.spyOn(tracker, 'getSessionId').mockReturnValue('ses-1');
  vi.spyOn(tracker, 'getPageId').mockImplementation(() => pageId);
  tracker.init();
  return tracker;
}

function studio() {
  return seen.filter(
    (e) => e.name === 'section_viewed' || e.name === 'scroll_depth',
  );
}

function views() {
  return seen.filter((e) => e.name === 'section_viewed');
}

function setScroll(scrollY: number, innerHeight: number, scrollHeight: number) {
  Object.defineProperty(window, 'scrollY', {
    value: scrollY,
    configurable: true,
  });
  Object.defineProperty(window, 'innerHeight', {
    value: innerHeight,
    configurable: true,
  });
  Object.defineProperty(document.documentElement, 'scrollHeight', {
    value: scrollHeight,
    configurable: true,
  });
}

function scrollTo(scrollY: number) {
  setScroll(scrollY, 1000, 4000);
  window.dispatchEvent(new Event('scroll'));
  vi.advanceTimersByTime(50);
}

function newPageView() {
  pageId = `page-${Math.random()}`;
  document.dispatchEvent(
    new CustomEvent(IntemptEventListenerName.PAGE, {
      detail: {
        eventName: IntemptEventName.PAGE_VIEW,
        fullUrl: 'https://example.com/next',
        title: 'Next',
        windowWidth: 1024,
        pageId,
        duration: 0,
        previousPage: '',
      },
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  vi.stubGlobal('requestAnimationFrame', undefined);
  FakeIntersectionObserver.instances = [];
  optedIn = true;
  pageId = 'page-1';
  seen = [];
  setScroll(0, 1000, 4000);
  document.body.innerHTML =
    '<section data-section-id="sec-a"></section><section data-section-id="sec-b"></section>';
  document.addEventListener(IntemptEventListenerName.EVENT, listener);
});

afterEach(() => {
  tracker?.dispose();
  tracker = undefined;
  document.removeEventListener(IntemptEventListenerName.EVENT, listener);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('studio capture is opt-in', () => {
  it('captures nothing and observes nothing without the flag', () => {
    build({});
    expect(FakeIntersectionObserver.instances).toHaveLength(0);
    scrollTo(3000);
    expect(studio()).toHaveLength(0);
  });

  it('reads studio_capture from the script URL', () => {
    expect(readStudioCapture(new URLSearchParams('studio_capture=1'))).toBe(
      true,
    );
    expect(readStudioCapture(new URLSearchParams('studio_capture=false'))).toBe(
      false,
    );
    expect(readStudioCapture(new URLSearchParams(''))).toBe(false);
  });
});

describe('section_viewed', () => {
  it('observes every section at the 50% threshold', () => {
    build({ studioCapture: true });
    expect(io().options.threshold).toContain(0.5);
    expect(
      [...io().observed].map((el) => el.getAttribute('data-section-id')),
    ).toEqual(['sec-a', 'sec-b']);
  });

  it('fires once a section has been at least half visible for one second', () => {
    build({ studioCapture: true });
    see('sec-a', 0.6);
    vi.advanceTimersByTime(999);
    expect(views()).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(views()).toEqual([
      { name: 'section_viewed', type: 'track', data: { section_id: 'sec-a' } },
    ]);
  });

  it('does not fire when the section leaves or drops below half before one second', () => {
    build({ studioCapture: true });
    see('sec-a', 0.6);
    vi.advanceTimersByTime(500);
    see('sec-a', 0.3);
    vi.advanceTimersByTime(2000);
    see('sec-b', 0.2);
    vi.advanceTimersByTime(2000);
    expect(views()).toHaveLength(0);
  });

  it('fires once per section per page view', () => {
    build({ studioCapture: true });
    see('sec-a', 1);
    vi.advanceTimersByTime(1000);
    see('sec-a', 0);
    see('sec-a', 1);
    vi.advanceTimersByTime(1000);
    expect(views()).toHaveLength(1);
    newPageView();
    see('sec-a', 1);
    vi.advanceTimersByTime(1000);
    expect(views()).toHaveLength(2);
  });

  it('observes sections added after init', async () => {
    build({ studioCapture: true });
    const late = document.createElement('div');
    late.innerHTML = '<section data-section-id="sec-late"></section>';
    document.body.appendChild(late);
    await vi.waitFor(() =>
      expect(
        [...io().observed].some(
          (el) => el.getAttribute('data-section-id') === 'sec-late',
        ),
      ).toBe(true),
    );
  });

  it('sends nothing while opted out', () => {
    build({ studioCapture: true });
    optedIn = false;
    see('sec-a', 1);
    vi.advanceTimersByTime(1000);
    expect(views()).toHaveLength(0);
  });

  it('stops observing on dispose', () => {
    build({ studioCapture: true });
    see('sec-a', 1);
    tracker!.dispose();
    tracker = undefined;
    vi.advanceTimersByTime(1000);
    expect(io().observed.size).toBe(0);
    expect(views()).toHaveLength(0);
  });
});

describe('scroll_depth', () => {
  it('registers a passive scroll listener', () => {
    const add = vi.spyOn(window, 'addEventListener');
    build({ studioCapture: true });
    const call = add.mock.calls.find(([type]) => type === 'scroll');
    expect(call?.[2]).toMatchObject({ passive: true });
  });

  it('fires each mark once as the visitor scrolls down', () => {
    build({ studioCapture: true });
    expect(studio()).toEqual([
      { name: 'scroll_depth', type: 'track', data: { depth: 25 } },
    ]);
    scrollTo(1000);
    scrollTo(500);
    scrollTo(1000);
    expect(studio().map((e) => e.data.depth)).toEqual([25, 50]);
    scrollTo(3000);
    expect(studio().map((e) => e.data.depth)).toEqual([25, 50, 75, 100]);
  });

  it('starts again on the next page view', () => {
    build({ studioCapture: true });
    scrollTo(3000);
    setScroll(0, 1000, 4000);
    newPageView();
    scrollTo(1000);
    expect(studio().map((e) => e.data.depth)).toEqual([
      25, 50, 75, 100, 25, 50,
    ]);
  });

  it('sends nothing while opted out and nothing after dispose', () => {
    optedIn = false;
    build({ studioCapture: true });
    scrollTo(3000);
    expect(studio()).toHaveLength(0);
    optedIn = true;
    tracker!.dispose();
    tracker = undefined;
    setScroll(0, 1000, 8000);
    scrollTo(3000);
    expect(studio()).toHaveLength(0);
  });
});
