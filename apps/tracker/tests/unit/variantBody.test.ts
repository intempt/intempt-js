import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyHandshake,
  type Assignment,
} from '../../src/modification/assignments.ts';
import {
  applyKill,
  applyRestore,
  applyState,
} from '../../src/modification/streamState.ts';
import {
  applyVariantNow,
  readVariantBody,
  startVariantBodyApply,
} from '../../src/modification/variantBody.ts';
import {
  clearVariantRegistry,
  markPresent,
  registerVariant,
  startRelease,
  variant,
} from '../../src/modification/variant.ts';
import { resetExposureDedupe } from '../../src/modification/exposure.ts';
import { productBodyFor } from '../../src/modification/productBody.ts';
import {
  EXPOSURE_EVENT,
  listen,
  type ExperienceExposureDetail,
} from '../../src/modification/shared/events.ts';
import {
  createStore,
  type Store,
} from '../../src/modification/shared/store.ts';
import {
  reconcile,
  resetTargetingRuntime,
  setRuntimePayload,
} from '../../src/modification/targetingRuntime.ts';
import type {
  DomainPayload,
  PayloadExperience,
} from '../../src/modification/payload.types.ts';

const NOW = 1_000_000;
let store: Store;
let stopBody: (() => void) | null = null;
let stopListen: (() => void) | null = null;
let exposures: ExperienceExposureDetail[] = [];

function newStore(): Store {
  delete (window as unknown as Record<string, unknown>).__intemptRoles;
  const s = createStore({ onWarn: () => {} });
  s.claimRole('tracker', '1.0.0');
  return s;
}

const assignment = (
  id: string,
  key: string | null,
  over: Partial<Assignment> = {},
): Assignment => ({
  experienceId: id,
  variantKey: key,
  variantId: key === null ? null : `v-${key}`,
  control: key === null,
  stored: false,
  selectorName: `sel-${id}`,
  ...over,
});

const handshake = (assignments: Assignment[], now = 100) =>
  applyHandshake(
    store,
    {
      token: 't',
      expiresAt: 'x',
      segments: [],
      assignments,
    },
    now,
  );

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).__intemptRoles;
  delete (window as unknown as Record<string, unknown>).__pwned;
  clearVariantRegistry();
  resetExposureDedupe();
  resetTargetingRuntime();
  document.body.innerHTML = '';
  store = newStore();
  exposures = [];
  stopListen = listen<ExperienceExposureDetail>(EXPOSURE_EVENT, (d) =>
    exposures.push(d),
  );
});

afterEach(() => {
  stopBody?.();
  stopBody = null;
  stopListen?.();
  stopListen = null;
  clearVariantRegistry();
  resetExposureDedupe();
  resetTargetingRuntime();
  document.body.innerHTML = '';
  delete (window as unknown as Record<string, unknown>).__pwned;
  localStorage.clear();
});

function insertionBody(html: string) {
  return {
    changes: [
      {
        type: 'insert',
        parent: { iwePtrId: 'ptr-parent' },
        refNode: { iwePtrId: 'ptr-ref' },
        html,
      },
    ],
  };
}

function pageWithParent(): HTMLElement {
  document.body.innerHTML =
    '<div id="parent" ptr-parent="true"><span id="ref" ptr-ref="true"></span></div>';
  return document.getElementById('parent')!;
}

describe('variant body read + live apply', () => {
  it('reads a rendered body by selector name and falls back for control/unknown (no exposure)', async () => {
    const body = { name: 'Maya' };
    handshake([
      assignment('e1', 'k1', { body, selectorName: 'hero' }),
      assignment('e2', null, { selectorName: 'off-hero' }),
    ]);
    reconcile(store);

    expect(await readVariantBody(store, 'hero', 'fallback')).toEqual(body);
    expect(await readVariantBody(store, 'e1', 'fallback')).toEqual(body);
    expect(await readVariantBody(store, 'off-hero', 'fallback')).toBe(
      'fallback',
    );
    expect(await readVariantBody(store, 'missing', 'fallback')).toBe(
      'fallback',
    );
    expect(exposures).toHaveLength(0);
  });

  it('applies a DOM-change body live, replaces it live and exposes per arm', () => {
    pageWithParent();
    const first = insertionBody('<b id="one">one</b>');
    handshake([assignment('e1', 'k1', { body: first, selectorName: 'hero' })]);
    stopBody = startVariantBodyApply(store);
    expect(document.getElementById('one')?.textContent).toBe('one');
    expect(exposures).toHaveLength(1);

    const second = insertionBody('<i id="two">two</i>');
    applyState(
      store,
      { ts: 10, assignments: [assignment('e1', 'k2', { body: second })] },
      NOW,
    );
    expect(document.getElementById('one')).toBeNull();
    expect(document.getElementById('two')?.textContent).toBe('two');
    // new arm -> one more exposure; old exposure remains
    expect(exposures).toHaveLength(2);
    expect(exposures.map((e) => e.variantKey)).toEqual(['k1', 'k2']);
  });

  it('a same-arm body update re-applies live without a second exposure', () => {
    pageWithParent();
    handshake([
      assignment('e1', 'k1', { body: insertionBody('<b id="one">one</b>') }),
    ]);
    stopBody = startVariantBodyApply(store);
    expect(exposures).toHaveLength(1);

    applyState(
      store,
      {
        ts: 10,
        assignments: [
          assignment('e1', 'k1', {
            body: insertionBody('<b id="one">refreshed</b>'),
          }),
        ],
      },
      NOW,
    );
    expect(document.getElementById('one')?.textContent).toBe('refreshed');
    expect(exposures).toHaveLength(1);
  });

  it('kill tears the applied body down live and restore applies the next state body live', () => {
    pageWithParent();
    handshake([
      assignment('e1', 'k1', { body: insertionBody('<b id="one">one</b>') }),
    ]);
    stopBody = startVariantBodyApply(store);
    expect(document.getElementById('one')).not.toBeNull();

    const killed = new Set<string>();
    applyKill(store, ['e1'], killed, NOW);
    expect(document.getElementById('one')).toBeNull();
    expect(document.getElementById('parent')!.children).toHaveLength(1);

    applyRestore(['e1'], killed);
    applyState(
      store,
      {
        ts: 11,
        assignments: [
          assignment('e1', 'k1', {
            body: insertionBody('<b id="one">back</b>'),
          }),
        ],
      },
      NOW,
      killed,
    );
    expect(document.getElementById('one')?.textContent).toBe('back');
    // Same arm in the same page view stays a single exposure; the restore render is visible again.
    expect(exposures).toHaveLength(1);
  });

  it('remove/update/style changes are journaled and cleaned up (no innerHTML, style allow-listed)', () => {
    document.body.innerHTML =
      '<div id="host"><p id="old" ptr-old="true" style="color: red">old</p><span id="next" ptr-next="true"></span></div>';
    const body = {
      changes: [
        {
          type: 'update',
          parent: { iwePtrId: 'ptr-host' },
          refNode: { iwePtrId: 'ptr-next' },
          iwePtrId: 'ptr-old',
          html: '<p id="new" ptr-new="true">safe</p>',
        },
        {
          type: 'style',
          iwePtrId: 'ptr-new',
          attributes: {
            style:
              'color: blue; background-image: url(https://evil.test/x); expression(alert(1)); position: fixed',
          },
        },
      ],
    };
    // parent pointer needs ptr-host on the host element
    document.getElementById('host')!.setAttribute('ptr-host', 'true');
    handshake([assignment('e1', 'k1', { body: body as never })]);
    stopBody = startVariantBodyApply(store);

    expect(document.getElementById('old')).toBeNull();
    const created = document.getElementById('new');
    expect(created?.textContent).toBe('safe');
    expect(created?.getAttribute('style')).toContain('color: blue');
    expect(created?.getAttribute('style')).toContain('position: fixed');
    expect(created?.getAttribute('style')).not.toContain('url(');
    expect(created?.getAttribute('style')).not.toContain('expression');
    expect(document.body.innerHTML).not.toContain('innerHTML');

    applyState(store, { ts: 12, assignments: [] }, NOW);
    expect(document.getElementById('new')).toBeNull();
    expect(document.getElementById('old')?.textContent).toBe('old');
    expect(document.getElementById('old')?.getAttribute('style')).toBe(
      'color: red',
    );
  });

  it('never executes js/script/event handlers/javascript URLs, fresh or stored', () => {
    pageWithParent();
    const body = {
      changes: [
        {
          type: 'insert',
          parent: { iwePtrId: 'ptr-parent' },
          refNode: { iwePtrId: 'ptr-ref' },
          js: 'window.__pwned = true',
          html: '<script>window.__pwned = true</script><img id="safe-img" src="https://img.test/x.png" onerror="window.__pwned = true"><a id="bad-link" href="javascript:alert(1)">x</a><b id="safe">ok</b>',
        },
      ],
    };
    handshake([assignment('e1', 'k1', { body })]);
    stopBody = startVariantBodyApply(store);

    expect(
      (window as unknown as Record<string, unknown>).__pwned,
    ).toBeUndefined();
    expect(document.querySelector('script')).toBeNull();
    expect(document.getElementById('safe-img')).not.toBeNull();
    expect(document.getElementById('safe-img')!.hasAttribute('onerror')).toBe(
      false,
    );
    expect(document.getElementById('bad-link')!.hasAttribute('href')).toBe(
      false,
    );
    expect(document.getElementById('safe')?.textContent).toBe('ok');

    // Stored/refreshed body during the same page view goes through the same sanitizer.
    const storedBody = {
      ...insertionBody(
        '<script>window.__pwned = true</script><img id="stored-safe" src="https://img.test/y.png" onerror="window.__pwned = true">',
      ),
      js: 'window.__pwned = true',
    };
    applyState(
      store,
      {
        ts: 11,
        assignments: [assignment('e1', 'k1', { body: storedBody as never })],
      },
      NOW,
    );
    expect(
      (window as unknown as Record<string, unknown>).__pwned,
    ).toBeUndefined();
    expect(document.querySelector('script')).toBeNull();
    expect(document.getElementById('stored-safe')).not.toBeNull();
    expect(
      document.getElementById('stored-safe')!.hasAttribute('onerror'),
    ).toBe(false);
  });

  it('drops non-object and over-cap bodies defensively; arm stays control-like', async () => {
    handshake([
      assignment('e1', 'k1', { body: 'not-an-object' as never }),
      assignment('e2', 'k2', {
        body: {
          changes: [{ type: 'insert', html: 'x'.repeat(64 * 1024 + 10) }],
        },
      }),
    ]);
    reconcile(store);

    expect(store.get('assignments')?.e1?.body).toBeUndefined();
    expect(store.get('assignments')?.e2?.body).toBeUndefined();
    expect(store.get('variantBodies')?.e1?.body).toBeNull();
    expect(store.get('variantBodies')?.e2?.body).toBeNull();
    expect(await readVariantBody(store, 'e1', 'fb')).toBe('fb');
    expect(await readVariantBody(store, 'e2', 'fb')).toBe('fb');
  });

  it('fall-through to a different variant key resolves to control without a body', async () => {
    pageWithParent();
    const payload: DomainPayload = {
      v: 1,
      sourceId: 's',
      orgTimezone: 'UTC',
      generatedAt: 'g',
      experiences: [
        {
          id: 'e1',
          type: 'personalization',
          priority: null,
          exclusionGroup: null,
          segmentId: -1,
          device: 'all',
          dateRange: null,
          timeWindow: null,
          urlConditions: [],
          display: 'always',
          variants: [
            {
              id: 'v-k1',
              key: 'k1',
              split: 100,
              segmentId: -1,
              device: 'all',
              timeWindow: null,
              urlConditions: ['/only-here$'],
              priority: 1,
            },
            {
              id: 'v-k2',
              key: 'k2',
              split: 100,
              segmentId: -1,
              device: 'all',
              timeWindow: null,
              urlConditions: [],
              priority: 2,
            },
          ],
          control: { split: 0 },
        } as PayloadExperience,
      ],
    };
    window.history.replaceState({}, '', '/elsewhere');
    setRuntimePayload(store, payload);
    handshake([
      assignment('e1', 'k1', {
        body: insertionBody('<b id="should-not-apply">x</b>'),
      }),
    ]);
    stopBody = startVariantBodyApply(store);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(store.get('arms')?.e1).toBeUndefined();
    expect(store.get('variantBodies')?.e1).toMatchObject({
      variantKey: null,
      variantId: null,
      control: true,
      body: null,
    });
    expect(document.getElementById('should-not-apply')).toBeNull();
    expect(applyVariantNow(store, 'e1')).toBe('control');
    expect(exposures).toHaveLength(0);
  });

  it('fall-through resolves to control for code blocks too (no fall-through arm exposure)', () => {
    const payload: DomainPayload = {
      v: 1,
      sourceId: 's',
      orgTimezone: 'UTC',
      generatedAt: 'g',
      experiences: [
        {
          id: 'e1',
          type: 'personalization',
          priority: null,
          exclusionGroup: null,
          segmentId: -1,
          device: 'all',
          dateRange: null,
          timeWindow: null,
          urlConditions: [],
          display: 'always',
          variants: [
            {
              id: 'v-k1',
              key: 'k1',
              split: 100,
              segmentId: -1,
              device: 'all',
              timeWindow: null,
              urlConditions: ['/only-here$'],
              priority: 1,
            },
            {
              id: 'v-k2',
              key: 'k2',
              split: 100,
              segmentId: -1,
              device: 'all',
              timeWindow: null,
              urlConditions: [],
              priority: 2,
            },
          ],
          control: { split: 0 },
        } as PayloadExperience,
      ],
    };
    window.history.replaceState({}, '', '/elsewhere');
    setRuntimePayload(store, payload);
    const controlBlock = vi.fn();
    const k2Block = vi.fn();
    variant('e1', { control: controlBlock, k2: k2Block });
    stopBody = startRelease(store);
    handshake([
      assignment('e1', 'k1', {
        body: insertionBody('<b id="should-not-apply">x</b>'),
      }),
    ]);
    expect(store.get('answers')?.e1?.variantKey).toBeNull();
    expect(controlBlock).toHaveBeenCalledTimes(1);
    expect(k2Block).not.toHaveBeenCalled();
    expect(document.getElementById('should-not-apply')).toBeNull();
    expect(exposures).toHaveLength(0);
  });

  it('a registered code block owns the experience: body stays readable, DOM apply is off, and registration tears down an applied body', async () => {
    pageWithParent();
    const body = insertionBody('<b id="one">one</b>');
    handshake([assignment('e1', 'k1', { body, selectorName: 'hero' })]);
    stopBody = startVariantBodyApply(store);
    expect(document.getElementById('one')?.textContent).toBe('one');
    expect(exposures).toHaveLength(1);

    variant('e1', 'k1', vi.fn());
    expect(document.getElementById('one')).toBeNull();
    expect(await readVariantBody(store, 'hero', 'fb')).toEqual(body);
    expect(applyVariantNow(store, 'e1')).toBe('unavailable');
    expect(exposures).toHaveLength(1);

    const nextBody = insertionBody('<b id="two">two</b>');
    applyState(
      store,
      {
        ts: 30,
        assignments: [
          assignment('e1', 'k1', { body: nextBody, selectorName: 'hero' }),
        ],
      },
      NOW,
    );
    expect(document.getElementById('two')).toBeNull();
    expect(await readVariantBody(store, 'hero', 'fb')).toEqual(nextBody);
  });

  it('registerVariant and <intempt-variant> presence own rendering until removed', () => {
    pageWithParent();
    const body = insertionBody('<b id="one">one</b>');
    registerVariant('e1', 'k1', async () => ({}));
    handshake([assignment('e1', 'k1', { body })]);
    stopBody = startVariantBodyApply(store);
    expect(document.getElementById('one')).toBeNull();
    expect(applyVariantNow(store, 'e1')).toBe('unavailable');

    clearVariantRegistry();
    expect(document.getElementById('one')?.textContent).toBe('one');

    const unmark = markPresent('e1');
    expect(document.getElementById('one')).toBeNull();
    unmark();
    expect(document.getElementById('one')?.textContent).toBe('one');
  });

  it('applies overlapping bodies in answerOrder and cleans up/reapplies without clobbering', () => {
    document.body.innerHTML =
      '<div id="target" ptr-target="true" style="color: black"></div>';
    const styleBody = (color: string) => ({
      changes: [
        {
          type: 'style',
          iwePtrId: 'ptr-target',
          attributes: { style: `color: ${color}` },
        },
      ],
    });
    const experience = (id: string, priority: number): PayloadExperience =>
      ({
        id,
        type: 'personalization',
        priority,
        exclusionGroup: null,
        segmentId: -1,
        device: 'all',
        dateRange: null,
        timeWindow: null,
        urlConditions: [],
        display: 'always',
        variants: [
          {
            id: `v-${id}`,
            key: `k${id}`,
            split: 100,
            segmentId: -1,
            device: 'all',
            timeWindow: null,
            urlConditions: [],
            priority: 1,
          },
        ],
        control: { split: 0 },
      }) as PayloadExperience;
    setRuntimePayload(store, {
      v: 1,
      sourceId: 's',
      orgTimezone: 'UTC',
      generatedAt: 'g',
      experiences: [experience('2', 1), experience('1', 2)],
    });
    handshake([
      assignment('2', 'k2', { body: styleBody('green') }),
      assignment('1', 'k1', { body: styleBody('blue') }),
    ]);
    stopBody = startVariantBodyApply(store);
    const target = document.getElementById('target')!;
    expect(store.get('answerOrder')).toEqual(['2', '1']);
    // Priority order: '2' green then '1' blue (numeric key order would end on green).
    expect(target.getAttribute('style')).toBe('color: blue');

    applyState(
      store,
      {
        ts: 10,
        assignments: [
          assignment('2', 'k2', { body: styleBody('red') }),
          assignment('1', 'k1', { body: styleBody('blue') }),
        ],
      },
      NOW,
    );
    expect(target.getAttribute('style')).toBe('color: blue');

    applyState(
      store,
      {
        ts: 11,
        assignments: [assignment('2', 'k2', { body: styleBody('red') })],
      },
      NOW,
    );
    expect(target.getAttribute('style')).toBe('color: red');

    applyState(store, { ts: 12, assignments: [] }, NOW);
    expect(target.getAttribute('style')).toBe('color: black');
  });

  it('a product-free push with productScoped keeps the handshake body for the same arm', () => {
    pageWithParent();
    handshake([
      assignment('e1', 'k1', {
        body: insertionBody('<b id="product-body">product</b>'),
        productScoped: true,
      }),
    ]);
    stopBody = startVariantBodyApply(store);
    expect(document.getElementById('product-body')?.textContent).toBe(
      'product',
    );
    expect(productBodyFor('e1', store.get('assignments')?.e1)).toEqual(
      insertionBody('<b id="product-body">product</b>'),
    );

    applyState(
      store,
      {
        ts: 20,
        assignments: [
          assignment('e1', 'k1', {
            body: insertionBody('<b id="product-free">free</b>'),
            productScoped: true,
          }),
        ],
      },
      NOW,
    );
    // Handshake product body is preserved; the product-free push body is ignored.
    expect(document.getElementById('product-body')?.textContent).toBe(
      'product',
    );
    expect(document.getElementById('product-free')).toBeNull();
    expect(productBodyFor('e1', store.get('assignments')?.e1)).toEqual(
      insertionBody('<b id="product-body">product</b>'),
    );

    // A product-scoped push to a new arm does not apply the product-free body; it waits for the
    // page's own handshake and tears the old body down live.
    applyState(
      store,
      {
        ts: 21,
        assignments: [
          assignment('e1', 'k2', {
            body: insertionBody('<b id="next-free">next</b>'),
            productScoped: true,
          }),
        ],
      },
      NOW,
    );
    expect(document.getElementById('product-body')).toBeNull();
    expect(document.getElementById('next-free')).toBeNull();
    expect(store.get('variantBodies')?.e1?.body).toBeNull();
  });

  it('a productScoped body is kept off the shared store but still read and applied in this tab', async () => {
    pageWithParent();
    const body = insertionBody('<b id="product-body">product</b>');
    handshake([
      assignment('e1', 'k1', {
        body,
        selectorName: 'hero',
        productScoped: true,
      }),
    ]);
    reconcile(store);

    expect(store.get('assignments')?.e1?.body).toBeUndefined();
    expect(store.get('variantBodies')?.e1?.body).toBeNull();
    expect(await readVariantBody(store, 'e1')).toEqual(body);
    expect(applyVariantNow(store, 'e1')).toBe('applied');
    expect(document.getElementById('product-body')?.textContent).toBe(
      'product',
    );
  });

  it('a product-scoped preview of an arm other than the served one shows no body', async () => {
    pageWithParent();
    handshake([
      assignment('e1', 'k1', {
        body: insertionBody('<b id="product-body">product</b>'),
        selectorName: 'hero',
        productScoped: true,
      }),
    ]);
    window.__intemptPreview = { experienceId: 'e1', variantKey: 'k2' };
    try {
      reconcile(store);
      expect(await readVariantBody(store, 'e1', 'fallback')).toBe('fallback');
      expect(applyVariantNow(store, 'e1')).toBe('unavailable');
      expect(document.getElementById('product-body')).toBeNull();
      expect(exposures).toHaveLength(0);
    } finally {
      delete window.__intemptPreview;
    }
  });

  it('enforces the total body cap across one assignment set', () => {
    const big = { text: 'x'.repeat(60 * 1024) };
    const assignments = Array.from({ length: 9 }, (_, i) =>
      assignment(`e${i}`, `k${i}`, { body: big }),
    );
    handshake(assignments);
    const raw = store.get('assignments') ?? {};
    expect(raw.e0?.body).toEqual(big);
    expect(raw.e8?.body).toBeUndefined();
    expect(store.get('variantBodies')?.e8?.body).toBeNull();
  });

  it('applyVariantNow returns applied/control/unavailable and cleanups on control', () => {
    pageWithParent();
    handshake([
      assignment('e1', 'k1', {
        body: insertionBody('<b id="one">one</b>'),
        selectorName: 'hero',
      }),
      assignment('e2', null, { selectorName: 'other' }),
    ]);
    reconcile(store);
    expect(applyVariantNow(store, 'hero')).toBe('applied');
    expect(document.getElementById('one')).not.toBeNull();
    expect(applyVariantNow(store, 'other')).toBe('control');
    expect(applyVariantNow(store, 'missing')).toBe('unavailable');
    expect(exposures).toHaveLength(1);

    handshake([assignment('e1', null, { selectorName: 'hero' })]);
    reconcile(store);
    expect(applyVariantNow(store, 'hero')).toBe('control');
    expect(document.getElementById('one')).toBeNull();
  });
});
