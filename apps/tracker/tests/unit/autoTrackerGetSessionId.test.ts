import { describe, expect, it } from 'vitest';
import { AutoTrackerModule } from '../../src/intemptJs/modules/autoTracker/autoTracker.module.ts';

/**
 * `IntemptJs.getIds()` relies on this fallback for the cookie-blocked case: the session cookie is
 * unreadable, so the id comes from core's in-memory copy of it.
 */
function sessionId(cookieId: string, localId: string): string {
  const self = {
    _sessionTrackerModule: { getId: () => cookieId, getLocalId: () => localId },
  };
  return AutoTrackerModule.prototype.getSessionId.call(self);
}

describe('AutoTrackerModule.getSessionId', () => {
  it('prefers the cookie id', () => {
    expect(sessionId('from-cookie', 'from-memory')).toBe('from-cookie');
  });

  it('falls back to the in-memory copy when the cookie is unreadable', () => {
    expect(sessionId('', 'from-memory')).toBe('from-memory');
  });
});
