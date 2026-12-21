import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Stryker runs tests from an instrumented copy under
// apps/tracker/.stryker-tmp/sandbox-<hash>; strip that suffix so tests that
// read repo files (workflows, configs, source) resolve the real checkout.
const INSTRUMENTED_SANDBOX = /[\\/]\.stryker-tmp[\\/]sandbox-[^\\/]+$/;
const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/** Real apps/tracker directory. */
export const TRACKER_ROOT = resolve(THIS_DIR, '../..').replace(
  INSTRUMENTED_SANDBOX,
  '',
);

/** Repository root (apps/tracker's parent). */
export const REPO_ROOT = resolve(TRACKER_ROOT, '../..');
