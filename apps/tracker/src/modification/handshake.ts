import { createLogger } from '../shared/logger/logger.ts';
import { modificationDevice } from './device.ts';
import type { Store, StoreKeys } from './shared/store.ts';
import { applyHandshake, type HandshakeResponse } from './assignments.ts';
import { hasHandshakeApplied } from './targetingRuntime.ts';

const log = createLogger('Handshake');

export interface HandshakeDeps {
  api: string;
  clientToken: string;
  store: Store;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

type Ids = StoreKeys['ids'];

/** The tracker publishes `ids` after it starts, which can be after modification: wait, but not forever. */
export function waitForIds(
  store: Store,
  timeoutMs = 5000,
): Promise<Ids | null> {
  const have = store.get('ids');
  if (have) return Promise.resolve(have);
  return new Promise((resolve) => {
    let off = () => {};
    const timer = setTimeout(() => {
      off();
      resolve(null);
    }, timeoutMs);
    off = store.subscribe('ids', (value) => {
      if (!value) return;
      clearTimeout(timer);
      off();
      resolve(value);
    });
  });
}

export type HandshakeResult =
  | { status: 'ok'; response: HandshakeResponse }
  | { status: 'bot' }
  | { status: 'failed' };

/**
 * contracts.md C-5.2. Route path PROPOSED by Lane 5 (`/optimization/handshake`). A bot answer
 * (`token: null`) and every failure store nothing, so no stream opens; the caller stops polling
 * on `bot` and retries on `failed`.
 */
export async function handshake(
  deps: HandshakeDeps,
  ids: Ids,
  options: { stage?: boolean; productId?: string | null } = {},
): Promise<HandshakeResult> {
  const doFetch = deps.fetchImpl ?? fetch;
  // The gateway resolves org, project and source from the short token (C-7.2b), so none is sent.
  const url = `${deps.api}/handshake`;
  const body = {
    identification: {
      profileId: ids.profileId,
      ...(ids.userId ? { userId: ids.userId } : {}),
    },
    sessionId: ids.sessionId,
    device: modificationDevice().toUpperCase(),
    clientTargeting: true,
    ...(options.productId ? { productId: options.productId } : {}),
  };
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Source ${deps.clientToken}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      log.warn(`handshake answered ${res.status}`);
      return { status: 'failed' };
    }
    const parsed = (await res.json()) as Partial<HandshakeResponse> | null;
    if (parsed && parsed.token === null) return { status: 'bot' };
    if (
      !parsed ||
      typeof parsed.token !== 'string' ||
      !Array.isArray(parsed.segments) ||
      !Array.isArray(parsed.assignments)
    ) {
      return { status: 'failed' };
    }
    const response = parsed as HandshakeResponse;
    // Session first: publishing the answers releases a variant block in the same tick, and its
    // exposure is dropped (and never retried) when the session is not in the store yet.
    deps.store.set('session', {
      token: response.token,
      expiresAt: String(response.expiresAt),
      clientToken: deps.clientToken,
    });
    // An explicit false (a product change applies now) must win over the store's applied flag.
    const stage = options.stage ?? hasHandshakeApplied(deps.store);
    applyHandshake(deps.store, response, deps.now?.(), { stage });
    return { status: 'ok', response };
  } catch (error) {
    log.warn('handshake failed', error);
    return { status: 'failed' };
  }
}
