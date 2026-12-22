import { getCookie } from '../../shared/storageHandler.ts';
import type { Store } from './store.ts';

type CoreWithIds = {
  getIds?: () => { profileId?: string; sessionId?: string };
};

/**
 * Prefers core's public `window.intempt.getIds()`, which also works when the browser blocks cookies
 * (core then keeps the session id in memory). An older core has no getter, so the visitor ids are
 * read from the cookies it persists (`profileId`, `intempt_session`); on a cookie-blocking page with
 * an older core nothing is published and modification stays idle.
 */
export function readCoreIds(): { profileId: string; sessionId: string } | null {
  try {
    const core = (window as Window & { intempt?: CoreWithIds }).intempt;
    if (typeof core?.getIds === 'function') {
      const { profileId, sessionId } = core.getIds();
      return profileId && sessionId ? { profileId, sessionId } : null;
    }
    const profileId = getCookie('profileId')?.profileId ?? '';
    const raw = getCookie('intempt_session')?.intempt_session;
    const sessionId = raw
      ? ((JSON.parse(raw) as { id?: string }).id ?? '')
      : '';
    return profileId && sessionId ? { profileId, sessionId } : null;
  } catch {
    return null;
  }
}

/** The tracker owns the visitor ids; modification reads them from the shared store (C-6.1). */
export function publishIds(
  store: Store,
  ids: { profileId?: string; sessionId?: string },
  userId?: string,
): void {
  if (!ids.profileId || !ids.sessionId) return;
  const prev = store.get('ids');
  // The identified user belongs to one profile: never carry it over to another.
  const nextUser =
    userId ?? (prev?.profileId === ids.profileId ? prev?.userId : undefined);
  if (
    prev &&
    prev.profileId === ids.profileId &&
    prev.sessionId === ids.sessionId &&
    prev.userId === nextUser
  ) {
    return;
  }
  store.set('ids', {
    profileId: ids.profileId,
    sessionId: ids.sessionId,
    ...(nextUser ? { userId: nextUser } : {}),
  });
}

const SYNC_EVENTS = ['intempt:page', 'intempt:identify', 'intempt:event'];

/** The userId the event identifies the visitor with; only `identify` carries one. */
function identifiedUser(event: unknown): string | undefined {
  const model = event as
    { type?: unknown; payload?: Array<{ userId?: unknown }> } | undefined;
  if (model?.type !== 'identify') return undefined;
  const userId = model.payload?.[0]?.userId;
  return typeof userId === 'string' && userId ? userId : undefined;
}

/**
 * Publishes the ids now and again on every core event that can change them. `intempt:event`
 * carries the identified user on `identify`; `logOut` forgets it. Install it BEFORE core starts
 * so the first page event is seen. Returns the unsubscribe function.
 */
export function startIdsSync(store: Store): () => void {
  if (typeof document === 'undefined') return () => {};
  const sync = (e?: Event): void => {
    const ids = readCoreIds();
    if (!ids) return;
    const detail = (e as CustomEvent<{ event?: unknown }> | undefined)?.detail;
    publishIds(store, ids, identifiedUser(detail?.event));
  };
  const logOut = (): void => {
    const prev = store.get('ids');
    if (prev?.userId) {
      store.set('ids', {
        profileId: prev.profileId,
        sessionId: prev.sessionId,
      });
    }
    sync();
  };
  sync();
  SYNC_EVENTS.forEach((name) => document.addEventListener(name, sync));
  document.addEventListener('intempt:logOut', logOut);
  return () => {
    SYNC_EVENTS.forEach((name) => document.removeEventListener(name, sync));
    document.removeEventListener('intempt:logOut', logOut);
  };
}
