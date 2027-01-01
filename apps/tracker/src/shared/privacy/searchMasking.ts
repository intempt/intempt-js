import type {
  SearchCondition,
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
  const filterValue = <T>(value: T): T => {
    if (typeof value === 'string') {
      return value.replace(EMAIL, () => redaction) as T;
    }
    return Array.isArray(value) ? (value.map(filterValue) as T) : value;
  };
  const condition = (where: SearchCondition): SearchCondition => {
    if ('all' in where) return { all: where.all.map(condition) };
    if ('any' in where) return { any: where.any.map(condition) };
    return where.value === undefined
      ? where
      : { ...where, value: filterValue(where.value) };
  };

  const masked: SearchParams = { ...params };
  if (typeof masked.query === 'string') masked.query = text(masked.query);
  if (typeof masked.like?.text === 'string') {
    masked.like = { ...masked.like, text: text(masked.like.text) };
  }
  if (masked.filters) {
    const filters: Filters = { ...masked.filters };
    if (filters.category) filters.category = filterValue(filters.category);
    if (filters.brand) filters.brand = filterValue(filters.brand);
    if (filters.attributes) {
      filters.attributes = Object.fromEntries(
        Object.entries(filters.attributes).map(([key, value]) => [
          key,
          filterValue(value),
        ]),
      );
    }
    if (filters.where) filters.where = condition(filters.where);
    masked.filters = filters;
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
