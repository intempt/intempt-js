import { exposeRendered } from '../exposure.ts';
import { onVariant } from '../variant.ts';

/** Structural slice of React; passing it in keeps the SDK free of a react dependency. */
export interface ReactLike<N = unknown> {
  useState<S>(initial: S): [S, (next: S) => void];
  useEffect(effect: () => void | (() => void), deps?: unknown[]): void;
  createElement(type: unknown, props: unknown, ...children: N[]): N;
  Fragment: unknown;
}

/**
 * The first render is always null so server and client markup match; the store is read
 * in an effect, which only runs after hydration.
 */
export function createUseVariant(React: ReactLike) {
  return function useVariant(experienceId: string): string | null {
    const [key, setKey] = React.useState<string | null>(null);
    React.useEffect(() => onVariant(experienceId, setKey), [experienceId]);
    return key;
  };
}

export interface VariantProps<N> {
  experienceId: string;
  variants: Record<string, N>;
  /** Control: shown before hydration, with no answer, and when the served key has no entry. */
  children?: N;
}

export function createVariantComponent<N = unknown>(React: ReactLike<N>) {
  return function Variant(props: VariantProps<N>): N {
    const [state, setState] = React.useState<{ key: string | null } | null>(
      null,
    );
    // `state` stays null until the store was read, so the pre-hydration render never exposes control.
    React.useEffect(
      () => onVariant(props.experienceId, (key) => setState({ key })),
      [props.experienceId],
    );
    const key = state?.key ?? null;
    const matched = key !== null && key in props.variants;
    // A served key with no entry renders control without exposure (variant.ts ASSUMPTION).
    React.useEffect(() => {
      if (state && (key === null || matched)) {
        exposeRendered(props.experienceId, 'block');
      }
    }, [props.experienceId, state, key, matched]);
    const out = matched ? props.variants[key as string] : props.children;
    return React.createElement(React.Fragment, null, out as N);
  };
}
