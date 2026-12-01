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
    if (kind === 'path') id = params[arg];
    else if (kind === 'query') id = new URLSearchParams(loc.search).get(arg);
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
