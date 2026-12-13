import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A page that blocks cookies: writes are dropped and reads find nothing. Core keeps an in-memory
 * copy of every cookie it writes (`appLocalCookie`), so one page view must keep ONE profileId
 * instead of minting a new one on every read.
 */
async function load() {
  vi.resetModules();
  const { ProfileTrackerModule } =
    await import('../../src/intemptJs/modules/autoTracker/modules/profileTracker/profileTracker.module.ts');
  return ProfileTrackerModule;
}

function blockCookies(): void {
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => '',
    set: () => undefined,
  });
}

function unblockCookies(): void {
  delete (document as unknown as Record<string, unknown>).cookie;
}

beforeEach(() => unblockCookies());
afterEach(() => {
  unblockCookies();
  document.cookie = 'profileId=; Max-Age=0; path=/';
});

describe('profileId when cookies are blocked', () => {
  it('returns the same id on every read within the page', async () => {
    blockCookies();
    const Profile = await load();
    const profile = new Profile();
    const first = profile.getId();
    expect(first).toMatch(/^prof/);
    expect(profile.getId()).toBe(first);
    expect(profile.getId()).toBe(first);
  });

  it('keeps one id across modules of the same page (new instance, same memory)', async () => {
    blockCookies();
    const Profile = await load();
    const a = new Profile().getId();
    expect(new Profile().getId()).toBe(a);
  });

  it('refresh() still mints a new id, and that one is then stable', async () => {
    blockCookies();
    const Profile = await load();
    const profile = new Profile();
    const before = profile.getId();
    const refreshed = profile.refresh().profileId;
    expect(refreshed).not.toBe(before);
    expect(profile.getId()).toBe(refreshed);
  });
});

describe('profileId with working cookies is unchanged', () => {
  it('reads the cookie and keeps it', async () => {
    const Profile = await load();
    const profile = new Profile();
    const id = profile.getId();
    expect(document.cookie).toContain(`profileId=${id}`);
    expect(new Profile().getId()).toBe(id);
  });

  it('prefers a cookie set by another tab over the in-memory copy', async () => {
    const Profile = await load();
    const profile = new Profile();
    profile.getId();
    document.cookie = 'profileId=prof_from_other_tab; path=/';
    expect(profile.getId()).toBe('prof_from_other_tab');
  });
});
