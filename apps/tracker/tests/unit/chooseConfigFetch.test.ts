import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom's origin is localhost, which the tracker refuses (plan 111).
vi.mock('../../src/shared/localhostGuard.ts', () => ({
  isLocalHost: () => false,
}));
vi.mock('../../src/guard/crawlerCheck.ts', () => ({
  isCrawlerPage: () => false,
}));
vi.mock('../../src/modification/stream.ts', () => ({
  startSession: () => ({ stop() {} }),
}));

import { EnvConfig } from '../../src/shared/envConfig.ts';
import { getLoadedPayload, init } from '../../src/entries/choose.ts';
import {
  ROLE_REGISTRY_KEY,
  resetSharedStore,
} from '../../src/modification/shared/store.ts';

const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const CDN_LINK = 'https://cdn.example.com/v1/intempt.min.js';
const CONFIG = {
  v: 1 as const,
  sourceId: 's',
  orgTimezone: 'UTC',
  generatedAt: 'x',
  experiences: [],
};

function reset(): void {
  delete (window as unknown as Record<string, unknown>)[ROLE_REGISTRY_KEY];
  resetSharedStore();
  document.head.innerHTML = '';
}

beforeEach(() => {
  EnvConfig.initFromValues({ VITE_CDN_LINK: CDN_LINK });
  reset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  reset();
});

describe('choose init Content-Type guard (decision 123 D4)', () => {
  it.each([
    ['text/html', 'text/html'],
    ['text/plain default', undefined],
  ])(
    'ignores a 200 config reply with %s Content-Type',
    async (_name, contentType) => {
      const fetchMock = vi.fn(
        async () =>
          new Response(JSON.stringify(CONFIG), {
            status: 200,
            ...(contentType
              ? { headers: { 'content-type': contentType } }
              : {}),
          }),
      );
      vi.stubGlobal('fetch', fetchMock);
      await init({ token: TOKEN });
      expect(getLoadedPayload()).toBeNull();
    },
  );
});
