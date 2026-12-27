import {
  dispatchIntemptEvent,
  eventTimestamp,
  generateId,
} from '../../../../../shared/shared.utils.ts';
import {
  getCookie,
  localIntemptPageSessionCookie,
  setCookie,
  removeCookie,
} from '../../../../../shared/storageHandler.ts';

import { createLogger } from '../../../../../shared/logger/logger.ts';

const log = createLogger('PagesTracker');

/** How long a View Page inside a site waits for the site to set the title of its new page. */
const TITLE_WAIT_MS = 500;

type PageSessionCookie = { page_session: string } | null;
type ParsedPageSessionCookie = {
  id: string;
  current_page: string;
  previous_page: string;
};

export class PageTrackerModule {
  private readonly idType = 'pag';
  private readonly keys = ['page_session'];
  private _lastStartUrl = '';
  // True between a View Page and the Leave Page that ends it. An unload fires
  // both `beforeunload` and `pagehide`, and each ends the page, so without this
  // one page view would get two Leave Pages (INT-5942). It also lets a bfcache
  // restore of the same URL open a new view after the page was left.
  private _viewOpen = false;
  /** Sends the View Page that still waits for its title; null when none waits. */
  private _sendWaitingView: (() => void) | null = null;
  private _viewTitle = '';

  private readonly pageSession = 'page_session';

  constructor() {}

  private _safeParse<T>(s: string): T | null {
    try {
      return JSON.parse(s) as T;
    } catch {
      return null;
    }
  }

  refresh() {
    this.setPageSession();
  }

  forget(): void {
    removeCookie(this.pageSession);
  }

  private readonly safeStart = (inSite = false) => {
    try {
      this.start(inSite);
    } catch (e) {
      log.error('failed to start page tracking', e);
    }
  };

  // 'locationchange' is the single funnel every navigation source (popstate,
  // pushState, replaceState — see _patchHistoryForSpa) routes through. `end()`
  // used to fire unconditionally here, unlike start()'s existing dedupe on
  // `_lastStartUrl` — so a `replaceState` call to the *same* URL (Next.js /
  // `router.replace`-style query-param syncs) emitted an orphan `Leave Page`
  // with no matching `View Page` (D-10). Comparing against `_lastStartUrl`
  // before firing end()/safeStart() makes "no URL change" a no-op here too.
  private readonly _handleNavigation = () => {
    if (window.location.href === this._lastStartUrl) return;
    this.end();
    this.safeStart(true);
  };

  init() {
    if (document.readyState === 'complete') {
      // loaded late -> fire now
      this.safeStart();
    } else {
      window.addEventListener('load', () => this.safeStart(), { once: true });
    }

    // bfcache restores
    window.addEventListener('pageshow', (e: PageTransitionEvent) => {
      if (e.persisted) this.safeStart();
    });

    // A hard navigation or tab close ends the page view (INT-5942).
    // `beforeunload` alone missed it: mobile browsers skip it for most unloads
    // and it never fires when the page goes into the bfcache. `pagehide` fires
    // on every unload, persisted or not; `end()` sends once per view, so a page
    // that fires both still gets a single Leave Page. With the batcher up, the
    // transport's own unload handler calls `end()` before it flushes (see
    // `AutoTrackerTransport.setUnloadHook`), so these two only matter when
    // they happen to run first, or on the no-batcher path.
    window.addEventListener('beforeunload', () => this.end());
    window.addEventListener('pagehide', () => this.end());

    // SPA navigations. `_patchHistoryForSpa()` already registers its own
    // `popstate` listener that fires 'locationchange' (handled below), so a
    // direct `popstate` listener here that also called end()/safeStart()
    // would double-fire on every back/forward navigation (D-9): every
    // popstate would run both handlers, emitting two `Leave Page` events and
    // one `View Page`. `locationchange` is now the single funnel for all
    // navigation sources.
    this._patchHistoryForSpa();
    window.addEventListener('locationchange', this._handleNavigation);
  }

  private _patchHistoryForSpa() {
    // A second SDK init (or two SDK copies on one page) must not wrap the
    // already-wrapped History methods, or every navigation fires twice
    // (INT-3783). The sentinel lives on `history` because that is the object
    // being patched, not on this instance.
    const fire = () => window.dispatchEvent(new Event('locationchange'));

    // The listeners below are per-instance and cheap; only the History
    // wrapping is guarded, because wrapping twice is what double-fires. The
    // mark sits on the wrapper FUNCTION, not on `history`: if something swaps
    // the method back (a test harness restoring a stub, a host page
    // re-installing its own router shim) the mark goes with it and we wrap again.
    const current = history.pushState as History['pushState'] & {
      __intemptPatched?: boolean;
    };
    if (!current.__intemptPatched) {
      this._wrapHistory(fire);
    }

    window.addEventListener('popstate', fire);
    // Hash-only routers change the URL without ever touching the History API
    // and never fire 'popstate', so without this listener a hash-routed SPA
    // (a large share of real sites) recorded no navigation at all (D-11).
    window.addEventListener('hashchange', fire);
  }

  private _wrapHistory(fire: () => void) {
    // pushState and replaceState share an identical signature, so a single
    // alias lets both be patched without a union-typed rest parameter.
    type HistoryMutator = History['pushState'];

    (['pushState', 'replaceState'] as const).forEach((fn) => {
      // bind to avoid using `this` inside the wrapper
      const orig = history[fn].bind(history) as HistoryMutator;

      const wrapped = ((...args: Parameters<HistoryMutator>) => {
        const ret = orig(...args);
        fire();
        return ret;
      }) as HistoryMutator & { __intemptPatched?: boolean };
      wrapped.__intemptPatched = true;
      history[fn] = wrapped;
    });
  }

  /** `inSite`: the page changed without a load, so the site sets the title only after this call. */
  start(inSite = false) {
    const href = window.location.href;
    if (this._viewOpen && this._lastStartUrl === href) return;
    this._viewOpen = true;
    this._lastStartUrl = href;

    this.setPageSession();
    const currentEventName = 'View Page';
    const previousPage = this.getPreviousPage();

    const view = {
      eventName: currentEventName,
      fullUrl: window.location.href,
      windowWidth: window.innerWidth,
      pageId: this.getId(),
      previousPage,
      timestamp: eventTimestamp(),
    };
    const send = () => {
      this._viewTitle = document.title;
      dispatchIntemptEvent('intempt:page', { ...view, title: this._viewTitle });
    };

    if (inSite) this._whenTitled(send);
    else send();
  }

  /** Calls `send` once: on the next title, after `TITLE_WAIT_MS`, or when `sendWaitingView` asks for it. */
  private _whenTitled(send: () => void) {
    const before = document.title;
    const observer = new MutationObserver(() => {
      if (document.title && document.title !== before) this.sendWaitingView();
    });
    const timer = setTimeout(() => this.sendWaitingView(), TITLE_WAIT_MS);

    this._sendWaitingView = () => {
      observer.disconnect();
      clearTimeout(timer);
      send();
    };
    observer.observe(document.head ?? document.documentElement, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  }

  /** Sends a View Page that waits for its title now, with the title of this moment. */
  sendWaitingView(): void {
    const send = this._sendWaitingView;
    this._sendWaitingView = null;
    send?.();
  }

  end() {
    if (!this._viewOpen) return;
    this.sendWaitingView();
    this._viewOpen = false;

    const currentEventName = 'Leave Page';
    const startTime = this.getPageSessionStartTime();
    const previousPage = this.getPreviousPage();

    dispatchIntemptEvent('intempt:page', {
      eventName: currentEventName,
      // The page being left. On an SPA navigation this runs after
      // pushState/replaceState/popstate has already changed the location, so
      // `window.location.href` is the NEXT page.
      fullUrl: this._lastStartUrl || window.location.href,
      // The title of its View Page, for the same reason: the site may have set the next one.
      title: this._viewTitle,
      windowWidth: window.innerWidth,
      pageId: this.peekId(),
      duration: new Date().getTime() - startTime,
      previousPage,
    });
  }

  // Reads the id without minting one: a Leave Page must not create the page it is leaving.
  // Corrupt cookie or mirror gives '' and the Leave Page is dropped.
  private peekId(): string {
    const cookie = getCookie(this.pageSession) as PageSessionCookie;
    if (cookie) {
      const parsed = this._safeParse<{ id?: string }>(cookie[this.pageSession]);
      if (parsed?.id) return parsed.id;
    }
    try {
      const local = localIntemptPageSessionCookie() as { id?: string } | null;
      return local?.id ?? '';
    } catch {
      return '';
    }
  }

  getId(): string {
    let pageSessionId: string | undefined;
    const cookie = getCookie(this.pageSession) as PageSessionCookie;

    if (cookie) {
      try {
        pageSessionId = JSON.parse(cookie[this.pageSession]).id;
        // Success - return the ID
        if (pageSessionId) {
          return pageSessionId;
        }
      } catch (error) {
        log.error('error parsing cookie', error);
        // Error parsing cookie - skip local storage, go directly to Step 3
        const newCookie = this.setPageSession() as PageSessionCookie;
        if (newCookie) {
          try {
            pageSessionId = JSON.parse(newCookie[this.pageSession]).id;
          } catch (error) {
            log.error('error parsing newly set cookie', error);
          }
        }
        return pageSessionId ?? '';
      }
    }

    // Cookie doesn't exist (not an error) - try local storage first
    const local = localIntemptPageSessionCookie();
    if (local?.id) {
      return local.id;
    }

    // No cookie and no local storage - create new session
    const newCookie = this.setPageSession() as PageSessionCookie;
    if (newCookie) {
      try {
        pageSessionId = JSON.parse(newCookie[this.pageSession]).id;
      } catch (error) {
        log.error('error parsing newly set cookie', error);
      }
    }

    return pageSessionId ?? '';
  }

  get cookieKeys() {
    return this.keys;
  }

  private setPageSession() {
    const cookie = getCookie(this.pageSession) as PageSessionCookie;
    const newPage = window.location.href;

    if (!cookie) {
      return setCookie({
        name: this.pageSession,
        value: JSON.stringify({
          id: generateId(this.idType),
          startTime: new Date().getTime(),
          current_page: newPage,
          previous_page: '',
        }),
        path: '/',
      });
    }

    try {
      const { current_page } = JSON.parse(
        cookie[this.pageSession],
      ) as ParsedPageSessionCookie;

      return setCookie({
        name: this.pageSession,
        value: JSON.stringify({
          id: generateId(this.idType),
          previous_page: current_page,
          current_page: newPage,
          startTime: new Date().getTime(),
        }),
        path: '/',
      });
    } catch (e: unknown) {
      log.error('failed to set page session cookie', e);
      return null;
    }
  }

  private getPageSessionStartTime() {
    const cookie = getCookie(this.pageSession) as PageSessionCookie;
    const parsed = cookie
      ? this._safeParse<{ startTime?: number }>(cookie[this.pageSession])
      : null;
    return parsed?.startTime ?? Date.now();
  }

  private getPreviousPage() {
    const cookie = getCookie(this.pageSession) as PageSessionCookie;
    const parsed = cookie
      ? this._safeParse<ParsedPageSessionCookie>(cookie[this.pageSession])
      : null;
    return parsed?.previous_page ?? '';
  }
}
