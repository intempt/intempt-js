import { getVariant, onVariant } from '../variant.ts';

/** Svelte store contract: usable as `$variant` without importing svelte. */
export interface VariantStore {
  subscribe(run: (key: string | null) => void): () => void;
}

/** getVariant is null on the server, so SSR output is control. */
export function variantStore(experienceId: string): VariantStore {
  return {
    subscribe(run) {
      if (typeof window === 'undefined') {
        run(getVariant(experienceId));
        return () => {};
      }
      return onVariant(experienceId, run);
    },
  };
}
