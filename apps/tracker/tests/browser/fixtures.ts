import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createSdkHarness } from '@intempt/test-utils/browser/fixtures';

/**
 * Tracker configuration for the shared Playwright harness.
 *
 * **Why route interception rather than a dev server.** The launcher bundle finds
 * its source token in its own script URL (`/v1/<token>`, contracts C-7.2b) or
 * `window.__INTEMPT_TOKEN__`. Serving it from `localhost` would mean testing a
 * bundle no customer receives and skipping that resolution path entirely.
 * `page.route()` serves the **production artifact** at the **production URL
 * shape**, offline — the token segment is what makes the launcher start at
 * all (K5 repointed this tier from the legacy `intempt.min.js` bytes to the
 * launcher, whose tokenless legacy URL leaves it standing down).
 *
 * **Why a real https origin rather than `about:blank`.** Storage and cookies are
 * unavailable or opaque on `about:blank`, and storage is what this tier exists
 * to exercise on a second engine.
 *
 * The generic routing/capture logic lives in @intempt/test-utils; this file is
 * the tracker's fixture page, CDN/ingest URLs and pre-init stub.
 */

const HOST = 'https://sdk-browser-tier.example.com';
/** 24 lowercase Crockford chars — a short per-source token (contracts C-7.2b). */
const TOKEN = 'abcdefghjkmnpqrstvwxyz01';
const CDN = `https://cdn.intempt.com/v1/${TOKEN}`;
const INGEST = 'https://api.intempt.com/v1';
const CONFIG_QUERY = '';

/**
 * The pre-init queue stub installed ahead of the SDK tag on `/stub`, which is
 * how the real snippet is deployed: a tiny inline shim records calls in
 * `window.intempt._queue` (and holds the promise for the async `recommendation`)
 * so nothing the page does before the bundle arrives is lost.
 *
 * `defer` on the SDK tag is what makes the window real: without it the bundle
 * executes immediately, nothing is ever queued, and the test would pass while
 * proving nothing.
 */
const STUB_SCRIPT = `<script>
  window.__INTEMPT_TOKEN__ = '${TOKEN}';
  window.intempt = {
    _queue: [],
    _pendingPromises: [],
    track: function () {
      this._queue.push({ method: 'track', args: [].slice.call(arguments) });
    },
    recommendation: function () {
      var self = this;
      this._queue.push({ method: 'recommendation', args: [].slice.call(arguments) });
      return new Promise(function (resolve, reject) {
        self._pendingPromises.push({ resolve: resolve, reject: reject });
      });
    },
  };
  window.__stubSettled = [];
  window.__stubIsStub = true;
  window.intempt.track({ eventTitle: 'Queued before load', data: { via: 'stub' } });
  // Recorded synchronously, at the moment of the call: proof that this call went
  // into the queue rather than straight to a bundle that had already loaded. The
  // test cannot observe that window afterwards — the bundle is served from disk and
  // replaces the stub almost immediately — so the stub has to leave the evidence.
  window.__stubQueueLengthAtCall = window.intempt._queue.length;
  window.intempt
    .recommendation({ id: 'rec-1' })
    .then(function () { window.__stubSettled.push('resolved'); })
    .catch(function () { window.__stubSettled.push('rejected'); });
</script>`;

const EMPTY_INDEX = JSON.stringify({
  v: 1,
  sourceId: 'browser-tier-source',
  orgTimezone: 'UTC',
  generatedAt: '2026-12-16T00:00:00Z',
  experiences: [],
});

const { test, expect, loadSdk } = createSdkHarness({
  host: HOST,
  cdnUrl: CDN,
  ingestBase: INGEST,
  bundlePath: resolve(process.cwd(), 'dist/intempt-launcher.js'),
  configQuery: CONFIG_QUERY,
  stubScript: STUB_SCRIPT,
  // The launcher fetches its config beside the script
  // (`<cdn>/<token>/experiences/index.json`); serve the empty-source index
  // the prod CDN would, instead of letting the catch-all abort it
  // (net::ERR_FAILED page error, K5-R2).
  extraRoutes: async (page) => {
    // The launcher loads the choose file beside itself (`v1/intempt-js-choose.js`); unrouted, the
    // catch-all aborts it and every held slot releases to control.
    await page.route(
      'https://cdn.intempt.com/v1/intempt-js-choose.js',
      (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/javascript',
          body: readFileSync(
            resolve(process.cwd(), 'dist/intempt-js-choose.js'),
            'utf-8',
          ),
        }),
    );
    await page.route(
      `https://cdn.intempt.com/${TOKEN}/experiences/**`,
      (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'access-control-allow-origin': '*' },
          body: EMPTY_INDEX,
        }),
    );
  },
  pageHtml: ({ wantsStub, stubScript, cdnUrl, configQuery }) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SDK browser tier</title>
${wantsStub ? stubScript : ''}
<script ${wantsStub ? 'defer ' : ''}src="${cdnUrl}?${configQuery}"></script>
</head><body>
  <h1>Fixture</h1>
  <a id="cta" class="btn" href="/pricing">Pricing</a>
  <form id="login" action="/login">
    <input name="user" value="ada" />
    <input name="pw" type="password" value="hunter2" />
    <button type="submit">Sign in</button>
  </form>
</body></html>`,
});

export { test, expect, HOST, CDN, TOKEN, loadSdk };
export type { Harness } from '@intempt/test-utils/browser/fixtures';
