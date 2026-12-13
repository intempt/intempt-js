import { afterEach, describe, expect, it } from 'vitest';
import { modificationDevice } from '../../src/modification/device.ts';
import {
  isPreviewing,
  previewDevice,
  readPreview,
} from '../../src/modification/shared/preview.ts';

afterEach(() => {
  delete window.__intemptPreview;
  window.history.replaceState({}, '', '/');
});

describe('readPreview', () => {
  it('is null with nothing set', () => {
    expect(readPreview()).toBeNull();
  });

  it('reads the window global', () => {
    window.__intemptPreview = {
      experienceId: 'e1',
      variantKey: 'k1',
      device: 'mobile',
    };
    expect(readPreview()).toEqual({
      experienceId: 'e1',
      variantKey: 'k1',
      device: 'mobile',
    });
  });

  it('reads ?intempt_preview=<exp>:<key> and intempt_device', () => {
    window.history.replaceState(
      {},
      '',
      '/?intempt_preview=e1:k1&intempt_device=mobile',
    );
    expect(readPreview()).toEqual({
      experienceId: 'e1',
      variantKey: 'k1',
      device: 'mobile',
    });
  });

  it('the global wins over the query string', () => {
    window.history.replaceState({}, '', '/?intempt_preview=e2:k2');
    window.__intemptPreview = { experienceId: 'e1', variantKey: 'k1' };
    expect(readPreview()?.experienceId).toBe('e1');
  });

  it('a key containing a colon keeps everything after the first one', () => {
    window.history.replaceState({}, '', '/?intempt_preview=e1:a:b');
    expect(readPreview()?.variantKey).toBe('a:b');
  });

  it.each(['e1', 'e1:', ':k1', ''])(
    'rejects the malformed value "%s"',
    (raw) => {
      window.history.replaceState({}, '', `/?intempt_preview=${raw}`);
      expect(readPreview()).toBeNull();
    },
  );

  it('ignores an unknown device value', () => {
    window.__intemptPreview = {
      experienceId: 'e1',
      variantKey: 'k1',
      device: 'tablet' as never,
    };
    expect(readPreview()?.device).toBeUndefined();
  });

  it('a device alone is a device-only override', () => {
    window.history.replaceState({}, '', '/?intempt_device=mobile');
    expect(readPreview()).toEqual({
      experienceId: '',
      variantKey: '',
      device: 'mobile',
    });
    expect(isPreviewing('e1')).toBe(false);
  });
});

describe('isPreviewing and device override', () => {
  it('only the previewed experience is forced', () => {
    window.__intemptPreview = { experienceId: 'e1', variantKey: 'k1' };
    expect(isPreviewing('e1')).toBe(true);
    expect(isPreviewing('e2')).toBe(false);
  });

  it('modificationDevice honours the preview device over the user agent', () => {
    expect(modificationDevice()).toBe('desktop');
    window.__intemptPreview = { device: 'mobile' };
    expect(previewDevice()).toBe('mobile');
    expect(modificationDevice()).toBe('mobile');
  });
});
