import { readPageScriptNonce } from '../shared/cspNonce.ts';
import { createLogger } from '../shared/logger/logger.ts';
import { browserDeps, isSourceConfig, runLauncher } from './launcher.ts';

const KEY = '__intemptSource';
const holder = window as unknown as Record<string, unknown>;
const cfg = holder[KEY];
delete holder[KEY];

// The nonce is only readable while this bundle evaluates (`document.currentScript`).
const nonce = readPageScriptNonce();

if (isSourceConfig(cfg)) {
  runLauncher(cfg, browserDeps(nonce));
} else {
  createLogger('Launcher').warn(
    'window.__intemptSource missing or not v1; launcher stands down',
  );
}
