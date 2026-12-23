import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import {
  isSegmentGated,
  onSegmentGateChange,
  resetSegmentGate,
} from '../../src/modification/shared/segmentGate.ts';
import type { DomainPayload } from '../../src/modification/payload.types.ts';
import { EnvConfig } from '../../src/shared/envConfig.ts';

vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));
vi.mock('../../src/guard/crawlerCheck.ts', () => ({
  isCrawlerPage: () => false,
}));
vi.mock('../../src/modification/variant.ts', () => ({
  variant: vi.fn(),
  startRelease: () => () => {},
}));
vi.mock('../../src/modification/stream.ts', () => ({
  startSession: () => ({ stop() {} }),
}));

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';

function experience(segmentId: number, variantSegmentIds: number[] = []) {
  return {
    id: `e${segmentId}`,
    type: 'web',
    priority: null,
    exclusionGroup: null,
    dateRange: null,
    display: 'always',
    segmentId,
    device: null,
    timeWindow: null,
    urlConditions: [],
    control: { split: 0 },
    variants: variantSegmentIds.map((s, i) => ({
      id: `v${i}`,
      key: `k${i}`,
      segmentId: s,
      device: null,
      timeWindow: null,
      urlConditions: [],
      split: 50,
    })),
  };
}

function payload(experiences: ReturnType<typeof experience>[]): DomainPayload {
  return {
    v: 1,
    sourceId: 's',
    orgTimezone: 'UTC',
    generatedAt: 'x',
    experiences,
  } as unknown as DomainPayload;
}

async function initWith(body: unknown): Promise<void> {
  // A second init on one page is refused while the modification role is held.
  getSharedStore().releaseRole('modification');
  const { init } = await import('../../src/entries/choose.ts');
  await init({ token: TOKEN, payload: body as DomainPayload });
}

beforeEach(() => {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  resetSegmentGate();
  EnvConfig.initFromValues({
    VITE_CDN_LINK: 'https://cdn.example.com/v1/intempt.min.js',
  });
});

describe('choose sets the page segment gate', () => {
  it('is true when an experience is segment-gated', async () => {
    await initWith(payload([experience(7)]));
    expect(isSegmentGated()).toBe(true);
  });

  it('is true when only a variant is segment-gated', async () => {
    await initWith(payload([experience(-1, [-1, 3])]));
    expect(isSegmentGated()).toBe(true);
  });

  it('is true when an experience is gated by segmentIds alone (no segmentId)', async () => {
    const pairOnly = {
      ...experience(-1),
      segmentId: undefined,
      segmentIds: [4, 9],
    } as unknown as ReturnType<typeof experience>;
    await initWith(payload([pairOnly]));
    expect(isSegmentGated()).toBe(true);
  });

  it('a segmentIds pair gates the page when segmentId is -1', async () => {
    const pairOnly = {
      ...experience(-1),
      segmentIds: [4, 9],
    } as unknown as ReturnType<typeof experience>;
    await initWith(payload([pairOnly]));
    expect(isSegmentGated()).toBe(true);
  });

  it('a segmentIds pair on the wire (segmentId omitted) gates the page', async () => {
    const { segmentId: _omitted, ...rest } = experience(-1);
    const pairOnWire = {
      ...rest,
      segmentIds: [4, 9],
    } as unknown as ReturnType<typeof experience>;
    await initWith(payload([pairOnWire]));
    expect(isSegmentGated()).toBe(true);
  });

  it('an empty segmentIds with segmentId -1 stays ungated', async () => {
    await initWith(
      payload([
        {
          ...experience(-1),
          segmentIds: [],
        } as unknown as ReturnType<typeof experience>,
      ]),
    );
    expect(isSegmentGated()).toBe(false);
  });

  it('is false when every segmentId is -1 (all visitors)', async () => {
    await initWith(payload([experience(-1, [-1, -1])]));
    expect(isSegmentGated()).toBe(false);
  });

  it('is cleared when a later ungated payload arrives on the page', async () => {
    await initWith(payload([experience(7)]));
    expect(isSegmentGated()).toBe(true);

    await initWith(payload([experience(-1)]));
    expect(isSegmentGated()).toBe(false);
  });

  it('is cleared when the page has no valid payload (idle)', async () => {
    await initWith(payload([experience(7)]));
    expect(isSegmentGated()).toBe(true);

    await initWith({ v: 2 });
    expect(isSegmentGated()).toBe(false);
  });

  it('notifies tracker listeners on a flip', async () => {
    const seen: boolean[] = [];
    const stop = onSegmentGateChange((gated) => seen.push(gated));

    await initWith(payload([experience(7)]));
    await initWith(payload([experience(-1)]));

    expect(seen).toEqual([true, false]);
    stop();
  });

  it('is page-scoped and never written to storage', async () => {
    await initWith(payload([experience(7)]));
    expect(isSegmentGated()).toBe(true);

    const keys = [...Object.keys(localStorage), ...Object.keys(sessionStorage)];
    expect(keys.some((k) => /segment.?gat/i.test(k))).toBe(false);
  });
});
