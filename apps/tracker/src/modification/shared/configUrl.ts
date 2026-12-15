import type { DomainPayload, PayloadExperience } from '../payload.types.ts';
import type { PagePattern } from './productPage.ts';
import { isShortToken } from './sourceAuth.ts';
import { EnvConfig } from '../../shared/envConfig.ts';

/**
 * Per-source config files (plan decision 121, amended 10 Dec).
 *
 * Layout: everything of a source lives under its client token:
 *   `<cdnHost>/<token>/experiences/index.json`   source-level part
 *   `<cdnHost>/<token>/experiences/<id>.json`    one file per live experience
 *
 * The index carries the format version, pagePatterns, flags, timezone and the
 * live experience ids with their version. The SDK fetches the index first, then
 * every listed experience file in parallel and assembles the C-5.1 payload the
 * rest of the modification code already consumes.
 *
 * `cdnHost` is the CDN *base*, not the launcher's script URL: it may carry a
 * path prefix locally (e.g. `https://x/cdn-local/`), and resolving against it
 * with a leading `/` would drop that prefix. Always normalise it to end with `/`
 * and resolve relatively.
 */
export const DEFAULT_CDN_HOST = 'https://cdn.intempt.com/';

export type ConfigExperienceRef = {
  id: string;
  /** Opaque version from the publisher; used as a cache-busting `?v=` value. */
  version?: string;
};

export type ConfigIndex = {
  v: 1;
  sourceId?: string;
  orgTimezone?: string;
  /** Amended-layout spelling; `orgTimezone` wins when both are present. */
  timezone?: string;
  generatedAt?: string;
  pagePatterns?: PagePattern[];
  flags?: DomainPayload['flags'];
  experiences: ConfigExperienceRef[];
  /**
   * Decision 127(c): the project's static folder token. It points at
   * `<projectToken>/experiences/index.json`, where ALL-scoped experiences live.
   */
  projectToken?: string;
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost');
}

function asCdnBase(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    // https everywhere; plain http on loopback only in the local lsl build.
    const allowed =
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        EnvConfig.getEnv() === 'lsl' &&
        isLoopbackHost(url.hostname));
    if (!allowed) return null;
    if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * The config base: an explicit runtime `cdnHost` (absolute https, or http on a
 * loopback host in the lsl build) wins, else the origin of the build-time CDN
 * script URL (`VITE_CDN_LINK`), else the production default. A `VITE_CDN_LINK`
 * ending in `/` is already a base (used by the local lsl build) and keeps its
 * path prefix. Staging can pass `cdnHost: 'https://cdn.staging.intempt.com/'` at
 * runtime.
 */
export function resolveCdnHost(cdnHost?: string, cdnLink?: string): string {
  const explicit = asCdnBase(cdnHost);
  if (explicit) return explicit;

  if (cdnLink) {
    try {
      const url = new URL(cdnLink);
      if (url.pathname.endsWith('/')) {
        return asCdnBase(url.href) ?? DEFAULT_CDN_HOST;
      }
      return new URL('/', cdnLink).href;
    } catch {
      // Not a URL: fall through to the default.
    }
  }

  return DEFAULT_CDN_HOST;
}

/** `<cdnHost>/<token>/experiences/index.json`; null when the token is missing. */
export function configIndexUrl(
  token: string | undefined | null,
  cdnHost?: string,
): string | null {
  if (!token) return null;
  const base = asCdnBase(cdnHost) ?? DEFAULT_CDN_HOST;
  return new URL(`${token}/experiences/index.json`, base).href;
}

/**
 * `<cdnHost>/<projectToken>/experiences/index.json` (decision 127(c)). Null unless the pointer
 * is a short token, so a missing or malformed pointer never triggers a request.
 */
export function projectIndexUrl(
  projectToken: string | null | undefined,
  cdnHost?: string,
): string | null {
  if (!projectToken || !isShortToken(projectToken)) return null;
  return configIndexUrl(projectToken, cdnHost);
}

/**
 * `<cdnHost>/<token>/experiences/<id>.json`, with `?v=<version>` when the index
 * carries one. Null for a missing token or experience id.
 */
export function experienceUrl(
  token: string | undefined | null,
  experienceId: string | undefined | null,
  cdnHost?: string,
  version?: string,
): string | null {
  if (!token || !experienceId) return null;
  const base = asCdnBase(cdnHost) ?? DEFAULT_CDN_HOST;
  const url = new URL(`${token}/experiences/${experienceId}.json`, base);
  if (version) url.searchParams.set('v', version);
  return url.href;
}

export function isConfigIndex(value: unknown): value is ConfigIndex {
  const p = value as Partial<ConfigIndex> | null;
  return (
    p !== null &&
    typeof p === 'object' &&
    p.v === 1 &&
    Array.isArray(p.experiences) &&
    p.experiences.every(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        typeof (entry as ConfigExperienceRef).id === 'string',
    )
  );
}

export function isPayloadExperience(
  value: unknown,
): value is PayloadExperience {
  const p = value as Partial<PayloadExperience> | null;
  return (
    p !== null &&
    typeof p === 'object' &&
    typeof p.id === 'string' &&
    typeof p.type === 'string' &&
    Array.isArray(p.variants)
  );
}

export type ConfigFetcher = (url: string) => Promise<unknown>;

/**
 * Decision 123 D4: the CDN answers a missing file with 200 index.html, so a config reply is
 * trusted only when its Content-Type is exactly `application/json` and the body parses.
 */
export async function fetchJsonConfig(url: string): Promise<unknown> {
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok) return null;
  const contentType = (res.headers.get('content-type') ?? '')
    .toLowerCase()
    .split(';')[0]
    .trim();
  if (contentType !== 'application/json') return null;
  return res.json().catch(() => null);
}

/** Fetches and validates every referenced experience file in parallel; a bad one is skipped. */
async function resolveExperienceFiles(
  token: string,
  refs: ConfigExperienceRef[],
  cdnHost: string | undefined,
  fetchConfig: ConfigFetcher,
): Promise<PayloadExperience[]> {
  const resolved = await Promise.all(
    refs.map(async (ref) => {
      const url = experienceUrl(token, ref.id, cdnHost, ref.version);
      if (!url) return null;
      try {
        const file = await fetchConfig(url);
        return isPayloadExperience(file) && file.id === ref.id ? file : null;
      } catch {
        return null;
      }
    }),
  );
  return resolved.filter(
    (experience): experience is PayloadExperience => experience !== null,
  );
}

/**
 * Decision 127(c): the project index the source index points at, or null when the pointer is
 * missing/malformed or the project index is missing, unreadable or invalid. A failure here
 * never fails the page; the caller keeps the source results.
 */
async function loadProjectRefs(
  projectToken: string | undefined,
  cdnHost: string | undefined,
  fetchConfig: ConfigFetcher,
): Promise<{ token: string; refs: ConfigExperienceRef[] } | null> {
  if (!projectToken) return null;
  const url = projectIndexUrl(projectToken, cdnHost);
  if (!url) return null;
  let projectIndex: unknown = null;
  try {
    projectIndex = await fetchConfig(url);
  } catch {
    return null;
  }
  if (!isConfigIndex(projectIndex)) return null;
  return { token: projectToken, refs: projectIndex.experiences };
}

/**
 * Source order first, then project-only entries; a duplicate id keeps its first (source) copy.
 * ALL and SELECTED are disjoint by scope in single-metadata, so this is defensive.
 */
function mergeExperiences(
  source: PayloadExperience[],
  project: PayloadExperience[],
): PayloadExperience[] {
  const seen = new Set(source.map((experience) => experience.id));
  return [
    ...source,
    ...project.filter((experience) => !seen.has(experience.id)),
  ];
}

/**
 * Fetch the source index, then (decision 127(c)) the project index it points at, then every
 * listed experience file, and assemble the C-5.1 `DomainPayload` the modification code
 * consumes. The source file fetches run concurrently with the project-index fetch, so the
 * source files are never delayed by the extra round trip; only the project files wait on the
 * project index. A failed or mismatched experience file is skipped rather than dropping the
 * whole source; a missing/invalid project index keeps the source results.
 */
export async function loadDomainPayload({
  token,
  cdnHost,
  fetchConfig,
}: {
  token: string;
  cdnHost?: string;
  fetchConfig: ConfigFetcher;
}): Promise<DomainPayload | null> {
  const indexUrl = configIndexUrl(token, cdnHost);
  if (!indexUrl) return null;

  let index: unknown = null;
  try {
    index = await fetchConfig(indexUrl);
  } catch {
    return null;
  }
  if (!isConfigIndex(index)) return null;

  // Start both now: the source experience files must not wait on the project-index round trip.
  const sourceFiles = resolveExperienceFiles(
    token,
    index.experiences,
    cdnHost,
    fetchConfig,
  );
  const project = loadProjectRefs(index.projectToken, cdnHost, fetchConfig);
  const [sourceExperiences, projectRefs] = await Promise.all([
    sourceFiles,
    project,
  ]);
  const projectExperiences = projectRefs
    ? await resolveExperienceFiles(
        projectRefs.token,
        projectRefs.refs,
        cdnHost,
        fetchConfig,
      )
    : [];
  const experiences = mergeExperiences(sourceExperiences, projectExperiences);

  const payload: DomainPayload = {
    v: 1,
    sourceId: index.sourceId ?? '',
    orgTimezone: index.orgTimezone ?? index.timezone ?? '',
    generatedAt: index.generatedAt ?? '',
    experiences,
  };
  if (index.pagePatterns) payload.pagePatterns = index.pagePatterns;
  if (index.flags) payload.flags = index.flags;
  return payload;
}

export function isDomainPayload(value: unknown): value is DomainPayload {
  const p = value as Partial<DomainPayload> | null;
  return (
    p !== null &&
    typeof p === 'object' &&
    p.v === 1 &&
    Array.isArray(p.experiences)
  );
}
