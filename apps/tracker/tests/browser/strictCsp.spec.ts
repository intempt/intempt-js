import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { createSdkHarness } from '@intempt/test-utils/browser/fixtures';
import { CDN, HOST, TOKEN } from './fixtures.ts';

// The page allows styles from its own origin only: no 'unsafe-inline' and no nonce, so a
// <style> element the launcher injects would be refused. The hide must come from a constructed sheet.
const STRICT_CSP = "style-src 'self'";
const CHOOSE_URL = 'https://cdn.intempt.com/v1/intempt-js-choose.js';
const SLOT =
  '<intempt-variant experience-id="e1"><span variant="control">C</span><span variant="v1">V</span></intempt-variant>';

const { test, expect } = createSdkHarness({
  host: HOST,
  cdnUrl: CDN,
  ingestBase: 'https://api.intempt.com/v1',
  bundlePath: resolve(process.cwd(), 'dist/intempt-launcher.js'),
  configQuery: '',
  headers: { 'Content-Security-Policy': STRICT_CSP },
  extraRoutes: async (page) => {
    await page.route(CHOOSE_URL, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: readFileSync(
          resolve(process.cwd(), 'dist/intempt-js-choose.js'),
          'utf-8',
        ),
      }),
    );
    // Never answered: the config stays pending, so the slot waits for the 1 s cap.
    await page.route(
      `https://cdn.intempt.com/${TOKEN}/experiences/**`,
      () => {},
    );
  },
  pageHtml: ({ cdnUrl, configQuery }) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>strict CSP</title>
<script src="${cdnUrl}?${configQuery}"></script>
</head><body>${SLOT}</body></html>`,
});

// Computed display: "none" is the stylesheet hide; "inline" is a shown span.
const kidDisplays = (page: Page) =>
  page.$$eval('intempt-variant > *', (els) =>
    els.map((el) => getComputedStyle(el).display),
  );

test('a strict-CSP page holds both children while the config is pending', async ({
  page,
  harness,
}) => {
  await page.goto(HOST, { waitUntil: 'load' });
  expect(await kidDisplays(page)).toEqual(['none', 'none']);
  await expect
    .poll(() => kidDisplays(page), { timeout: 5_000 })
    .toEqual(['inline', 'none']);
  expect(
    harness.pageErrors().filter((e) => /Content Security Policy/i.test(e)),
  ).toEqual([]);
});

test('a strict-CSP page with a choose file that fails shows control only', async ({
  page,
}) => {
  await page.route(CHOOSE_URL, (route) => route.abort());
  await page.goto(HOST, { waitUntil: 'load' });
  await expect
    .poll(() => kidDisplays(page), { timeout: 5_000 })
    .toEqual(['inline', 'none']);
});
