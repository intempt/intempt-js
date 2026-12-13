import { onVariant } from '../variant.ts';

/** Structural slice of Vue's composition API. */
export interface VueLike {
  ref<T>(initial: T): { value: T };
  onMounted(cb: () => void): void;
  onUnmounted(cb: () => void): void;
}

/** onMounted never runs during SSR, so the server renders control. */
export function useVariant(
  vue: VueLike,
  experienceId: string,
): { value: string | null } {
  const key = vue.ref<string | null>(null);
  let off: (() => void) | undefined;
  vue.onMounted(() => {
    off = onVariant(experienceId, (k) => {
      key.value = k;
    });
  });
  vue.onUnmounted(() => off?.());
  return key;
}
