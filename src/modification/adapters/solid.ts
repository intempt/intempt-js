import { onVariant } from '../variant.ts';

/** Structural slice of solid-js. */
export interface SolidLike {
  createSignal<T>(initial: T): [() => T, (next: T) => void];
  onMount(cb: () => void): void;
  onCleanup(cb: () => void): void;
}

/** onMount is skipped during SSR, so the server renders control. */
export function createVariantSignal(
  solid: SolidLike,
  experienceId: string,
): () => string | null {
  const [key, setKey] = solid.createSignal<string | null>(null);
  solid.onMount(() => {
    const off = onVariant(experienceId, setKey);
    solid.onCleanup(off);
  });
  return key;
}
