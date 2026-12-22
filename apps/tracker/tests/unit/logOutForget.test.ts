import { describe, expect, it, vi } from 'vitest';
import { AutoTrackerModule } from '../../src/intemptJs/modules/autoTracker/autoTracker.module.ts';
import { ProfileTrackerModule } from '../../src/intemptJs/modules/autoTracker/modules/profileTracker/profileTracker.module.ts';
import {
  getCookie,
  localProfileIdCookie,
  removeCookie,
} from '../../src/shared/storageHandler.ts';

describe('logOut drops the profile id (P16)', () => {
  it('leaves no cookie or in-memory copy, and the next read mints a new id', () => {
    const profile = new ProfileTrackerModule();
    const before = profile.getId();

    profile.forget();

    expect(getCookie('profileId')).toBeNull();
    expect(localProfileIdCookie()).toBeNull();
    expect(profile.getId()).not.toBe(before);
  });
});

describe('AutoTracker.forgetVisitor (P16)', () => {
  it('flushes what is queued and drops the profile, session and page cookies', () => {
    // The setup clears document.cookie but not the mirror, which would stop the cookie being written.
    removeCookie('profileId');
    const tracker = new AutoTrackerModule(
      { token: 'abcdefghjkmnpqrstvwxyz01', shopify: false, magento: false },
      'https://api.test/v1',
    );
    tracker.touchSession('View Page');
    tracker.getProfileId();
    tracker.getPageId();
    const batcher = (
      tracker as unknown as {
        _transport: { batcher: { flush: () => Promise<unknown> } };
      }
    )._transport.batcher;
    const flush = vi.spyOn(batcher, 'flush').mockResolvedValue(undefined);
    const names = ['profileId', 'intempt_session', 'page_session'];
    expect(names.filter((name) => getCookie(name))).toEqual(names);

    tracker.forgetVisitor();

    expect(flush).toHaveBeenCalled();
    expect(names.filter((name) => getCookie(name))).toEqual([]);
    tracker.dispose();
  });
});
