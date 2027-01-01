import type {
  SearchParams,
  SearchResult,
} from '../../intemptJs/types/intemptJs.types.ts';
import {
  DEFAULT_PII_PATTERNS,
  DEFAULT_REDACTION,
  piiOptions,
  type PiiScrubberOptions,
} from './piiScrubber.ts';

/**
 * Email addresses only: barcodes and SKUs look like phone and card numbers, and the server
 * looks them up exactly.
 */
const EMAIL = DEFAULT_PII_PATTERNS[0]!.pattern;

type Filters = NonNullable<SearchParams['filters']>;

/**
 * The request `search()` may send. `null` when the search text held nothing but addresses:
 * sent empty, the server would list the whole catalog.
 */
export function maskSearchParams(
  setting: boolean | PiiScrubberOptions | undefined,
  params: SearchParams,
): SearchParams | null {
  const options = piiOptions(setting);
  if (options.enabled !== true) return params;

  // The server drops a blank filter value, which would widen the result.
  const redaction = options.redaction?.trim()
    ? options.redaction
    : DEFAULT_REDACTION;
  let emptied = false;

  const text = (value: string): string => {
    const rest = value.replace(EMAIL, '');
    if (rest === value) return value;
    if (!rest.trim()) emptied = true;
    return rest.trim();
  };
  // `property` on a where condition is a catalog name: masked, it would match nothing.
  function mask(this: object, key: string, value: unknown) {
    return typeof value === 'string' && !(key === 'property' && 'op' in this)
      ? value.replace(EMAIL, () => redaction)
      : value;
  }

  const masked: SearchParams = { ...params };
  if (typeof masked.query === 'string') masked.query = text(masked.query);
  if (typeof masked.like?.text === 'string') {
    masked.like = { ...masked.like, text: text(masked.like.text) };
  }
  if (masked.filters) {
    masked.filters = JSON.parse(
      JSON.stringify(masked.filters, mask),
    ) as Filters;
  }

  return emptied ? null : masked;
}

/** What the server answers when nothing matches. */
export function emptySearchResult(params: SearchParams): SearchResult {
  const properties: SearchResult['facets']['properties'] = {};
  for (const name of params.facets ?? []) {
    properties[name ?? ''] = { values: [], min: null, max: null };
  }

  return {
    products: [],
    count: 0,
    facets: {
      category: [],
      brand: [],
      priceRange: { min: null, max: null },
      properties,
    },
    warnings: [],
  };
}
