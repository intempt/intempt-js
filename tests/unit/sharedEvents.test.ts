import { describe, expect, it, vi } from 'vitest';
import {
  EXPOSURE_EVENT,
  VARIANT_EVENT,
  dispatchExposure,
  dispatchVariant,
  listen,
  type ExposureDetail,
  type VariantDetail,
} from '../../src/modification/shared/events.ts';

describe('C-6.2 events', () => {
  it('dispatchExposure carries contract 1 and the given fields', () => {
    const cb = vi.fn();
    const off = listen<ExposureDetail>(EXPOSURE_EVENT, cb);
    dispatchExposure({
      experienceId: 'e1',
      variantKey: 'k1',
      variantId: 'v1',
      source: 'block',
    });
    off();
    expect(cb).toHaveBeenCalledWith({
      contract: 1,
      experienceId: 'e1',
      variantKey: 'k1',
      variantId: 'v1',
      source: 'block',
    });
  });

  it('a control exposure has a null variantKey and no variantId', () => {
    const cb = vi.fn();
    const off = listen<ExposureDetail>(EXPOSURE_EVENT, cb);
    dispatchExposure({ experienceId: 'e1', variantKey: null, source: 'block' });
    off();
    expect(cb.mock.calls[0][0].variantKey).toBeNull();
    expect('variantId' in cb.mock.calls[0][0]).toBe(false);
  });

  it('dispatchVariant uses its own event name', () => {
    const exposure = vi.fn();
    const variant = vi.fn();
    const a = listen<ExposureDetail>(EXPOSURE_EVENT, exposure);
    const b = listen<VariantDetail>(VARIANT_EVENT, variant);
    dispatchVariant({ experienceId: 'e1', variantKey: 'k' });
    a();
    b();
    expect(exposure).not.toHaveBeenCalled();
    expect(variant).toHaveBeenCalledWith({
      contract: 1,
      experienceId: 'e1',
      variantKey: 'k',
    });
  });

  it('ignores a detail with another contract number', () => {
    const cb = vi.fn();
    const off = listen<ExposureDetail>(EXPOSURE_EVENT, cb);
    document.dispatchEvent(
      new CustomEvent(EXPOSURE_EVENT, { detail: { contract: 2 } }),
    );
    document.dispatchEvent(new CustomEvent(EXPOSURE_EVENT));
    off();
    expect(cb).not.toHaveBeenCalled();
  });

  it('stops delivering after unsubscribe', () => {
    const cb = vi.fn();
    listen<VariantDetail>(VARIANT_EVENT, cb)();
    dispatchVariant({ experienceId: 'e1', variantKey: null });
    expect(cb).not.toHaveBeenCalled();
  });

  it('keeps the contract event names', () => {
    expect(EXPOSURE_EVENT).toBe('intempt:exposure');
    expect(VARIANT_EVENT).toBe('intempt:variant');
  });

  it('dispatches a bubbling, cancelable event', () => {
    let seen: Event | null = null;
    const grab = (e: Event) => (seen = e);
    document.addEventListener(VARIANT_EVENT, grab);
    dispatchVariant({ experienceId: 'e1', variantKey: 'k' });
    document.removeEventListener(VARIANT_EVENT, grab);
    expect(seen).not.toBeNull();
    expect((seen as unknown as Event).bubbles).toBe(true);
    expect((seen as unknown as Event).cancelable).toBe(true);
  });

  it('is a no-op without a document (server render)', () => {
    vi.stubGlobal('document', undefined);
    try {
      expect(() =>
        dispatchVariant({ experienceId: 'e1', variantKey: null }),
      ).not.toThrow();
      const off = listen<VariantDetail>(VARIANT_EVENT, vi.fn());
      expect(typeof off).toBe('function');
      expect(() => off()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
