import { beforeAll, beforeEach, expect, it } from 'vitest';
import { RELEASED_ATTR } from '../../src/modification/hideContract.ts';
import {
  getSharedStore,
  resetSharedStore,
  ROLE_REGISTRY_KEY,
} from '../../src/modification/shared/store.ts';
import {
  defineVariantElement,
  holdElements,
  releaseHeldElements,
} from '../../src/modification/variantElement.ts';

// One define per file. The order matters: the release test is last, because it lifts the hold.
function emptySlot(): HTMLElement {
  const slot = document.createElement('intempt-variant');
  slot.setAttribute('experience-id', 'e1');
  document.body.appendChild(slot);
  return slot;
}

function variantChildren(): HTMLElement[] {
  const control = document.createElement('span');
  control.setAttribute('variant', 'control');
  const v1 = document.createElement('span');
  v1.setAttribute('variant', 'v1');
  return [control, v1];
}

const hidden = (kids: HTMLElement[]): boolean[] => kids.map((k) => k.hidden);

const nextTask = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

beforeAll(() => {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  getSharedStore().claimRole('tracker', '1.0.0');
  holdElements();
  defineVariantElement();
});

beforeEach(() => {
  document.body.innerHTML = '';
  document.documentElement.removeAttribute(RELEASED_ATTR);
  holdElements();
});

it('(a) children appended after the define into an empty slot are hidden in one batch', async () => {
  const slot = emptySlot();
  slot.append(...variantChildren());
  await Promise.resolve();
  expect(hidden(Array.from(slot.children) as HTMLElement[])).toEqual([
    true,
    true,
  ]);
});

it('(b) children appended in a later task are hidden as they arrive', async () => {
  const slot = emptySlot();
  const [control, v1] = variantChildren();
  slot.append(control);
  await nextTask();
  expect(control.hidden).toBe(true);
  slot.append(v1);
  await nextTask();
  expect(hidden(Array.from(slot.children) as HTMLElement[])).toEqual([
    true,
    true,
  ]);
});

it('(c) after the release, a child appended shows control only', async () => {
  const slot = emptySlot();
  releaseHeldElements();
  slot.append(...variantChildren());
  await Promise.resolve();
  expect(hidden(Array.from(slot.children) as HTMLElement[])).toEqual([
    false,
    true,
  ]);
});
