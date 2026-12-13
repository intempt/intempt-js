import { detectDevice } from '../shared/shared.utils.ts';
import { previewDevice } from './shared/preview.ts';

/**
 * Core's `detectDevice` stays staging's, so the `?intempt_device=` preview override lives here:
 * handshake and exposure must report the device the preview forces, or a mobile preview on a
 * desktop browser would be bucketed as desktop.
 */
export function modificationDevice(): 'mobile' | 'desktop' {
  return previewDevice() ?? detectDevice();
}
