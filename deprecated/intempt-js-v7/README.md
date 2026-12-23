# Intempt JS SDK v7 (deprecated)

The v7 browser SDK, kept only for customers still loading it.

- Served at: `https://cdn.intempt.com/v1/intempt.min.js` (staging: the staging CDN, same path).
- Critical fixes only. Feature work goes to the current SDK, not here.
- Source: commit `c18d3f75706a6af6440b00a49599935de5e87475`, imported unchanged, then cut down to tracking (INT-9178). Flags and experiences are removed; `variation()` and the other flag methods return their defaults and send nothing.

## Build

```sh
npm ci
npm run typecheck
npm run test:unit
npm run build        # dist/intempt.min.js (production)
npm run build:staging
node scripts/checkReservedWords.js
node scripts/scanBundleSecrets.js
```

## Publish

Manual only: the `Deprecated SDK (v7 CDN bundle)` workflow (`.github/workflows/deprecated-sdk.yml`), run with `workflow_dispatch` on `main` (production) or `staging`. It uploads `v1/intempt.min.js` and its manifest, then invalidates those two keys only.

## Retirement

Delete this folder and the workflow once no customer loads `v1/intempt.min.js`.
