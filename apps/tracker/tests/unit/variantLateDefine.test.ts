import { beforeEach, describe, expect, it } from 'vitest';
import { RELEASED_ATTR } from '../../src/modification/hideContract.ts';
import {
  getSharedStore,
  resetSharedStore,
  ROLE_REGISTRY_KEY,
} from '../../src/modification/shared/store.ts';
import {
  defineVariantElement,
  holdElements,
  markElementsReady,
  resetElementHold,
} from '../../src/modification/variantElement.ts';

// This file is the only place the element is registered: each test mounts the slot before the
// define, as the page does while the config is still loading.
const shownKids = (slot: Element): boolean[] =>
  Array.from(slot.children).map((el) => !(el as HTMLElement).hidden);

function mountSlot(): HTMLElement {
  const slot = document.createElement('intempt-variant');
  slot.setAttribute('experience-id', 'e1');
  slot.innerHTML =
    '<span variant="control">control</span><span variant="v1">v1</span>';
  document.body.appendChild(slot);
  return slot;
}

beforeEach(() => {
  document.body.innerHTML = '';
  document.documentElement.removeAttribute(RELEASED_ATTR);
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  getSharedStore().claimRole('tracker', '1.0.0');
  resetElementHold();
});

describe('a late define during the config fetch', () => {
  it('9a. a slot mounted before the define shows its stored answer after the reconcile', () => {
    holdElements();
    const slot = mountSlot();
    getSharedStore().set('answers', { e1: { variantKey: 'v1', at: 10 } });
    defineVariantElement();
    expect(shownKids(slot)).toEqual([false, false]);
    markElementsReady();
    expect(shownKids(slot)).toEqual([false, true]);
  });

  it('9b. a slot upgraded by the define while released stays on control, reconcile or not', () => {
    holdElements();
    document.documentElement.setAttribute(RELEASED_ATTR, '');
    const slot = mountSlot();
    getSharedStore().set('answers', { e1: { variantKey: 'v1', at: 10 } });
    defineVariantElement();
    expect(document.documentElement.hasAttribute(RELEASED_ATTR)).toBe(false);
    expect(shownKids(slot)).toEqual([true, false]);
    markElementsReady();
    expect(shownKids(slot)).toEqual([true, false]);
  });
});
