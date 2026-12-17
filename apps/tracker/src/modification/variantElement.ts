import { exposeRendered } from './exposure.ts';
import { getSharedStore } from './shared/store.ts';
import {
  getVariant,
  hasAnswer,
  markPresent,
  onVariant,
  silenceExposure,
} from './variant.ts';
import { gatePendingFor } from './targetingRuntime.ts';

export const VARIANT_ELEMENT = 'intempt-variant';

// Spec hide cap for a changing slot (PR-27); LOAD_TIMEOUT_MS stays the loader timeout.
export const HIDE_CAP_MS = 1000;

type Hold = { reveal: () => void; release: () => void };

// Slots connected before the first reconcile wait in `held`; without a config no reconcile comes.
let ready = true;
const held = new Set<Hold>();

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
      private phase: 'pending' | 'rendered' | 'released' = 'pending';
      // The hide budget runs from the first connect, so a re-attached element cannot re-arm it.
      private firstConnectAt: number | null = null;
      private releaseTimer: ReturnType<typeof setTimeout> | null = null;
      // Set by a navigation on a released slot for the answer that navigation promotes; cleared
      // after its dispatch, so a later answer in the same view stays on control.
      private reopen = false;
      private hold: Hold | null = null;

      connectedCallback() {
        const id = this.getAttribute('experience-id');
        if (!id) return;
        this.unmark = markPresent(id);
        const store = getSharedStore();
        const hideAll = (): void => {
          for (const child of Array.from(this.children)) {
            (child as HTMLElement).hidden = true;
          }
        };
        const release = (): void => {
          this.clearRelease();
          if (this.phase !== 'pending') return;
          this.phase = 'released';
          silenceExposure(id);
          showMatching(this, null);
        };
        const render = (): void => {
          // The navigation listener can run before the pending answer is promoted (variant.ts),
          // so the answer that lands after it is the one that reopens the slot.
          if (
            this.phase === 'released' &&
            this.reopen &&
            hasAnswer(id, store) &&
            !gatePendingFor(store, id)
          ) {
            this.phase = 'rendered';
            this.reopen = false;
          }
          if (this.phase === 'released') {
            showMatching(this, null);
            return;
          }
          if (!ready) {
            hideAll();
            return;
          }
          if (gatePendingFor(store, id) || !hasAnswer(id, store)) {
            // A rendered slot has no release timer left, so a removed answer falls back to control here.
            if (this.phase === 'rendered' && !hasAnswer(id, store))
              showMatching(this, null);
            else hideAll();
            return;
          }
          this.phase = 'rendered';
          this.clearRelease();
          showMatching(this, getVariant(id, store));
        };
        const offShow = onVariant(id, () => render());
        // A served control (null) leaves the key unchanged, so onVariant stays silent for it;
        // this subscription also releases the pending hold when the gate settles to control.
        const offAnswers = store.subscribe('answers', render);
        const expose = (): void => {
          if (!ready) return;
          if (this.phase !== 'released' && hasAnswer(id, store)) {
            exposeRendered(id, 'block', store);
          }
        };
        const offExpose = store.subscribe('answers', expose);
        const onNav = (): void => {
          if (this.phase === 'released') {
            this.reopen = true;
            queueMicrotask(() => {
              this.reopen = false;
            });
          }
          render();
          expose();
        };
        window.addEventListener('locationchange', onNav);
        this.off = () => {
          offShow();
          offAnswers();
          offExpose();
          window.removeEventListener('locationchange', onNav);
        };
        const hold: Hold = {
          reveal: () => {
            render();
            expose();
          },
          release,
        };
        this.hold = hold;
        if (!ready) held.add(hold);
        if (this.firstConnectAt === null) this.firstConnectAt = Date.now();
        render();
        if (this.phase === 'pending') {
          const remaining = HIDE_CAP_MS - (Date.now() - this.firstConnectAt);
          if (remaining <= 0) release();
          else this.releaseTimer = setTimeout(release, remaining);
        }
        expose();
      }

      disconnectedCallback() {
        this.off?.();
        this.off = null;
        this.unmark?.();
        this.unmark = null;
        if (this.hold) held.delete(this.hold);
        this.clearRelease();
      }

      private clearRelease(): void {
        if (this.releaseTimer === null) return;
        clearTimeout(this.releaseTimer);
        this.releaseTimer = null;
      }
    },
  );
}

/** Holds the slots of a page until its first reconcile; each slot's own cap still releases it. */
export function holdElements(): void {
  if (typeof customElements === 'undefined') return;
  // Re-init must not hide slots that already rendered; the element is defined once per page.
  if (customElements.get(VARIANT_ELEMENT)) return;
  ready = false;
}

export function markElementsReady(): void {
  ready = true;
  const entries = [...held];
  held.clear();
  for (const entry of entries) entry.reveal();
}

export function releaseHeldElements(): void {
  ready = true;
  const entries = [...held];
  held.clear();
  for (const entry of entries) entry.release();
}

export function resetElementHold(): void {
  ready = true;
  held.clear();
}
