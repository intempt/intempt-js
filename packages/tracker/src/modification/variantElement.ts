import { exposeRendered } from './exposure.ts';
import { getSharedStore } from './shared/store.ts';
import { hasAnswer, markPresent, onVariant } from './variant.ts';

export const VARIANT_ELEMENT = 'intempt-variant';

/**
 * `<intempt-variant experience-id="e1">` for static sites. Children carry
 * `variant="<key>"`; a child with `variant="control"` or no attribute is the control.
 * Only the visitor's child stays visible, then the block reports its exposure.
 */
export function showMatching(root: Element, key: string | null): void {
  for (const child of Array.from(root.children)) {
    const v = child.getAttribute('variant') ?? 'control';
    const match = key === null ? v === 'control' : v === key;
    (child as HTMLElement).hidden = !match;
  }
}

export function defineVariantElement(): void {
  if (typeof customElements === 'undefined') return;
  if (customElements.get(VARIANT_ELEMENT)) return;

  customElements.define(
    VARIANT_ELEMENT,
    class extends HTMLElement {
      private off: (() => void) | null = null;
      private unmark: (() => void) | null = null;

      connectedCallback() {
        const id = this.getAttribute('experience-id');
        if (!id) return;
        this.unmark = markPresent(id);
        const store = getSharedStore();
        const offShow = onVariant(id, (key) => showMatching(this, key));
        // A served control (null) leaves the key unchanged, so onVariant stays silent for it.
        const expose = (): void => {
          if (hasAnswer(id, store)) exposeRendered(id, 'block', store);
        };
        const offExpose = store.subscribe('answers', expose);
        this.off = () => {
          offShow();
          offExpose();
        };
        expose();
      }

      disconnectedCallback() {
        this.off?.();
        this.off = null;
        this.unmark?.();
        this.unmark = null;
      }
    },
  );
}
