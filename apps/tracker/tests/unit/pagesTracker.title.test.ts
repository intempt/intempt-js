import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageTrackerModule } from '../../src/intemptJs/modules/autoTracker/modules/pagesTracker/pagesTracker.module.ts';

/**
 * A single-page site sets the title of the next page after `pushState`. The View Page read it in the
 * same moment and carried the title of the page before.
 */

type PageEventDetail = {
  eventName: string;
  fullUrl: string;
  title: string;
  pageId: string;
  timestamp?: number;
};

const at = (path: string) => `http://localhost:3000${path}`;
const events: PageEventDetail[] = [];
const tracker = new PageTrackerModule();
const seen = () =>
  events.map((e) => [e.eventName, new URL(e.fullUrl).pathname, e.title]);

document.addEventListener('intempt:page', (e: Event) => {
  events.push((e as CustomEvent<PageEventDetail>).detail);
});
window.history.replaceState({}, '', at('/home'));
document.title = 'Home';
tracker.init();

describe('PageTrackerModule: the title of a page inside a site', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.history.pushState({}, '', at('/home'));
    document.title = 'Home';
    vi.runAllTimers();
    events.length = 0;
  });

  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
  });

  it('is the one the site sets after the click', async () => {
    window.history.pushState({}, '', at('/pricing'));
    expect(seen()).toEqual([['Leave Page', '/home', 'Home']]);

    document.title = 'Pricing';
    await Promise.resolve();

    expect(seen()).toEqual([
      ['Leave Page', '/home', 'Home'],
      ['View Page', '/pricing', 'Pricing'],
    ]);
    vi.runAllTimers();
    expect(events).toHaveLength(2);
  });

  it('is read when the site puts a new title element in', async () => {
    window.history.pushState({}, '', at('/docs'));
    const title = document.createElement('title');
    title.textContent = 'Docs';
    document.querySelector('title')?.replaceWith(title);
    await Promise.resolve();

    expect(seen()[1]).toEqual(['View Page', '/docs', 'Docs']);
  });

  it('does not hold the view for long when the title stays', () => {
    window.history.pushState({}, '', at('/same'));
    vi.advanceTimersByTime(499);
    expect(events).toHaveLength(1);
    vi.advanceTimersByTime(1);

    expect(seen()[1]).toEqual(['View Page', '/same', 'Home']);
  });

  it('waits on when the site empties the title first', async () => {
    window.history.pushState({}, '', at('/cleared'));
    document.title = '';
    await Promise.resolve();
    expect(events).toHaveLength(1);

    document.title = 'Cleared';
    await Promise.resolve();
    expect(seen()[1]).toEqual(['View Page', '/cleared', 'Cleared']);
  });

  it('carries the time of the click, not of the sending', () => {
    const clicked = Date.now();
    window.history.pushState({}, '', at('/timed'));
    vi.advanceTimersByTime(500);

    expect(Date.now()).toBe(clicked + 500);
    expect(events[1].timestamp).toBe(clicked);
  });

  it('sends the view at once, before its Leave Page, when the visitor goes on', () => {
    window.history.pushState({}, '', at('/one'));
    window.history.pushState({}, '', at('/two'));

    expect(seen().map(([name, path]) => [name, path])).toEqual([
      ['Leave Page', '/home'],
      ['View Page', '/one'],
      ['Leave Page', '/one'],
    ]);
    expect(events[1].pageId).toBe(events[2].pageId);
  });

  it('sends the view at once when the page is closed', () => {
    window.history.pushState({}, '', at('/last'));
    window.dispatchEvent(new Event('pagehide'));

    expect(
      seen()
        .slice(1)
        .map(([name]) => name),
    ).toEqual(['View Page', 'Leave Page']);
    window.dispatchEvent(new Event('pagehide'));
    vi.runAllTimers();
    expect(events).toHaveLength(3);
  });

  it('is the title of the page that is left, also when the next one is set already', async () => {
    window.history.pushState({}, '', at('/a'));
    document.title = 'A';
    await Promise.resolve();
    document.title = 'B';
    window.history.pushState({}, '', at('/b'));

    expect(seen().at(-1)).toEqual(['Leave Page', '/a', 'A']);
  });

  it('keeps the page id and the address of the click', async () => {
    window.history.pushState({}, '', at('/x'));
    const id = tracker.getId();
    document.title = 'X';
    await Promise.resolve();

    expect(events[1]).toMatchObject({
      pageId: id,
      fullUrl: at('/x'),
      previousPage: at('/home'),
    });
  });
});
