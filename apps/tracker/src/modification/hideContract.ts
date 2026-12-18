// Shared by the eager launcher and the lazy choose file: they ship as two CDN files, so these
// values are the only coupling between them. Keep this module free of imports.

// Spec hide cap for a changing slot (PR-27); LOAD_TIMEOUT_MS stays the loader timeout.
export const HIDE_CAP_MS = 1000;
export const VARIANT_TAG = 'intempt-variant';
export const CHOOSE_CONTRACT_VERSION = 1;
export const CHOOSE_GLOBAL = '__intemptChoose';
export const CHOOSE_FILE = 'intempt-js-choose.js';
// On <html>: set when the launcher released to control before the element was defined, so the
// slots that the late define upgrades stay on control.
export const RELEASED_ATTR = 'data-intempt-released';
