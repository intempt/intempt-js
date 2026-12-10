import {
  SECTION_ID_ATTR,
  SECTION_SELECTOR,
} from '../../../../../shared/sectionId.ts';

export const SECTION_VIEWED_EVENT = 'section_viewed';
export const SCROLL_DEPTH_EVENT = 'scroll_depth';

const VIEW_RATIO = 0.5;
const VIEW_DWELL_MS = 1000;
const DEPTH_MARKS = [25, 50, 75, 100] as const;

type Emit = (eventTitle: string, data: Record<string, unknown>) => void;

export class StudioTrackerModule {
  private _observer: IntersectionObserver | null = null;
  private _mutations: MutationObserver | null = null;
  private readonly _timers = new Map<Element, ReturnType<typeof setTimeout>>();
  private readonly _viewed = new Set<string>();
  private readonly _depths = new Set<number>();
  private _started = false;
  private _depthPending = false;

  constructor(private readonly _emit: Emit) {}

  start(): void {
    if (this._started) return;
    this._started = true;
    if (typeof IntersectionObserver === 'function') {
      this._observer = new IntersectionObserver(this._onIntersect, {
        threshold: [0, VIEW_RATIO],
      });
      this._observeWithin(document);
      if (typeof MutationObserver === 'function' && document.body) {
        this._mutations = new MutationObserver(this._onMutations);
        this._mutations.observe(document.body, {
          childList: true,
          subtree: true,
        });
      }
    }
    window.addEventListener('scroll', this._onScroll, { passive: true });
    this._checkDepth();
  }

  newPageView(): void {
    if (!this._started) return;
    this._clearTimers();
    this._viewed.clear();
    this._depths.clear();
    if (this._observer) {
      this._observer.disconnect();
      this._observeWithin(document);
    }
    this._checkDepth();
  }

  stop(): void {
    if (!this._started) return;
    this._started = false;
    this._clearTimers();
    this._observer?.disconnect();
    this._observer = null;
    this._mutations?.disconnect();
    this._mutations = null;
    window.removeEventListener('scroll', this._onScroll);
  }

  private _observeWithin(root: ParentNode): void {
    const observer = this._observer;
    if (!observer) return;
    if (root instanceof Element && root.matches(SECTION_SELECTOR)) {
      observer.observe(root);
    }
    root
      .querySelectorAll(SECTION_SELECTOR)
      .forEach((el) => observer.observe(el));
  }

  private readonly _onMutations = (records: MutationRecord[]): void => {
    for (const record of records) {
      record.addedNodes.forEach((node) => {
        if (node instanceof Element) this._observeWithin(node);
      });
    }
  };

  private readonly _onIntersect = (
    entries: Pick<
      IntersectionObserverEntry,
      'target' | 'isIntersecting' | 'intersectionRatio'
    >[],
  ): void => {
    for (const { target, isIntersecting, intersectionRatio } of entries) {
      const id = target.getAttribute(SECTION_ID_ATTR);
      if (!id || this._viewed.has(id)) continue;
      if (isIntersecting && intersectionRatio >= VIEW_RATIO) {
        if (this._timers.has(target)) continue;
        this._timers.set(
          target,
          setTimeout(() => {
            this._timers.delete(target);
            if (!this._started || this._viewed.has(id)) return;
            this._viewed.add(id);
            this._emit(SECTION_VIEWED_EVENT, { section_id: id });
          }, VIEW_DWELL_MS),
        );
      } else {
        this._clearTimer(target);
      }
    }
  };

  private readonly _onScroll = (): void => {
    if (this._depthPending) return;
    this._depthPending = true;
    const run = () => {
      this._depthPending = false;
      if (this._started) this._checkDepth();
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(run);
    } else {
      setTimeout(run, 16);
    }
  };

  private _checkDepth(): void {
    const height = Math.max(
      document.documentElement?.scrollHeight ?? 0,
      document.body?.scrollHeight ?? 0,
    );
    if (height <= 0) return;
    const seen = ((window.scrollY + window.innerHeight + 1) / height) * 100;
    for (const mark of DEPTH_MARKS) {
      if (seen >= mark && !this._depths.has(mark)) {
        this._depths.add(mark);
        this._emit(SCROLL_DEPTH_EVENT, { depth: mark });
      }
    }
  }

  private _clearTimer(target: Element): void {
    const timer = this._timers.get(target);
    if (timer !== undefined) {
      clearTimeout(timer);
      this._timers.delete(target);
    }
  }

  private _clearTimers(): void {
    this._timers.forEach((timer) => clearTimeout(timer));
    this._timers.clear();
  }
}
