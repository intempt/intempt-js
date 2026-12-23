import {
  dispatchIntemptEvent,
  generateId,
} from '../../../../../shared/shared.utils.ts';
import {
  getCookie,
  localIntemptSessionCookie,
  removeCookie,
  setCookie,
} from '../../../../../shared/storageHandler.ts';
import { SessionCookie } from '../../../../types/autoTracker.types.ts';
import { SessionEventDataComponent } from '../../../../component/sessionEventData.component.ts';
import { UserAttributeComponent } from '../../../../component/userAttribute.component.ts';
import { BaseURLParser } from '../../../../_baseUrlParser.ts';
import { PlatformParser } from '../../../../platformParser.ts';

import { createLogger } from '../../../../../shared/logger/logger.ts';

const log = createLogger('SessionTracker');

export class SessionTrackerModule extends PlatformParser {
  private readonly idType = 'ses';
  private readonly _eventName = 'Session start';

  private readonly intemptSession = 'intempt_session';
  private readonly keys = [this.intemptSession];

  private readonly millisecondsPerSecond = 1000;
  private readonly secondsPerMinute = 60;
  private readonly minutesStep = 30;

  private readonly _defaultSessionTimeWithoutActivity =
    this.minutesStep * this.secondsPerMinute * this.millisecondsPerSecond;

  private readonly _foregroundEventNames = [
    'intempt:html',
    'intempt:page',
    'intempt:identify',
  ];
  private readonly _backgroundEventNames = [
    'intempt:track',
    'intempt:group',
    'intempt:track',
    'intempt:record',
    'intempt:product',
    'intempt:logOut',
    'intempt:consent',
  ];
  /**
   * INT-3777: true from `_onNewSession` until the end of the current task's
   * microtasks (the dispatch itself is synchronous since INT-7446). A second event
   * arriving in that window must not
   * open another session when the cookie cannot be read back (blocked or rejected
   * by the browser); the first creation already set the id the callers read.
   */
  private _creating = false;
  /**
   * True when the last session cookie write could not be read back (the browser refused
   * it). Only then is the in-memory mirror the live session; with readable cookies an
   * empty cookie means the session expired and must start a new one.
   */
  private _cookieUnreadable = false;
  /**
   * The id that had a Session start on this page. With the cookie refused, only this id
   * is kept from the mirror: an id minted by Leave Page has no Session start.
   */
  private _startedId = '';
  private _allTrackingEvents = [
    ...this._foregroundEventNames,
    ...this._backgroundEventNames,
  ];

  /**
   * The UA-CH platform, resolved in the background so Session start can be dispatched
   * synchronously (INT-7446). Until it resolves, Session start carries the UA-string platform:
   * on Chromium the high-entropy value can be finer (Windows 11 reads as Windows 10).
   */
  private _platform: string | undefined;

  constructor() {
    super();
    this.initReferrerCookie();
    this._sessionActivityHandler();
    this._getPlatform()
      .then((platform) => (this._platform = platform))
      .catch(() => undefined);
  }

  refresh() {
    this.initReferrerCookie();
    this.setSessionCookie();
  }

  forget(): void {
    removeCookie(this.intemptSession, window.location.hostname);
    // Without this, a View Page in the same task as a log-out hits the guard that the last
    // Session start set, and its session is never announced.
    this._creating = false;
  }

  get cookieKeys() {
    return this.keys;
  }

  getId() {
    const cookie = getCookie(this.intemptSession) as {
      intempt_session: string;
    } | null;

    if (cookie) {
      try {
        const parsed = JSON.parse(cookie[this.intemptSession]);
        if (parsed?.id) {
          return parsed.id;
        }
      } catch (error) {
        log.error('error parsing session cookie', error);
        // Return empty string on error - cookie is corrupted
        return '';
      }
    }

    return '';
  }

  getLocalId() {
    const localCookie = localIntemptSessionCookie();
    return localCookie?.id ?? '';
  }

  setSessionCookie(id?: string) {
    const sessionId = id ?? generateId(this.idType);

    setCookie({
      name: this.intemptSession,
      value: JSON.stringify({
        id: sessionId,
      }),
      domain: window.location.hostname,
      path: '/',
      expiration: this._defaultSessionTimeWithoutActivity,
    });
    this._cookieUnreadable = !getCookie(this.intemptSession);
  }

  private initReferrerCookie() {
    const cookie = getCookie('_intempt_referrer');
    if (cookie) {
      return;
    }

    let referrerCookieObj = { referrer: 'direct', fullReferrer: 'direct' };

    if (document.referrer) {
      try {
        const url = new URL(document.referrer);
        referrerCookieObj = {
          referrer: url.host,
          fullReferrer: url.href,
        };
      } catch (error: unknown) {
        log.warn('_getReferrerValues failed', error);
      }
    }

    setCookie({
      name: '_intempt_referrer',
      value: JSON.stringify(referrerCookieObj),
      path: '/',
    });
  }

  private _sessionActivityHandler() {
    this._allTrackingEvents.forEach((domEventName) => {
      document.addEventListener(domEventName, (event) => {
        const eventName = (event as CustomEvent)?.detail?.eventName;
        // INT-3768: page code or a replayed event may dispatch an `intempt:*`
        // CustomEvent with no/odd detail; skip the refresh instead of throwing.
        if (typeof eventName !== 'string') return;
        this.touch(eventName);
      });
    });
  }

  /**
   * Record activity for `eventName`: open a new session when there is no live
   * session cookie (unless it is a Leave Page), otherwise slide the existing
   * one's expiry.
   *
   * Public so `IntemptJs` can run it BEFORE it reads the ids for an event
   * (INT-5992 SDK-15). The activity DOM event is dispatched after the ids are
   * read, so when the cookie had expired the event fell back to the in-memory
   * mirror of the cookie (`getLocalId`), i.e. the expired session, and only the
   * next event got the new one. Running it twice is harmless: the second call
   * finds the cookie the first one wrote and only refreshes it.
   */
  touch(eventName: string) {
    const isLeavePage = eventName.toLowerCase() === 'leave page';
    const sessionCookie = getCookie(this.intemptSession) as SessionCookie;

    // Refused cookie: keep the mirrored id only if this page opened it with a Session start.
    // Otherwise the next event would refresh an id that never got one.
    const kept = this.getLocalId();
    if (
      !sessionCookie &&
      this._cookieUnreadable &&
      kept &&
      kept === this._startedId
    ) {
      this.setSessionCookie(kept);
      return;
    }

    // A Leave Page must not mint an id with no Session start: the next View Page would reuse it.
    if (!sessionCookie && isLeavePage) return;

    // No cookie exists - create new session (unless it's Leave Page)
    if (!sessionCookie && !isLeavePage) {
      this._onNewSession(eventName);
      return;
    }

    // Cookie exists - try to parse it
    let session = { id: null as string | null };
    if (sessionCookie?.[this.intemptSession]) {
      try {
        session = { ...JSON.parse(sessionCookie[this.intemptSession]) };
      } catch (error) {
        log.error('error parsing session cookie in handler', error);
        // Cookie is corrupted - create new session (unless it's Leave Page)
        if (!isLeavePage) {
          this._onNewSession(eventName);
        }
        // For 'Leave Page' event, just skip (don't create new session)
        return;
      }
    }

    // Refresh session cookie with existing ID (or undefined to generate new)
    this.setSessionCookie(session.id ?? undefined);
  }

  /**
   * Runs when a new session should be created
   * */
  private _onNewSession(initializerEventName: string = this._eventName) {
    if (this._creating) return;
    this._creating = true;
    try {
      this.setSessionCookie();
      this._startedId = this.getLocalId();
      this._dispatchSessionStart(initializerEventName);
    } finally {
      queueMicrotask(() => (this._creating = false));
    }
  }

  // Synchronous on purpose (INT-7446, CONTRACT-R2 §S5): the caller dispatches the event that
  // opened the session right after `touch`, and an await here queued Session start behind it.
  private _dispatchSessionStart(initializerEventName: string) {
    const platform =
      this._platform ??
      (navigator.userAgent ? this._handleUserAgent() : this.defaultPlatform);

    const urlParams = new BaseURLParser();

    const eventAttributes = new SessionEventDataComponent({
      sessionStartEventName: initializerEventName,
      query: urlParams.query,
      urlHash: urlParams.urlHash,
    });

    const userAttributes = new UserAttributeComponent(
      urlParams,
      platform,
      this.deviceType,
      this.browser,
    );

    dispatchIntemptEvent('intempt:session', {
      eventName: this._eventName,
      eventAttributes,
      userAttributes,
      type: 'sessionStart',
    });
  }
}
