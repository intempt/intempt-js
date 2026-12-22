import { beforeEach, expect, it } from 'vitest';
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

// One define per file: this file defines the element for the first and only time.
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
