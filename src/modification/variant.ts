import { dispatchVariant } from '../shared/events.ts';
import { createLogger } from '../shared/logger/logger.ts';
import { readPreview } from '../shared/preview.ts';
import { getSharedStore, type Store } from '../shared/store.ts';
import { exposeRendered } from './exposure.ts';

const log = createLogger('Modification');

/** contracts.md C-6.4 */
export const LOAD_TIMEOUT_MS = 3000;

type Loader<T> = () => Promise<T>;
const registry = new Map<string, Map<string, Loader<unknown>>>();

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
}

/** Tests only. */
export function clearVariantRegistry(): void {
  registry.clear();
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
 * ASSUMPTION: a fallback (3 s hang, served key with no registered code) renders control but
 * sends NO exposure. Exposing the assigned arm would count a visitor who never saw it, and
 * exposing control would fail the server's check against the assignment (400).
 */
export async function loadVariant<T = unknown>(
  experienceId: string,
  options: { store?: Store; timeoutMs?: number } = {},
): Promise<T | null> {
  const store = options.store ?? getSharedStore();
  const key = getVariant(experienceId, store);

  if (key === null) {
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
    timer = setTimeout(
      () => resolve(null),
      options.timeoutMs ?? LOAD_TIMEOUT_MS,
    );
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
