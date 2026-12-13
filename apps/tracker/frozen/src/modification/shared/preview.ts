/** contracts.md C-6.5: forced-variant preview and device override for Studio. */
export interface PreviewRequest {
  experienceId: string;
  variantKey: string;
  device?: 'mobile' | 'desktop';
}

declare global {
  interface Window {
    __intemptPreview?: Partial<PreviewRequest>;
  }
}

const isDevice = (v: unknown): v is 'mobile' | 'desktop' =>
  v === 'mobile' || v === 'desktop';

/**
 * Window global wins over the query string. A preview without an experience and
 * key is a device-only override, so `variantKey` may be empty while `device` is set.
 */
export function readPreview(): PreviewRequest | null {
  if (typeof window === 'undefined') return null;

  const g = window.__intemptPreview;
  if (g && typeof g === 'object') {
    const device = isDevice(g.device) ? g.device : undefined;
    if (g.experienceId && g.variantKey) {
      return { experienceId: g.experienceId, variantKey: g.variantKey, device };
    }
    if (device) return { experienceId: '', variantKey: '', device };
  }

  let params: URLSearchParams;
  try {
    params = new URLSearchParams(window.location.search);
  } catch {
    return null;
  }
  const raw = params.get('intempt_preview');
  const qDevice = params.get('intempt_device');
  const device = isDevice(qDevice) ? qDevice : undefined;
  if (raw) {
    const at = raw.indexOf(':');
    if (at > 0 && at < raw.length - 1) {
      return {
        experienceId: raw.slice(0, at),
        variantKey: raw.slice(at + 1),
        device,
      };
    }
  }
  return device ? { experienceId: '', variantKey: '', device } : null;
}

export function previewDevice(): 'mobile' | 'desktop' | null {
  return readPreview()?.device ?? null;
}

/** True when this experience is being force-rendered: no bucketing, no exposure, no tracking. */
export function isPreviewing(experienceId: string): boolean {
  const p = readPreview();
  return Boolean(p && p.experienceId && p.experienceId === experienceId);
}
