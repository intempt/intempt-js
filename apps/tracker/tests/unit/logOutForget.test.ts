import { describe, expect, it } from 'vitest';
import { ProfileTrackerModule } from '../../src/intemptJs/modules/autoTracker/modules/profileTracker/profileTracker.module.ts';
import {
  getCookie,
  localProfileIdCookie,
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
