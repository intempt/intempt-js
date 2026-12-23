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
import { HIDE_CAP_MS, RELEASED_ATTR, VARIANT_TAG } from './hideContract.ts';

export const VARIANT_ELEMENT = VARIANT_TAG;

type Hold = { reveal: () => void; release: () => void };

// Every connected slot registers here, so a slot waiting on the config is settled whichever init
// defined the element. Without a config no reconcile comes; releaseHeldElements() covers that.
let ready = true;
const mounted = new Set<Hold>();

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
      // after its dispatch; a later answer in the same view is then judged against releasedAs below.
      private reopen = false;
      private hold: Hold | null = null;
      // What the slot released with: the served answer (serialized, store.get parses on each call)
      // and whether a gate held it. A later answer that differs replaces control; the same answer
      // does not, so a slot on control does not flicker.
      private releasedAs: { answer: string; gated: boolean } | null = null;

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
        const answerKey = (): string =>
          JSON.stringify(store.get('answers')?.[id] ?? null);
        const release = (): void => {
          this.clearRelease();
          if (this.phase !== 'pending') return;
          this.phase = 'released';
          this.releasedAs = {
            answer: answerKey(),
            gated: gatePendingFor(store, id),
          };
          silenceExposure(id);
          showMatching(this, null);
        };
        const awaiting = (): boolean => !ready && this.phase === 'pending';
        const render = (): void => {
          // The navigation listener can run before the pending answer is promoted (variant.ts),
          // so the answer that lands after it is the one that reopens the slot.
          // A gate that held the slot at release, or an answer that differs from the released one,
          // is a live answer that replaces control; the same answer stays on control.
          const released = this.releasedAs;
          if (
            this.phase === 'released' &&
            hasAnswer(id, store) &&
            !gatePendingFor(store, id) &&
            (this.reopen ||
              released === null ||
              released.gated ||
              answerKey() !== released.answer)
          ) {
            this.phase = 'rendered';
            this.reopen = false;
            this.releasedAs = null;
          }
          if (this.phase === 'released') {
            showMatching(this, null);
            return;
          }
          if (awaiting()) {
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
          if (awaiting()) return;
          if (this.phase !== 'released' && hasAnswer(id, store)) {
            exposeRendered(id, 'block', store);
          }
        };
        const offExpose = store.subscribe('answers', expose);
        const onNav = (): void => {
          const reopening = this.phase === 'released';
          if (reopening) this.reopen = true;
          // variant.ts drops the stale answer in its own navigation listener, which runs after this
          // one; a microtask reads the store only after both listeners ran.
          queueMicrotask(() => {
            if (!this.isConnected) return;
            render();
            expose();
          });
          if (reopening) {
            queueMicrotask(() => {
              this.reopen = false;
            });
          }
        };
        window.addEventListener('locationchange', onNav);
        // The parser connects the slot before it parses the children, so children added later are hidden here.
        const childWatch = new MutationObserver(() => render());
        childWatch.observe(this, { childList: true });
        this.off = () => {
          childWatch.disconnect();
          offShow();
          offAnswers();
          offExpose();
          window.removeEventListener('locationchange', onNav);
        };
        const hold: Hold = {
          reveal: () => {
            if (this.phase !== 'pending') return;
            render();
            expose();
          },
          release,
        };
        this.hold = hold;
        mounted.add(hold);
        if (this.firstConnectAt === null) this.firstConnectAt = Date.now();
        // Slots that this define upgrades while the launcher already released to control.
        if (document.documentElement.hasAttribute(RELEASED_ATTR)) release();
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
        if (this.hold) mounted.delete(this.hold);
        this.clearRelease();
      }

      private clearRelease(): void {
        if (this.releaseTimer === null) return;
        clearTimeout(this.releaseTimer);
        this.releaseTimer = null;
      }
    },
  );
  // Cleared right after the upgrades above: slots that connect later go through the hold.
  document.documentElement.removeAttribute(RELEASED_ATTR);
}

/**
 * Holds every slot until the config's first reconcile. Set on each init, not only when the element
 * is first defined: a slot pending from an earlier init still waits for this one. Rendered slots keep
 * showing.
 */
export function holdElements(): void {
  ready = false;
}

export function markElementsReady(): void {
  ready = true;
  for (const hold of [...mounted]) hold.reveal();
}

export function releaseHeldElements(): void {
  ready = true;
  for (const hold of [...mounted]) hold.release();
}

export function resetElementHold(): void {
  ready = true;
  mounted.clear();
}
