import {
  CHOOSE_CONTRACT_VERSION,
  CHOOSE_GLOBAL,
} from '../modification/hideContract.ts';
import { releaseHeldElements } from '../modification/variantElement.ts';
import { init } from './choose.ts';

// Passive on load: the launcher takes the entry from the global and runs init itself.
(window as unknown as Record<string, unknown>)[CHOOSE_GLOBAL] = {
  version: CHOOSE_CONTRACT_VERSION,
  init,
  release: releaseHeldElements,
};
