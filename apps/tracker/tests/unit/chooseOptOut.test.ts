import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ROLE_REGISTRY_KEY,
  getSharedStore,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';
import {
  clearStoredConsent,
  persistDoNotTrack,
} from '../../src/shared/consentState.ts';
import { EnvConfig } from '../../src/shared/envConfig.ts';
import { claimTrackerRole } from '../../src/entries/tracker.ts';
import { init } from '../../src/entries/choose.ts';

vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));
vi.mock('../../src/guard/crawlerCheck.ts', () => ({
  isCrawlerPage: () => false,
}));
vi.mock('../../src/modification/stream.ts', () => ({
  startSession: () => ({ stop() {} }),
}));

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const PAYLOAD = {
  v: 1 as const,
  sourceId: 's',
  orgTimezone: 'UTC',
  generatedAt: 'x',
  experiences: [
    {
      id: 'e1',
      type: 'personalization' as const,
      priority: null,
      exclusionGroup: null,
      segmentId: -1,
      device: 'all' as const,
      dateRange: null,
      timeWindow: null,
      urlConditions: [],
      display: 'always' as const,
      variants: [
        {
          id: 'v1',
          key: 'k1',
          split: 100,
          segmentId: -1,
          device: 'all' as const,
          timeWindow: null,
          urlConditions: [],
        },
      ],
      control: { split: 50 },
    },
  ],
};

async function shownWithStoredArm(): Promise<string[]> {
  const store = getSharedStore();
  store.set('ids', { profileId: 'p', sessionId: 's' });
  store.set('answers', { e1: { variantKey: 'k1', at: 1 } });
  document.body.innerHTML =
    '<intempt-variant experience-id="e1"><p variant="control">control</p><p variant="k1">k1</p></intempt-variant>';
  await init({ token: TOKEN, payload: PAYLOAD });
  return Array.from(document.querySelectorAll('p'))
    .filter((p) => !p.hidden)
    .map((p) => p.textContent!);
}

beforeEach(() => {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  localStorage.clear();
  clearStoredConsent();
  EnvConfig.initFromValues({
    VITE_CDN_LINK: 'https://cdn.example.com/v1/intempt.min.js',
  });
  claimTrackerRole();
});

afterEach(() => {
  document.body.innerHTML = '';
  clearStoredConsent();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).intempt;
  delete window.__intemptPreview;
});

describe('choose init and consent (P6)', () => {
  it("an opted-out visitor's stored arm is not rendered", async () => {
    persistDoNotTrack(true);
    expect(await shownWithStoredArm()).toEqual(['control']);
  });

  it.each(['doNotTrack', 'globalPrivacyControl'])(
    'a %s browser signal shows control',
    async (signal) => {
      vi.stubGlobal('navigator', {
        userAgent: navigator.userAgent,
        [signal]: signal === 'doNotTrack' ? '1' : true,
      });
      expect(await shownWithStoredArm()).toEqual(['control']);
    },
  );

  it('a loaded tracker answering opted out shows control', async () => {
    (window as unknown as { intempt: unknown }).intempt = {
      isUserOptIn: () => false,
    };
    expect(await shownWithStoredArm()).toEqual(['control']);
  });

  it('an opted-out browser still previews', async () => {
    persistDoNotTrack(true);
    window.__intemptPreview = { experienceId: 'e1', variantKey: 'k1' };
    expect(await shownWithStoredArm()).toEqual(['k1']);
  });

  it('previewing another experience renders no stored arm', async () => {
    persistDoNotTrack(true);
    window.__intemptPreview = { experienceId: 'e9', variantKey: 'k1' };
    getSharedStore().set('assignments', {
      e1: {
        experienceId: 'e1',
        variantId: 'v1',
        variantKey: 'k1',
        control: false,
        stored: false,
        at: 1,
      },
    });
    expect(await shownWithStoredArm()).toEqual(['control']);
  });

  it('a consenting visitor with no tracker loaded yet still renders', async () => {
    expect(await shownWithStoredArm()).toEqual(['k1']);
  });

  it("a tracker that answers opted in outranks the browser's signal", async () => {
    vi.stubGlobal('navigator', {
      userAgent: navigator.userAgent,
      doNotTrack: '1',
    });
    (window as unknown as { intempt: unknown }).intempt = {
      isUserOptIn: () => true,
    };
    expect(await shownWithStoredArm()).toEqual(['k1']);
  });
});
