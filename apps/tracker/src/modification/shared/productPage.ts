/** contracts.md C-7.1 `pagePatterns[]`, consumed by C-6.6. */
export interface PagePattern {
  pattern: string;
  kind: 'product';
  idFrom?: string;
  origin?: 'code' | 'sitemap' | 'manual';
  updatedAt?: string;
}

export interface PageLocation {
  pathname: string;
  search: string;
}

/**
 * ASSUMPTION (C-7.1 leaves `pattern` syntax open): a path template where `:name` captures one
 * segment and `*` matches any run of characters. Hosts are not part of the pattern.
 */
function matchPath(
  pattern: string,
  pathname: string,
): Record<string, string> | null {
  if (pattern.startsWith('^')) return matchRegex(pattern, pathname);
  const names: string[] = [];
  const source = pattern
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':') && seg.length > 1) {
        names.push(seg.slice(1));
        return '([^/]+)';
      }
      return seg.split('*').map(escapeRegex).join('.*');
    })
    .join('/');
  const m = new RegExp(`^${source}/?$`).exec(pathname);
  if (!m) return null;
  const out: Record<string, string> = {};
  names.forEach((n, i) => {
    out[n] = decodeURIComponent(m[i + 1]);
  });
  return out;
}

/**
 * Lane 7's patterns (C-7.1, 1fbef2293) are anchored regexes over the path. `path:<name>` reads the
 * named group `(?<name>...)`; without a group, `path:id` is the last path segment.
 */
function matchRegex(
  pattern: string,
  pathname: string,
): Record<string, string> | null {
  const m = new RegExp(pattern).exec(pathname);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(m.groups ?? {})) {
    if (v !== undefined) out[k] = decodeURIComponent(v);
  }
  if (out.id === undefined) {
    const last = pathname.split('/').filter(Boolean).pop();
    if (last) out.id = decodeURIComponent(last);
  }
  return out;
}

/**
 * Whether `path:<any name>` can only mean the last segment: no named group, exactly one dynamic
 * segment (`[^/]+`, grouped or not) and it ends the regex, with or without `/?`. With more, the
 * name could mean any of them and a guess would report a wrong product.
 */
function hasSoleFinalSegment(pattern: string): boolean {
  // What follows the first segment must be the end: a second segment or a static tail fails it.
  const tail = pattern.split('[^/]+')[1] ?? '';
  return !pattern.includes('(?<') && /^\)?(\/\?)?\$$/.test(tail);
}

function escapeRegex(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

/** The product id for this page, or null when no product pattern matches or no id can be read. */
export function extractProductId(
  patterns: PagePattern[],
  loc: PageLocation,
  doc?: Pick<Document, 'querySelector'>,
): string | null {
  for (const p of patterns) {
    if (p.kind !== 'product') continue;
    let params: Record<string, string> | null;
    try {
      params = matchPath(p.pattern, loc.pathname);
    } catch {
      continue;
    }
    if (!params) continue;

    const from = p.idFrom ?? (params.id !== undefined ? 'path:id' : '');
    const colon = from.indexOf(':');
    const kind = colon < 0 ? '' : from.slice(0, colon);
    const arg = colon < 0 ? '' : from.slice(colon + 1);

    let id: string | null | undefined = null;
    if (kind === 'path') {
      id =
        params[arg] ?? (hasSoleFinalSegment(p.pattern) ? params.id : undefined);
    } else if (kind === 'query') id = new URLSearchParams(loc.search).get(arg);
    else if (kind === 'selector' && doc) {
      try {
        const el = doc.querySelector(arg);
        id = el?.getAttribute('content') ?? el?.textContent?.trim();
      } catch {
        id = null;
      }
    }
    if (id) return id;
  }
  return null;
}

/**
 * The selector a product pattern reads its id from, when that pattern matches this path but the
 * element is not in the DOM yet (an SPA navigation fires before the new page renders), else null.
 */
export function pendingProductSelector(
  patterns: PagePattern[],
  loc: PageLocation,
  doc: Pick<Document, 'querySelector'>,
): string | null {
  for (const p of patterns) {
    if (p.kind !== 'product' || !p.idFrom?.startsWith('selector:')) continue;
    let params: Record<string, string> | null;
    try {
      params = matchPath(p.pattern, loc.pathname);
    } catch {
      continue;
    }
    if (!params) continue;
    const css = p.idFrom.slice('selector:'.length);
    try {
      if (!doc.querySelector(css)) return css;
    } catch {
      continue;
    }
  }
  return null;
}
