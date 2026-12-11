import { createLogger } from '../shared/logger/logger.ts';
import { browserDeps, readLauncherConfig, runLauncher } from './launcher.ts';

// The read needs `document.currentScript`, which only exists while this bundle evaluates.
const cfg = readLauncherConfig();
delete (window as unknown as Record<string, unknown>).__intemptSource;
delete (window as unknown as Record<string, unknown>).__INTEMPT_TOKEN__;

if (cfg) {
  runLauncher(cfg, browserDeps());
} else {
  createLogger('Launcher').warn(
    'no short source token (window.__INTEMPT_TOKEN__, the script URL or __intemptSource.token); launcher stands down',
  );
}
