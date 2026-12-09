import { onVariant } from '../variant.ts';

export interface VariantObserver {
  next(key: string | null): void;
}

/** Minimal Observable shape; rxjs `from()` and the async pipe accept it. */
export interface VariantObservable {
  subscribe(observer: VariantObserver | ((key: string | null) => void)): {
    unsubscribe(): void;
  };
}

export function variant$(experienceId: string): VariantObservable {
  return {
    subscribe(observer) {
      const next =
        typeof observer === 'function'
          ? observer
          : observer.next.bind(observer);
      if (typeof window === 'undefined') return { unsubscribe() {} };
      const off = onVariant(experienceId, next);
      return { unsubscribe: off };
    },
  };
}
