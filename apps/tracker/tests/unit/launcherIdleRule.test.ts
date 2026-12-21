import { describe, expect, it, vi } from 'vitest';
import {
  runLauncher,
  type LauncherConfig,
  type LauncherDeps,
} from '../../src/entries/launcher.ts';
import type {
  DomainPayload,
  PayloadExperience,
} from '../../src/modification/payload.types.ts';

// K1 (INT-8032 T6.2, shape a'): the modification module stays idle when the
// loaded config carries neither experiences, flags nor page patterns, so an
// empty source costs no handshake/SSE session. Flags are experiences served
// through the same flow, so a flag-only source still starts choose; page
// patterns also start choose (they feed product-view tracking) while choose
// opens no session for a payload with no experiences or flags. The tracker
// always starts and the one index fetch always happens; an experience added
// after load starts the module on the next reload/init (no session was opened
// to push through).

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const CFG: LauncherConfig = { token: TOKEN };

const PAYLOAD = {
  v: 1 as const,
  sourceId: '1841503112918048768',
  orgTimezone: 'UTC',
  generatedAt: '2026-12-01T00:00:00Z',
  experiences: [],
};

// The choose entry's init: the per-call mock the assertions below read.
let startChoose = vi.fn(async () => {});
function deps(over: Partial<LauncherDeps> = {}) {
  startChoose = vi.fn(async () => {});
  const d: LauncherDeps = {
    cdnHost: 'https://cdn.example.com/',
    fetchConfig: vi.fn(async () => PAYLOAD),
    startTracker: vi.fn(() => true),
    loadChoose: async () => ({
      version: 1,
      init: startChoose,
      release: () => {},
    }),
    ...over,
  };
  return { d };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

function payloadWith(over: Partial<DomainPayload>): DomainPayload {
  return { ...PAYLOAD, ...over } as DomainPayload;
}

/** URL-aware fetchConfig: index refs vs per-experience files, as the CDN serves them. */
function fetchFor(index: Record<string, unknown>) {
  return vi.fn(async (url: string): Promise<unknown> =>
    String(url).endsWith('/experiences/index.json') ? index : EXPERIENCE_FILE,
  );
}

// The per-experience file the loader assembles into DomainPayload.experiences
// (isPayloadExperience requires id/type/variants on the file itself).
const EXPERIENCE_FILE: PayloadExperience = {
  id: 'e1',
  type: 'web',
  priority: null,
  exclusionGroup: null,
  dateRange: null,
  display: 'always',
  segmentId: -1,
  device: 'all',
  timeWindow: null,
  urlConditions: [],
  variants: [],
  control: { split: 100 },
};

describe('launcher idle rule (K1, INT-8032 T6.2)', () => {
  it('flag-only config (no experiences, flags present) still starts choose', async () => {
    const flagOnly = payloadWith({
      flags: [{ kind: 'flag', key: 'checkout_copy', valueType: 'string' }],
    });
    const { d } = deps({
      fetchConfig: fetchFor({
        v: 1,
        sourceId: PAYLOAD.sourceId,
        orgTimezone: 'UTC',
        generatedAt: PAYLOAD.generatedAt,
        experiences: [],
        flags: flagOnly.flags,
      }),
    });
    runLauncher(CFG, d);
    await settle();
    expect(startChoose).toHaveBeenCalledWith({
      token: TOKEN,
      shopify: false,
      payload: flagOnly,
    });
  });

  it('empty flags array counts as no flags: choose stays idle', async () => {
    const { d } = deps({
      fetchConfig: vi.fn(async () => payloadWith({ flags: [] })),
    });
    runLauncher(CFG, d);
    await settle();
    expect(startChoose).not.toHaveBeenCalled();
  });

  it('a config with experiences still starts choose', async () => {
    const withExperience = payloadWith({ experiences: [EXPERIENCE_FILE] });
    const { d } = deps({
      fetchConfig: fetchFor({
        v: 1,
        sourceId: PAYLOAD.sourceId,
        orgTimezone: 'UTC',
        generatedAt: PAYLOAD.generatedAt,
        experiences: [{ id: 'e1' }],
      }),
    });
    runLauncher(CFG, d);
    await settle();
    expect(startChoose).toHaveBeenCalledWith({
      token: TOKEN,
      shopify: false,
      payload: withExperience,
    });
  });

  it('a config with page patterns but no experiences or flags still starts choose', async () => {
    const pagePatterns = [
      {
        pattern: '^/products/[^/]+$',
        kind: 'product' as const,
        idFrom: 'path:id',
      },
    ];
    const patternsOnly = payloadWith({ pagePatterns });
    const { d } = deps({
      fetchConfig: vi.fn(async () => patternsOnly),
    });
    runLauncher(CFG, d);
    await settle();
    expect(startChoose).toHaveBeenCalledWith({
      token: TOKEN,
      shopify: false,
      payload: patternsOnly,
    });
  });
});
