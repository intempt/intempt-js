import { IdType } from '../intemptJs/types/intemptJs.types.ts';
import { previewDevice } from './preview.ts';

const ID_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/**
 * Random suffix for an id.
 *
 * The previous implementation filled 8 of these 10 characters with a *shuffle of
 * the timestamp's own base-36 digits*, so two ids minted in the same millisecond
 * differed only by a permutation of identical characters plus two random ones —
 * a few thousand possibilities. A tight loop collides, and these ids identify
 * profiles and sessions: a collision merges two visitors' data. At the 1M
 * events/sec operating point, same-millisecond id generation across the fleet is
 * continuous, not rare.
 *
 * `crypto.getRandomValues` where available, `Math.random` only as a fallback for
 * environments without it. The id *shape* is unchanged
 * (`<base36-ts>_<ms>_<10 chars>`), so anything parsing it keeps working.
 */
function randomSuffix(length: number): string {
  const cryptoObj =
    typeof globalThis !== 'undefined'
      ? (globalThis as { crypto?: Crypto }).crypto
      : undefined;
  let id = '';

  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(length);
    cryptoObj.getRandomValues(bytes);
    for (let i = 0; i < length; i++) {
      id += ID_ALPHABET.charAt(bytes[i] % ID_ALPHABET.length);
    }
    return id;
  }

  for (let i = 0; i < length; i++) {
    id += ID_ALPHABET.charAt(Math.floor(Math.random() * ID_ALPHABET.length));
  }
  return id;
}

function generateUniqueId() {
  const timestampNum = new Date().getTime();
  const timestamp = timestampNum.toString(36);

  return `${timestamp}_${timestampNum}_${randomSuffix(10)}`;
}

/**
 * Lowest event time ingest accepts (push-source `DataUtils.LOW_TIMESTAMP_LIMIT`,
 * 2010-01-01T00:00:00Z). Ingest rejects anything older, and the rejection fails
 * the record instead of falling back to its own receive time.
 */
const LOWEST_ACCEPTED_EVENT_TIME = 1_262_304_000_000;

/**
 * When an event happened, as UNIX milliseconds, for its payload `timestamp`.
 *
 * Ingest takes this as the event's time and only stamps its receive time when
 * the key is missing, so an event that waits in the queue (offline, breaker
 * open, backoff, a reload) keeps the moment it occurred. A device clock set
 * before 2010 is clearly wrong and would get the record rejected; the key is
 * left out then (`JSON.stringify` drops `undefined`), which hands the event the
 * receive time exactly as before. A clock in the far future needs no guard:
 * ingest clamps that to its own time.
 */
export function eventTimestamp(): number | undefined {
  const now = Date.now();
  return now >= LOWEST_ACCEPTED_EVENT_TIME ? now : undefined;
}

export function generateId(type?: IdType) {
  const uuid = generateUniqueId();
  return type ? `${type}_${uuid}` : uuid;
}

export function dispatchIntemptEvent(eventName: string, data = {}) {
  const event = new CustomEvent(eventName, {
    bubbles: true,
    cancelable: true,
    detail: data,
  });

  document.dispatchEvent(event);
}

/**
 * Generic over the wrapped function's own parameters, rather than the `Function`
 * type it used to take. `Function` accepts any callable and returns `any`, so a
 * wrong-arity or wrong-type call type-checked; `A` makes the returned wrapper
 * carry the same signature as what went in — `debounce((e: Event) => …)` is
 * callable only with an `Event`.
 */
export function debounce<A extends unknown[]>(
  func: (...args: A) => unknown,
  wait: number,
) {
  let timeout: ReturnType<typeof setTimeout>;

  return function (...args: A) {
    if (timeout) clearTimeout(timeout);
    timeout = setTimeout(() => func(...args), wait);
  };
}

/**
 * The device class this browser reports, as the serving contract spells it.
 *
 * ONE implementation on purpose. `choose-web` and `choose-api` are two endpoints against the same
 * `experience_outbox` rows, and the device the request carries is spliced straight into that
 * query's `and (device is null or device = 'ALL' or <device clause>)` predicate. Two detections
 * that disagree therefore serve the same visitor different experiences depending on which channel
 * they arrived through, silently, because each side is internally consistent.
 *
 * Returns the lowercase form `choose-api` expects (`ExperienceDevice` is `all|desktop|mobile`).
 * `choose-web` sends the uppercase form, so its caller upper-cases this — the wire text differs,
 * the decision does not.
 *
 * This is a device CLASS, not a fingerprint: no entropy is derived from it and nothing is stored.
 */
export function detectDevice(): 'mobile' | 'desktop' {
  const forced = previewDevice();
  if (forced) return forced;
  const ua =
    typeof navigator !== 'undefined' && navigator.userAgent
      ? navigator.userAgent
      : '';
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(
    ua,
  )
    ? 'mobile'
    : 'desktop';
}
