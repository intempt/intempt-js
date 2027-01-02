# Changelog

## 8.2.1 — 2027-01-02

### Fixed

- With PII masking on, an email address written with `%40` (as in a page URL) was not masked. The encoded text in front of it is masked with it (INT-10829).
- With PII masking on, properties and attributes called `name`, `source`, `type` or `action` were never masked (INT-10829).
- With PII masking on and a custom redaction text, a masked attribute in `userAttributes` was sent as that text. Used as the primary attribute, it merged unrelated visitors. Masked attributes are now left out in this setup (INT-10829).
- With PII masking on, `search()` sent email addresses as typed. In catalog search masking now covers email addresses only: phone and card numbers are sent readable, and events keep all patterns (INT-10829).

## 8.2.0 — 2027-01-01

### Added

- `search()` searches the shop's products and returns a Promise. It resolves to `null` without consent and on any failure. The first page of a query is recorded as one Searched event.

### Changed

- A batch of events refused with 503 or 429 is kept and sent again with backoff (1 to 60 s between tries, also when `Retry-After` asks for longer) for up to 1 hour from the first refusal. It was sent once more and then dropped (INT-9298). `onDeliveryFailure` reports such a batch only when it is given up.
- After a network error the wait between tries grows from 1 s to 60 s. It was 5 s each time. These events are still kept without a time limit. A hidden or left page still sends them, and the browser's `online` event sends them at once.

### Fixed

- With PII masking on, a `userId` or `accountId` that is an email address was replaced by `[REDACTED]`, so the person or account lost its id. Both are now sent as given; email addresses in other fields are still masked (INT-10829).
- With PII masking on, a masked `email` or phone attribute in `userAttributes` was sent as the redaction text, which identifies a person, so unrelated visitors were merged into one profile. These attributes are now left out; other masked values are still sent as the redaction text (INT-10829).
- `optOut()` did not reach an open tab when no `storage` event could announce it: another tab with `localStorage` full, or a page on another subdomain. That tab went on tracking, and sent events the server had refused (INT-9298). Each tab now reads the stored choice before it sends. A tab that took over an opt-out this way also takes over a later opt-in; an `optOut()` made in the tab itself stays.
- `optOut()` discards the events that wait in the queue. They were sent on the next flush, also after the opt-out. Events an earlier page left behind are dropped when the visitor is opted out. A `consent()` record is still sent. Nothing is sent while the visitor is opted out, also when clearing the storage failed (INT-9455).
  - **Warning:** a page that calls `optOut()` and then `optIn()` on every load now discards the events an earlier page could not send yet. Call `optOut()` only when the visitor refuses.
- An opt-out or opt-in reaches the other open tabs of the same origin at once, when `localStorage` is available, and a page that comes back from the bfcache. They kept tracking until a reload (INT-9455). The other open tabs follow before their next send, see above.
- The npm typings declare the documented calls they lacked: `group`, `hasOptedOut`, `productAdd`, `productView`, `productOrdered`, `recommendation`, the flag reads and the listeners. Call parameters are typed as hints: `identify`, `track`, `record` and `consent` still accept any record. A hand-written mock of `IntemptInstance` needs the new members.
- The docs said that an opt-out does not cross subdomains, that `consent()` is dropped after `optOut()` and that `recommendation()` ignores the opt-out. None of this was true any more.

## 8.1.4 — 2026-12-24

### Fixed

- A state pushed before the page finished connecting is applied: the tracker reads the last state the stream replays in its connect reply, and drops one older than its stream token (INT-7432).

## 8.1.3 — 2026-12-24

### Added

- Shopify auto-tracked product items carry `trackedBy: "shopify-auto"`; items sent from code are unchanged (fix plan row 116).

### Fixed

- An experience that names a segment pair (`segmentIds`) gates the page like one that names a single segment (fix plan row 116).

## 8.1.2 — 2026-12-24

### Fixed

- With cookies refused, a page keeps one session for its whole life instead of opening a new one on every interaction (fix plan row 106).
- After `logOut()`, the open page's Leave Page carries the ids of the visitor who left, and a Leave Page never opens a session, so the next page gets its own Session start (fix plan row 112).

## 8.1.1 — 2026-12-23

### Fixed

- A late live answer replaces control on an open `<intempt-variant>` (fix plan row 95).
- Product body is held per tab, not in shared storage, and a product preview of another arm shows no body (fix plan row 97).
- Crawlers and localhost see control only, and a stand-down page shows control only (fix plan row 99).
- The stream reconnects on the `online` event, not only after 60 s (fix plan row 102).

## 8.1.0 — 2026-12-23

### Changed (behaviour)

- **Segment targeting is decided by the server (F72).** The SDK no longer reads segment ids
  (`segments` on the handshake is optional and no longer tested). Once the server sends an empty
  `segments` array, an 8.0.0 build hides every segment-targeted experience and shows the control
  arm: **upgrade from 8.0.0 before the server stops sending segment ids.** No API change.
- **`logOut()` sends a `Log Out` event** and drops the visitor's ids and stored answers,
  assignments, segments and flags, so the next visitor of a shared browser does not inherit them.
- **Opted-out visitors:** stored answers are not rendered. A preview link still renders its
  experience and sends nothing.
- **Smaller CDN bundles:** dead code is dropped and identifiers are mangled after Vite's esbuild pass.

### Fixed

- Identifying a visitor re-handshakes at once: the session is dropped and the flags of the
  identified user apply without a reconnect (a profile or user change cancels the pending timer).
- The identified user belongs to one profile: a new profile does not carry the previous userId.
- Variant body styles accept the box and font shorthands (`padding`, `margin`, `border`, `font`,
  `inset` and their sides); they were dropped silently. `background` stays out.
- A flag exposure is reported again when its variation changes.
- A product `path:<name>` rule without a named group reads the one dynamic segment of its regex.
- Exposures wait up to 5 s for this load's own session before they are sent, and a held arm that
  differs from the current assignment is dropped.
- A frequency-gated arm stays on screen for the view that rendered it, and a gated arm re-rendered on
  the same URL sends one exposure.
- A superseded handshake and old exposures no longer revive the previous visitor.
- Config refresh refetches only the experience files whose index version changed (the index is still
  fetched on every push). The connect burst no longer triggers a refetch.

### Not changed

- The CDN script `cdn.intempt.com/v1/intempt.min.js` is not republished by this release. The launcher
  and choose files (`v1/intempt-js-launcher.js`, `v1/intempt-js-choose.js`) are republished on merge
  to main.

## 8.0.0 — 2026-12-22

### Changed (behaviour)

- **BREAKING: experiences and flags come from `/optimization/handshake`**, not choose-web: the SDK no
  longer calls `choose-web`. It evaluates targeting, priority and frequency in the browser,
  sends the `clientTargeting` capability on handshake, and re-handshakes when the source's
  product (`pagePatterns`) changes. The project index fetch is removed (ALL source scope removed).
- **BREAKING: live updates over the Centrifugo WebSocket stream**, with leader-tab coordination; kills
  come from the per-source `sdk-s` channel.
- Rendered variant bodies apply live through a safe sanitizer; payloads refresh live behind a
  CDN payload guard.

### Fixed

- Flag reads wait for the first handshake flags map; refused handshake errors are reported and
  logged once per page (INT-7454).
- Handshake timezone is kept across payload refresh.
- Segmentation-relevant events flush at once on segment-gated pages.

### Not changed

- The CDN script `cdn.intempt.com/v1/intempt.min.js` is not republished by this release.

## 7.0.1 — 2026-12-14

### Fixed

- **Launcher CDN freshness:** the launcher publish now sets
  `Cache-Control: public, max-age=60` and invalidates `/v1/intempt-js-launcher.js` and its
  manifest immediately after the upload, so a new launcher cannot sit behind the `v1/*`
  behaviour's 1 h default TTL.
- **ALL-scoped experiences come from the project index** (decision 127(c)): after a source
  index, the SDK fetches the project index its `projectToken` points at and merges its
  ALL-scoped experiences (source order first, deduped by id, the source copy wins). The
  source file fetches run concurrently; a missing, 404 or invalid project index keeps the
  source results without an error.
- **Config reads require `Content-Type: application/json`** (decision 123 D4): the launcher
  and choose config fetches share `fetchJsonConfig`, which accepts a reply only when its
  Content-Type is exactly `application/json` and it parses.

## 7.0.0 — 2026-12-14

### Changed (behaviour)

- **BREAKING: flags come from `/flags/*`, not choose-api** (D20, SDK-ALIGN ruling 13). On load the
  SDK posts `/flags/all` beside choose-web (in parallel, no added wait); `variation`,
  `variationDetail`, the typed reads, the new `jsonVariation` and `allFlags` answer from that load
  in memory and make no request of their own. A read before the load answered waits for it (2 s
  cap). The first read of each served flag per page view sends `/flags/expose` (skipped with
  `disableExposure`). `/flags/stream` keeps the values live while the page is visible: a
  `flags_changed` marks the named keys stale and reloads them (reads keep the served value until the reload answers, and a failed reload is retried with backoff, five times at most); the stream closes while the page
  is hidden and reconnects (backoff 1 s to 60 s) and reloads when it is visible again, and after any dropped connection that reconnects.
  `variation(key, defaultValue)` is accepted beside `(key, context, defaultValue, options?)`, and
  `context` may be `undefined`. Experiments and personalizations are no longer readable through
  `variation`: they are served through choose-web as before.
- **BREAKING:** flag reads no longer throw for an empty or invalid key or a missing default
  (PLAN §3 S11, supersedes D5): they answer the default with `errorCode: 'FLAG_NOT_FOUND'`
  and warn once. `FlagDetail` gains `variationId`, `valueType`, `rule` and `errorCode`
  (`FLAG_NOT_FOUND`, `TYPE_MISMATCH`, `TARGETING_KEY_MISSING`); `FlagReason` gains
  `not_in_rollout`, `not_client_side` and `killed`. A value of another type than the default
  answers the default with `TYPE_MISMATCH`. `waitForInitialization(timeoutMs?)` now waits for
  the flag load instead of resolving at once.
- **BREAKING:** consent records follow the same send-once rules as events. A 503 or 429 gets
  one resend after `Retry-After` (clamped to 1–60 s); every other status the server answers
  drops the record. A record that never reached the server is kept in memory (up to 100) and
  retried every 5 s. Each lost record is logged at error level and reported once to the
  `onDeliveryFailure` listener with `eventCount: 1` and `eventIds: []`; `consent()` still
  never throws for a delivery problem. It used to send once and only log a failure.
- The in-memory fallback path (used when the persistent queue cannot start) no longer sends on
  every `track()` while a failed batch waits: the batch is retried after 5 s, or after
  `Retry-After` for a 503/429, and events dropped by its 1,000-event cap are reported as
  `dropped`.
- Delivery failures (INT-7436): every batch is sent once. A 503 or 429 gets one resend after
  `Retry-After` (clamped to 1–60 s, 1 s when absent); a second failure drops the batch. Every
  other status the server answers (400, 401–404, 408, 413, 500, 502, 504, …) and a timeout after
  the request was written drop the batch. Only a send that never reached the server (offline,
  DNS, connection refused) keeps the batch for the next flush. The exponential backoff, the
  circuit breaker and the 413 batch halving are removed, and a fetch our own timeout aborted is
  no longer resent over XHR. `getDiagnostics().breakerState` now always reads `closed`.
- `allFlags()` records nothing until a key is read (INT-7456): reading a key from it records that
  key's exposure once, as `variation()` does.

- A Change On event for a `<select>` or a checkbox/radio carries what the user chose
  (INT-7350). A select sends its selected option value in `targetText` (a `<select multiple>`
  sends the selected values joined with `,`), not the text of every option; a checkbox or
  radio sends `"true"` or `"false"` for its checked state, not its `value` attribute. Click
  events, text fields (still redacted) and `doNotCapture` are unchanged.

- "Session start" is dispatched in the same call that opens the session, so it is queued
  before the event that opened it (INT-7446). Until the browser's UA client hints resolve,
  it carries the user-agent-string platform.

### Added

- `isOptedIn()`: same value as `isUserOptIn()`, the name the other SDKs and the public docs use.
- `hasOptedOut()`: returns `!isUserOptIn()`, the same meaning as `hasOptedOut()` in the
  Android, Swift, React Native, Python, PHP and Node SDKs.
- `window.intempt.onFlagError(listener)` and public
  `variationDetail(key, context, default, options?)` (INT-7454): a failed flag request
  reports `{ key, kind: 'auth' | 'bad_request' | 'server' | 'timeout' | 'network' | 'parse',
status? }`, and `variationDetail` returns `reason: 'error'`
  with that error. The default is still returned. A 401/403 is logged at error level once per
  instance, naming the source id.
- `variation(key, context, default, { disableExposure: true })` evaluates without recording an
  exposure, for a pre-render or prefetch read (INT-7456).

- `window.intempt.onDeliveryFailure(listener)` (INT-7444): the listener is called once per
  batch on its final outcome with `{ kind: 'transport' | 'terminal' | 'dropped', status?,
eventCount, eventIds, retryAfter?, terminal }`. Queue-cap overflow drops the oldest events not on the wire and reports them as `dropped`.
- Both listeners are registered on the live instance, not through the script src, and not on
  the queue stub. A later call replaces the listener; `null` removes it. See
  [Failure listeners](docs/API.md#failure-listeners).
- **BREAKING:** `track()` and `record()` return `true` when the event was handed to the queue,
  `false` when it was not (opted out). They never throw for a delivery problem.
