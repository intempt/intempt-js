import { dispatchVariant } from './shared/events.ts';
import { createLogger } from '../shared/logger/logger.ts';
import { readPreview } from './shared/preview.ts';
import { getSharedStore, type Store } from './shared/store.ts';
import { exposeRendered } from './exposure.ts';
import {
  gatePendingFor,
  promotePending,
  reconcile,
  waitForTargetingGates,
} from './targetingRuntime.ts';

const log = createLogger('Modification');

/** contracts.md C-6.4; PLAN-PR-27 hide cap (only changing elements hidden <= 1 s) */
export const LOAD_TIMEOUT_MS = 1000;

type Loader<T> = () => Promise<T>;
const registry = new Map<string, Map<string, Loader<unknown>>>();

const ownerListeners = new Set<() => void>();

function notifyOwnerChange(): void {
  for (const listener of Array.from(ownerListeners)) {
    try {
      listener();
    } catch {
      // an owner listener must never break code registration
    }
  }
}

/**
 * Row 61 / MAP-BODY-61-R1 4.3: one owner per experience. A registered code block
 * (`variant()`/`registerVariant`) or a mounted `<intempt-variant>` owns rendering; the
 * JSON-body controller then keeps the body readable but never mutates the DOM.
 */
export function hasVariantCodeOwner(experienceId: string): boolean {
  const s = state();
  return (
    registry.has(experienceId) ||
    s.blocks.has(experienceId) ||
    (s.present.get(experienceId) ?? 0) > 0
  );
}

/** Subscribes to code-block / `<intempt-variant>` ownership changes; returns the unsubscriber. */
export function onVariantOwnerChange(listener: () => void): () => void {
  ownerListeners.add(listener);
  return () => {
    ownerListeners.delete(listener);
  };
}

export function registerVariant<T>(
  experienceId: string,
  variantKey: string,
  loader: Loader<T>,
): void {
  let keys = registry.get(experienceId);
  if (!keys) {
    keys = new Map();
    registry.set(experienceId, keys);
  }
  keys.set(variantKey, loader);
  notifyOwnerChange();
}

type Block = () => void | (() => void);

interface ReleaseState {
  blocks: Map<string, Map<string, Block>>;
  present: Map<string, number>;
  released: Map<string, { key: string | null; cleanup?: () => void }>;
  release: ((experienceId: string) => void) | null;
  silenced: Set<string>;
}

const STATE_KEY = '__intemptVariantRelease';

/**
 * One state object on globalThis: `variant()` is called through core's `window.intempt` while the
 * release runs in the modification bundle, and the two IIFEs do not share module scope.
 */
function state(): ReleaseState {
  const g = globalThis as unknown as Record<string, ReleaseState | undefined>;
  return (g[STATE_KEY] ??= {
    blocks: new Map(),
    present: new Map(),
    released: new Map(),
    release: null,
    silenced: new Set(),
  });
}

/**
 * An `<intempt-variant>` that gave up waiting and showed control stops the variant() block path of
 * this experience for the page view. Element exposure (exposure.ts) is not silenced: a late answer
 * that replaces that control is exposed once by the element.
 */
export function silenceExposure(experienceId: string): void {
  state().silenced.add(experienceId);
}

/** Tests only. */
export function clearVariantRegistry(): void {
  registry.clear();
  const s = state();
  s.blocks.clear();
  s.present.clear();
  s.released.clear();
  s.silenced.clear();
  notifyOwnerChange();
}

/**
 * plan.md Decisions 8 Dec item 93: the site registers its variant code blocks; the SDK runs the
 * one the visitor was served, once the answer is in the store (handshake or stream), whether the
 * block was registered before or after it. A block may return a cleanup, called when another
 * variant replaces it. The map form registers several keys; `control` runs the original-page case.
 */
export function variant(
  experienceId: string,
  keyOrBlocks: string | Record<string, Block>,
  block?: Block,
): void {
  const s = state();
  let keys = s.blocks.get(experienceId);
  if (!keys) {
    keys = new Map();
    s.blocks.set(experienceId, keys);
  }
  if (typeof keyOrBlocks === 'string') {
    if (typeof block === 'function') keys.set(keyOrBlocks, block);
  } else {
    for (const [k, fn] of Object.entries(keyOrBlocks)) {
      if (typeof fn === 'function') keys.set(k, fn);
    }
  }
  s.release?.(experienceId);
  notifyOwnerChange();
}

/** An `<intempt-variant>` for this experience is on the page. Returns the unmark function. */
export function markPresent(experienceId: string): () => void {
  const s = state();
  s.present.set(experienceId, (s.present.get(experienceId) ?? 0) + 1);
  notifyOwnerChange();
  return () => {
    const n = (s.present.get(experienceId) ?? 1) - 1;
    if (n <= 0) s.present.delete(experienceId);
    else s.present.set(experienceId, n);
    notifyOwnerChange();
  };
}

/** The store holds a served answer (a null key is a served control), not just an absent one. */
export function hasAnswer(
  experienceId: string,
  store: Store = getSharedStore(),
): boolean {
  return store.get('answers')?.[experienceId] !== undefined;
}

/**
 * Starts releasing registered blocks on every answer change. Exposure (plan.md item 95) fires
 * here, after the block ran: a throwing block is logged and sends none. Control with no block
 * exposes only when the page registered a block or an element for that experience, otherwise the
 * page never rendered it. Returns the stop function.
 */
export function startRelease(store: Store = getSharedStore()): () => void {
  const s = state();
  const release = (experienceId: string): void => {
    const p = readPreview();
    const previewKey =
      p && p.experienceId === experienceId && p.variantKey
        ? p.variantKey
        : null;
    let key: string | null;
    if (previewKey !== null) {
      key = previewKey;
    } else {
      const answer = store.get('answers')?.[experienceId];
      if (!answer) return;
      key = answer.variantKey;
    }
    const prev = s.released.get(experienceId);
    if (prev && prev.key === key) return;
    prev?.cleanup?.();
    const fn = s.blocks.get(experienceId)?.get(key ?? 'control');
    if (fn) {
      try {
        const cleanup = fn();
        s.released.set(experienceId, {
          key,
          ...(typeof cleanup === 'function' ? { cleanup } : {}),
        });
      } catch (err) {
        s.released.set(experienceId, { key });
        log.warn(
          `variant block ${experienceId}/${key ?? 'control'} threw`,
          err,
        );
        return;
      }
      dispatchVariant({ experienceId, variantKey: key });
      if (!s.silenced.has(experienceId))
        exposeRendered(experienceId, 'block', store);
      return;
    }
    if (
      key === null &&
      (s.blocks.has(experienceId) || s.present.has(experienceId)) &&
      !s.silenced.has(experienceId)
    ) {
      exposeRendered(experienceId, 'block', store);
    }
  };
  const releaseAll = (): void => {
    const current = store.get('answers') ?? {};
    const p = readPreview();
    for (const [id, prev] of Array.from(s.released.entries())) {
      const previewKey =
        p && p.experienceId === id && p.variantKey ? p.variantKey : null;
      const answer = current[id];
      const key =
        previewKey !== null
          ? previewKey
          : answer
            ? answer.variantKey
            : undefined;
      if (key === undefined || key !== prev.key) {
        prev.cleanup?.();
        s.released.delete(id);
      }
    }
    const order = store.get('answerOrder') ?? [];
    const orderedIds = [
      ...order.filter((id) => current[id] !== undefined),
      ...Object.keys(current).filter((id) => !order.includes(id)),
    ];
    for (const id of orderedIds) release(id);
  };
  s.release = release;
  const off = store.subscribe('answers', releaseAll);
  const onNav = (): void => {
    // Silence is per page view (silenceExposure); a navigation starts a new one.
    s.silenced.clear();
    for (const r of s.released.values()) r.cleanup?.();
    s.released.clear();
    promotePending(store);
    reconcile(store);
    releaseAll();
  };
  if (typeof window !== 'undefined')
    window.addEventListener('locationchange', onNav);
  releaseAll();
  return () => {
    off();
    if (typeof window !== 'undefined')
      window.removeEventListener('locationchange', onNav);
    if (s.release === release) s.release = null;
    s.released.clear();
  };
}

/**
 * Synchronous, store only. A forced preview for this experience wins over the stored
 * answer. Returns null on the server because the store is inert there, which keeps
 * SSR output equal to the client's first render (no hydration mismatch).
 */
export function getVariant(
  experienceId: string,
  store: Store = getSharedStore(),
): string | null {
  const p = readPreview();
  if (p && p.experienceId === experienceId && p.variantKey) return p.variantKey;
  return store.get('answers')?.[experienceId]?.variantKey ?? null;
}

export function onVariant(
  experienceId: string,
  cb: (variantKey: string | null) => void,
  store: Store = getSharedStore(),
): () => void {
  let last = getVariant(experienceId, store);
  const off = store.subscribe('answers', () => {
    const next = getVariant(experienceId, store);
    if (next === last) return;
    last = next;
    cb(next);
  });
  cb(last);
  return off;
}

/**
 * Resolves the registered module for the visitor's variant, or null to render the original.
 *
 * ASSUMPTION: a fallback (1 s hang, served key with no registered code) renders control but
 * sends NO exposure. Exposing the assigned arm would count a visitor who never saw it, and
 * exposing control would fail the server's check against the assignment (400).
 */
export async function loadVariant<T = unknown>(
  experienceId: string,
  options: { store?: Store; timeoutMs?: number } = {},
): Promise<T | null> {
  const store = options.store ?? getSharedStore();
  const budgetMs = options.timeoutMs ?? LOAD_TIMEOUT_MS;
  // One budget for the gate wait and the loader: a slow gate must not start a second hide window.
  const deadline = Date.now() + budgetMs;
  if (gatePendingFor(store, experienceId)) {
    await waitForTargetingGates(store, experienceId, budgetMs);
    reconcile(store);
  }
  const key = getVariant(experienceId, store);

  if (key === null) {
    if (hasAnswer(experienceId, store))
      exposeRendered(experienceId, 'block', store);
    return null;
  }

  const loader = registry.get(experienceId)?.get(key);
  if (!loader) {
    log.warn(
      `no variant code registered for ${experienceId}/${key}; rendering control`,
    );
    return null;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const hang = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
  });
  try {
    const mod = (await Promise.race([loader(), hang])) as T | null;
    if (mod === null) {
      log.warn(
        `variant code for ${experienceId}/${key} did not load in time; rendering control`,
      );
      return null;
    }
    dispatchVariant({ experienceId, variantKey: key });
    exposeRendered(experienceId, 'block', store);
    return mod;
  } catch (err) {
    log.warn(`variant code for ${experienceId}/${key} failed to load`, err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
