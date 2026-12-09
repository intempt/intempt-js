import { readPageScriptNonce } from '../shared/cspNonce.ts';
import { createLogger } from '../shared/logger/logger.ts';
import { browserDeps, readLauncherConfig, runLauncher } from './launcher.ts';

// Both reads need `document.currentScript`, which only exists while this bundle evaluates.
const nonce = readPageScriptNonce();
const cfg = readLauncherConfig();
delete (window as unknown as Record<string, unknown>).__intemptSource;
delete (window as unknown as Record<string, unknown>).__INTEMPT_TOKEN__;

if (cfg) {
  runLauncher(cfg, browserDeps(nonce));
} else {
  createLogger('Launcher').warn(
    'no short source token (window.__INTEMPT_TOKEN__, the script URL or __intemptSource.token); launcher stands down',
  );
}
