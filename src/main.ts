// Import EnvConfig first to ensure it's initialized before other modules
import { EnvConfig } from './shared/envConfig.ts';
import { SDK_VERSION } from './shared/version.ts';
import { SDK } from './loaders/sdkLoader.ts';
import { WEB_EDITOR } from './loaders/webEditorLoader.ts';
import { TrackingGuardManager } from './guard/trackingGuard.manager.ts';
import { shouldBlockTracking } from './guard/trackingGuard.checker.ts';
import {
  createDomainBlockGuard,
  createCrawlerBotBlockGuard,
} from './guard/trackingGuard.conditions.ts';
import { readAllowBotsFlag } from './guard/trackingGuard.flags.ts';
import { claimTrackerRole } from './entries/tracker.ts';
import { startModificationIfLinked } from './entries/launcher.ts';

import { createLogger } from './shared/logger/logger.ts';

const log = createLogger('Intempt');

// Create global guard manager instance
const guardManager = new TrackingGuardManager();

// Register default guards (can be customized)
function setupDefaultGuards() {
  // Block on localhost
  guardManager.register({
    id: 'block-localhost',
    name: 'Block Localhost',
    description: 'Prevent tracking on localhost',
    condition: createDomainBlockGuard(['localhost', '127.0.0.1']),
    enabled: true,
  });

  // Block crawler/bot user agents — unless the host opted out with
  // `?allow_bots=1` on the script URL (see trackingGuard.flags.ts).
  const allowBots = readAllowBotsFlag();
  if (allowBots) {
    // `warn`, not `info`: the production logger drops `info`, and a host that
    // switched off a guard protecting its own visitor counts should be able to
    // see that on the page. One line per load, only while the flag is on.
    log.warn(
      'allow_bots is set — crawler/bot guard disabled; bot traffic will be tracked',
    );
  }
  guardManager.register({
    id: 'block-crawler-bots',
    name: 'Block Crawler/Bot User Agents',
    description: 'Prevent tracking from crawlers, bots, and automated tools',
    condition: createCrawlerBotBlockGuard(),
    enabled: !allowBots,
  });
}

// Initialize guards
setupDefaultGuards();

/**
 * D-21: this is INTERNAL, for inspection and tests — it is NOT a configuration
 * hook, despite what the comment here used to claim.
 *
 * The bootstrap below starts during this module's evaluation and its first `await`
 * resolves in a microtask, i.e. before any subsequent `<script>` on the page can
 * run. So a host page has no window in which to register or disable a guard: by
 * the time it sees `window.__intemptGuardManager`, `shouldBlockTracking` has
 * already decided. Registering afterwards mutates a manager nothing will consult
 * again.
 *
 * It is assigned here, ahead of the bootstrap, rather than at the foot of the file,
 * so it at least exists for the whole of the SDK's own startup.
 *
 * Making it a real hook means giving the bootstrap something to await — a promise
 * the host resolves, or a documented `window.intemptGuards` array read before the
 * check. Both delay every page's first event and are a product decision, not a
 * drive-by; see DEFECTS.md D-21. Until then, treat the name's `__` prefix as
 * meaning what it says.
 */
if (typeof window !== 'undefined') {
  (
    window as Window & { __intemptGuardManager?: TrackingGuardManager }
  ).__intemptGuardManager = guardManager;
}

// Main initialization function
(async () => {
  const qs = new URLSearchParams(location.search);
  const openerOrigin = (qs.get('openerOrigin') || '').replace(/\/+$/, '');
  const channel = qs.get('channel') || '';
  const cameFromOpener = Boolean(openerOrigin && channel);

  log.debug(`environment ${EnvConfig.getEnv()}, version ${SDK_VERSION}`, {
    cameFromOpener,
  });

  // The web editor is an authoring tool, not tracking: it must load even when
  // the guard would block tracking (INT-3767), so it is decided first.
  if (cameFromOpener) {
    WEB_EDITOR.init();
    return;
  }

  // Check guard conditions before initializing
  const blocked = await shouldBlockTracking(guardManager);

  if (blocked) {
    log.info('tracking blocked by guard conditions');
    return; // Exit early, don't initialize SDK
  }

  // Another tracker already owns this page (e.g. the npm package): do not start a second one.
  if (!claimTrackerRole()) {
    log.info('tracker role already owned on this page; launcher stands down');
    return;
  }

  // Guard check passed, proceed with initialization
  SDK.init();
  startModificationIfLinked();
})();
