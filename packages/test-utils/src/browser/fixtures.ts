import { readFileSync, existsSync } from 'node:fs';
import {
  test as base,
  expect,
  type Page,
  type Request,
} from '@playwright/test';

/**
 * Generic Playwright harness for a browser tier that serves a built bundle from
 * the production CDN URL with route interception, captures ingest calls, and
 * aborts anything no fixture handles.
 *
 * **Why route interception rather than a dev server.** The bundle finds its own
 * `<script>` tag by matching its CDN link; serving it from `localhost` would
 * test a bundle no customer receives and skip that detection path. The
 * production artifact is served at the production URL, offline.
 *
 * **Why a real https origin rather than `about:blank`.** localStorage,
 * IndexedDB and cookies are unavailable or opaque on `about:blank`, and storage
 * is precisely what this tier exists to exercise on a second engine.
 *
 * The consumer supplies its own host/CDN/ingest URLs, bundle path, config query,
 * page HTML and (optional) pre-init stub, so this file stays app-agnostic.
 */

export type Harness = {
  /** Every request the page made to ingest, in order, already JSON-parsed. */
  ingested: () => unknown[];
  /**
   * Every URL the SDK requested that no fixture route handles. Must stay empty.
   * Recorded before aborting, so any third-party call is visible regardless of
   * vendor.
   */
  unroutedRequests: () => string[];
  /** Wait until an ingest request whose body mentions `name` has landed. */
  waitForEvent: (name: string) => Promise<void>;
  /** Console errors and page exceptions — a bundle that fails to parse shows here. */
  pageErrors: () => string[];
};

export type SdkHarnessOptions = {
  /** Page origin the fixture HTML is served from (a real https origin). */
  host: string;
  /** Full CDN URL of the bundle the page's script tag points at. */
  cdnUrl: string;
  /** Ingest base URL; requests below it are captured. */
  ingestBase: string;
  /** Built artifact served at `cdnUrl`; usually `<package>/dist/....js`. */
  bundlePath: string;
  /** Query string appended to the CDN URL in the script tag. */
  configQuery: string;
  /** Script injected before the bundle when the `/stub` page is requested. */
  stubScript?: string;
  /** Response headers of the fixture page (e.g. a strict Content-Security-Policy). */
  headers?: Record<string, string>;
  /**
   * Consumer routes (e.g. the CDN config files a launcher fetches beside its
   * script). Registered after the built-ins, so they win for their patterns;
   * anything they do not handle still lands in the catch-all recorder.
   */
  extraRoutes?: (page: Page) => Promise<void>;
  /** Build the fixture page body. */
  pageHtml: (context: {
    wantsStub: boolean;
    stubScript: string;
    cdnUrl: string;
    configQuery: string;
  }) => string;
};

export function createSdkHarness({
  host,
  cdnUrl,
  ingestBase,
  bundlePath,
  configQuery,
  stubScript = '',
  headers = {},
  extraRoutes,
  pageHtml,
}: SdkHarnessOptions) {
  function readBundle(): string {
    if (!existsSync(bundlePath)) {
      throw new Error(
        `${bundlePath} is missing — build the package before running the browser tier. ` +
          `This tier deliberately tests the built artifact, not the source.`,
      );
    }
    return readFileSync(bundlePath, 'utf-8');
  }

  const test = base.extend<{ harness: Harness }>({
    // `auto: true` — routing must be installed for every test in this tier,
    // including ones that never destructure `harness`. Without it a spec that
    // only asks for `page` resolves the fixture host against real DNS.
    harness: [
      async ({ page }, use) => {
        const bundle = readBundle();
        const ingested: unknown[] = [];
        const pageErrors: string[] = [];
        const unroutedRequests: string[] = [];

        page.on('pageerror', (error) => pageErrors.push(String(error)));
        page.on('console', (message) => {
          if (message.type() === 'error') pageErrors.push(message.text());
        });

        // Registered FIRST on purpose: Playwright matches routes in reverse
        // registration order, so the catch-all must go in before the specific
        // handlers or it swallows every request. Recorded before aborting;
        // anything arriving here is a host no fixture serves.
        await page.route('**', (route) => {
          const url = route.request().url();
          if (url.startsWith('http://') || url.startsWith('https://')) {
            unroutedRequests.push(url);
          }
          return route.abort();
        });

        await page.route(`${cdnUrl}*`, (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/javascript',
            headers: { 'access-control-allow-origin': '*' },
            body: bundle,
          }),
        );

        await page.route(`${host}/**`, (route) => {
          const wantsStub = new URL(route.request().url()).pathname.startsWith(
            '/stub',
          );

          return route.fulfill({
            status: 200,
            contentType: 'text/html',
            headers,
            body: pageHtml({ wantsStub, stubScript, cdnUrl, configQuery }),
          });
        });

        await page.route(
          `${ingestBase}/**`,
          async (route, request: Request) => {
            try {
              ingested.push(JSON.parse(request.postData() ?? 'null'));
            } catch {
              ingested.push(request.postData());
            }
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              headers: { 'access-control-allow-origin': '*' },
              body: '{"success":true}',
            });
          },
        );

        if (extraRoutes) await extraRoutes(page);

        await use({
          unroutedRequests: () => unroutedRequests,
          ingested: () => ingested,
          pageErrors: () => pageErrors,
          waitForEvent: async (name: string) => {
            await expect
              .poll(() => JSON.stringify(ingested).includes(name), {
                timeout: 15_000,
                message: `no ingest request mentioning "${name}"`,
              })
              .toBe(true);
          },
        });
      },
      { auto: true },
    ],
  });

  /** Load the fixture page and wait for the SDK to have installed itself. */
  async function loadSdk(page: Page): Promise<void> {
    await page.goto(host, { waitUntil: 'load' });
    await page.waitForFunction(
      () => typeof window.intempt !== 'undefined',
      null,
      {
        timeout: 15_000,
      },
    );
  }

  return { test, expect, loadSdk };
}
