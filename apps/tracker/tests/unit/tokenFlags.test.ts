import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntemptJs } from '../../src/intemptJs/intemptJs.ts';
import { createStore } from '../../src/modification/shared/store.ts';
import {
  EXPOSURE_EVENT,
  listen,
} from '../../src/modification/shared/events.ts';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import {
  applyFlags,
  applyHandshake,
} from '../../src/modification/assignments.ts';
import { startSession } from '../../src/modification/stream.ts';
import { applyPayloadMetadata } from '../../src/modification/targetingRuntime.ts';
import { EnvConfig } from '../../src/shared/envConfig.ts';
import { init } from '../../src/entries/choose.ts';
import { claimTrackerRole } from '../../src/entries/tracker.ts';

// jsdom's origin is localhost, which the tracker now refuses (plan 111); localhostGuard.test.ts covers it.
vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));

const SHORT = 'abcdefghjkmnpqrstvwxyz01';
const served = (value: unknown, valueType: string) => ({
  value,
  valueType,
  variationId: 7,
  variant: 'on',
});

interface FakeSocket {
  readyState: number;
  onopen: ((e: Event) => void) | null;
  onmessage: ((e: MessageEvent) => void) | null;
  onclose: ((e: CloseEvent) => void) | null;
  onerror: ((e: Event) => void) | null;
  send(d: string): void;
  close(): void;
  open(): void;
  emit(data: unknown): void;
}

function fakeSocket(): FakeSocket {
  return {
    readyState: 0,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send() {},
    close() {},
    open() {
      this.readyState = 1;
      this.onopen?.(new Event('open'));
    },
    emit(data: unknown) {
      this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
    },
  };
}

describe('flags in the store (C-5.2 / C-5.3 flags map)', () => {
  it('the handshake `flags` map replaces the stored set; absent means none', () => {
    const store = createStore();
    const base = { token: 't', expiresAt: 'x', segments: [], assignments: [] };
    applyHandshake(store, {
      ...base,
      flags: { a: served(true, 'boolean') },
    } as never);
    expect(store.get('flags')).toEqual({ a: served(true, 'boolean') });
    applyHandshake(store, base as never);
    expect(store.get('flags')).toEqual({});
  });

  it('a stream `flags` event replaces the full set', async () => {
    const store = createStore();
    store.set('ids', { profileId: 'p', sessionId: 's' });
    const sockets: FakeSocket[] = [];
    const f = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            token: 'sess',
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            segments: [],
            assignments: [],
            stream: {
              url: 'wss://api.test/v1/connection/websocket',
              token: 'jwt-1',
            },
          }),
        ),
    );
    const session = startSession({
      api: 'https://api.test',
      clientToken: SHORT,
      store,
      fetchImpl: f as unknown as typeof fetch,
      now: () => 100,
      random: () => 0.5,
      makeSocket: () => {
        const s = fakeSocket();
        sockets.push(s);
        return s;
      },
      setTimer: () => 0,
      clearTimer: () => {},
    });
    try {
      await vi.waitFor(() => {
        expect(sockets).toHaveLength(1);
      });
      applyFlags(store, { old: served(1, 'number') });
      const sock = sockets[0]!;
      sock.open();
      sock.emit({ id: 1, connect: {} });
      sock.emit({
        push: {
          channel: 'sdk:7:p',
          pub: {
            data: {
              type: 'state',
              payload: { ts: 1, flags: { b: served('x', 'string') } },
            },
          },
        },
      });
      expect(store.get('flags')).toEqual({ b: served('x', 'string') });
    } finally {
      session.stop();
    }
  });
});

describe('config file flags[] (C-35.4)', () => {
  beforeEach(() => {
    EnvConfig.initFromValues({
      VITE_CDN_LINK: 'https://cdn.example.com/v1/x.js',
    });
    delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
    resetSharedStore();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    document.head.innerHTML = '';
    resetSharedStore();
  });

  it('modification init stores the flag keys and valueTypes, nothing else', async () => {
    claimTrackerRole();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              v: 1,
              sourceId: 's',
              orgTimezone: 'UTC',
              generatedAt: 'g',
              experiences: [],
              flags: [
                { kind: 'flag', key: 'new-nav', valueType: 'boolean' },
                { kind: 'flag', key: 'limit', valueType: 'number' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    await init({ token: SHORT });
    expect(getSharedStore().get('flagDefs')).toEqual({
      'new-nav': 'boolean',
      limit: 'number',
    });
  });
});

describe('token-path flag API', () => {
  const make = () => {
    const sdk = new IntemptJs({
      token: SHORT,
      shopify: false,
      magento: false,
    });
    return sdk;
  };
  beforeEach(() => {
    resetSharedStore();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetSharedStore();
  });

  it('reports the first read of a served flag as one flag exposure (plan.md item 95)', async () => {
    const seen: unknown[] = [];
    const off = listen(EXPOSURE_EVENT, (d) => seen.push(d));
    const store = getSharedStore();
    store.set('flagDefs', { 'new-nav': 'boolean' });
    applyFlags(store, { 'new-nav': served(true, 'boolean') });
    const sdk = make();
    await sdk.boolVariation('new-nav', false);
    await sdk.boolVariation('new-nav', false);
    off();
    expect(seen).toEqual([
      { contract: 1, kind: 'flag', flagKey: 'new-nav', variationId: 7 },
    ]);
  });

  it('changed variationId exposes again, once per variation', async () => {
    const seen: unknown[] = [];
    const off = listen<{ contract: number; variationId: number }>(
      EXPOSURE_EVENT,
      (d) => seen.push(d.variationId),
    );
    const store = getSharedStore();
    store.set('flagDefs', { 'new-nav': 'boolean' });
    const sdk = make();
    for (const variationId of [7, 8, 7]) {
      applyFlags(store, {
        'new-nav': { ...served(true, 'boolean'), variationId },
      });
      await sdk.boolVariation('new-nav', false);
    }
    off();
    expect(seen).toEqual([7, 8]);
  });

  it('reports nothing for an unserved flag or when exposure is disabled', async () => {
    const seen: unknown[] = [];
    const off = listen(EXPOSURE_EVENT, (d) => seen.push(d));
    const store = getSharedStore();
    store.set('flagDefs', { a: 'boolean', b: 'boolean' });
    applyFlags(store, { b: served(true, 'boolean') });
    const sdk = make();
    await sdk.boolVariation('a', false);
    await sdk.boolVariation('b', undefined, false, { disableExposure: true });
    off();
    expect(seen).toEqual([]);
  });

  it('returns the server value for a known key', async () => {
    const store = getSharedStore();
    store.set('flagDefs', { 'new-nav': 'boolean' });
    applyFlags(store, { 'new-nav': served(true, 'boolean') });
    const sdk = make();
    expect(await sdk.boolVariation('new-nav', false)).toBe(true);
    const d = await sdk.variationDetail('new-nav', false);
    expect(d).toMatchObject({
      value: true,
      reason: 'targeted',
      variationId: 7,
      valueType: 'boolean',
    });
  });

  it('returns the server value for a flag declared only in the payload flags list', async () => {
    const store = getSharedStore();
    applyPayloadMetadata(store, {
      v: 1,
      sourceId: 's',
      orgTimezone: 'UTC',
      generatedAt: 'g',
      experiences: [],
      flags: [{ kind: 'flag', key: 'new-nav', valueType: 'boolean' }],
    });
    applyFlags(store, { 'new-nav': served(true, 'boolean') });
    const sdk = make();
    const d = await sdk.variationDetail('new-nav', false);
    expect(d).toMatchObject({ value: true, reason: 'targeted' });
    expect({ ...(await sdk.allFlags()) }).toEqual({ 'new-nav': true });
  });

  it('a key in the file with no server value yet returns the caller default', async () => {
    const store = getSharedStore();
    store.set('flagDefs', { limit: 'number' });
    applyFlags(store, {});
    const d = await make().variationDetail('limit', 5);
    expect(d).toMatchObject({ value: 5, reason: 'off' });
  });

  it('an unknown key returns the default with FLAG_NOT_FOUND', async () => {
    applyFlags(getSharedStore(), {});
    const d = await make().variationDetail('nope', 'dflt');
    expect(d).toMatchObject({
      value: 'dflt',
      reason: 'error',
      errorCode: 'FLAG_NOT_FOUND',
    });
  });

  it('validates against valueType: a wrong-typed server value answers the default', async () => {
    const store = getSharedStore();
    store.set('flagDefs', { limit: 'number' });
    applyFlags(store, { limit: served('lots', 'number') });
    const d = await make().variationDetail('limit', 5);
    expect(d).toMatchObject({
      value: 5,
      reason: 'error',
      errorCode: 'TYPE_MISMATCH',
    });
  });

  it('coerces the string form of a boolean or number the file declares', async () => {
    const store = getSharedStore();
    store.set('flagDefs', { on: 'boolean', n: 'number' });
    applyFlags(store, {
      on: served('true', 'boolean'),
      n: served('12', 'number'),
    });
    const sdk = make();
    expect(await sdk.boolVariation('on', false)).toBe(true);
    expect(await sdk.numberVariation('n', 0)).toBe(12);
  });

  it('allFlags lists the served values; no flags or choose-web request is made', async () => {
    const store = getSharedStore();
    applyFlags(store, { a: served(true, 'boolean') });
    const sdk = make();
    expect({ ...(await sdk.allFlags()) }).toEqual({ a: true });
    await new Promise((r) => setTimeout(r, 50));
    const f = fetch as unknown as ReturnType<typeof vi.fn>;
    expect(
      f.mock.calls.filter((c) => /flags|choose-web/.test(String(c[0]))),
    ).toEqual([]);
  });
});

describe('variant body public API (row 61)', () => {
  const make = () =>
    new IntemptJs({ token: SHORT, shopify: false, magento: false });

  beforeEach(() => {
    resetSharedStore();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
    document.body.innerHTML = '<div id="host" ptr-host="true"></div>';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
    resetSharedStore();
  });

  it('experienceBody reads the rendered object by selector name and applyVariant applies it live', async () => {
    const store = getSharedStore();
    const body = {
      changes: [
        {
          type: 'insert',
          parent: { iwePtrId: 'ptr-host' },
          html: '<b id="applied">body</b>',
        },
      ],
    };
    store.set('variantBodies', {
      e1: {
        body,
        variantKey: 'k1',
        variantId: 'v1',
        control: false,
        selectorName: 'hero',
        productScoped: false,
        at: 1,
      },
    });
    const sdk = make();
    expect(await sdk.experienceBody('hero', null)).toEqual(body);
    expect(await sdk.experienceBody('missing', 'fallback')).toBe('fallback');
    expect(await sdk.applyVariant('hero')).toBe('applied');
    expect(document.getElementById('applied')?.textContent).toBe('body');
  });

  it('a non-DOM object body is readable but not a DOM apply', async () => {
    const store = getSharedStore();
    store.set('variantBodies', {
      e1: {
        body: { name: 'Maya' },
        variantKey: 'k1',
        variantId: 'v1',
        control: false,
        selectorName: 'hero',
        productScoped: false,
        at: 1,
      },
    });
    const sdk = make();
    expect(await sdk.experienceBody('hero', null)).toEqual({ name: 'Maya' });
    expect(await sdk.applyVariant('hero')).toBe('unavailable');
  });
});
