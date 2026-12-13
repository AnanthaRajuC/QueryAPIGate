import type { Schemas } from '@/api/client';

// API Catalog's filters: narrow the table to the APIs with a status, in a collection, on a connection, with a tag,
// on or off MCP, failing a check, used lately or not - each kept in the page's URL (?status=Draft&tag=finance), so a
// filtered catalog can be shared. Each option counts the APIs it would leave, given the other filters set.

export type CatalogRow = Schemas['QuerySummary'] & {
  status: 'Published' | 'Draft pending' | 'Draft';
  grants: { roles: string[]; keys: string[] } | null;
  mcp: 'Tool' | 'Off MCP' | null;
  checks: { described: boolean; tagged: boolean; filed: boolean; published: boolean };
};

export type FilterKey =
  'status' | 'collection' | 'connection' | 'type' | 'tag' | 'mcp' | 'checks' | 'used' | 'example';
export type Filters = Partial<Record<FilterKey, string>>;
export type FilterOption = { value: string; label: string };
type FilterDef = {
  key: FilterKey;
  label: string;
  /** The option that leaves every API: "All statuses". */
  all: string;
  options: (rows: CatalogRow[]) => FilterOption[];
  test: (row: CatalogRow, value: string, now: number) => boolean;
};

const NONE = '-';
const DAY = 86_400_000;
const distinct = (values: (string | null | undefined)[]) =>
  [...new Set(values.filter((v): v is string => Boolean(v)))].sort((a, b) => a.localeCompare(b));
const ago = (at: string | null | undefined, now: number) => (at ? now - Date.parse(at) : Infinity);

export const FILTERS: FilterDef[] = [
  {
    key: 'status',
    label: 'Status',
    all: 'All statuses',
    options: () => [
      { value: 'Published', label: 'Published' },
      { value: 'Draft pending', label: 'Draft pending' },
      { value: 'Draft', label: 'Draft - never published' },
    ],
    test: (r, v) => r.status === v,
  },
  {
    key: 'collection',
    label: 'Collection',
    all: 'All collections',
    options: (rows) => [
      ...distinct(rows.map((r) => r.collection)).map((c) => ({ value: c, label: c })),
      { value: NONE, label: 'Not in a collection' },
    ],
    test: (r, v) => (v === NONE ? !r.collection : r.collection === v),
  },
  {
    key: 'connection',
    label: 'Connection',
    all: 'All connections',
    options: (rows) => distinct(rows.map((r) => r.connection_name)).map((c) => ({ value: c, label: c })),
    test: (r, v) => r.connection_name === v,
  },
  {
    key: 'type',
    label: 'Type',
    all: 'All types',
    options: () => [
      { value: 'sql', label: 'SQL' },
      { value: 'mongo', label: 'MongoDB' },
    ],
    test: (r, v) => r.query_type === v,
  },
  {
    key: 'tag',
    label: 'Tag',
    all: 'Any tag, or none',
    options: (rows) => [
      ...distinct(rows.flatMap((r) => r.tags)).map((t) => ({ value: t, label: t })),
      { value: NONE, label: 'No tags' },
    ],
    test: (r, v) => (v === NONE ? !r.tags.length : r.tags.includes(v)),
  },
  {
    key: 'mcp',
    label: 'MCP',
    all: 'On MCP or not',
    options: () => [
      { value: 'Tool', label: 'A tool agents can call' },
      { value: 'Off MCP', label: 'Off MCP' },
    ],
    test: (r, v) => r.mcp === v,
  },
  {
    key: 'checks',
    label: 'Checks',
    all: 'Any',
    options: () => [
      { value: 'passed', label: 'Every check passed' },
      { value: 'failed', label: 'A check failed' },
      { value: 'described', label: 'No description' },
      { value: 'tagged', label: 'No tags' },
      { value: 'filed', label: 'Not in a collection' },
      { value: 'published', label: 'Not published' },
    ],
    test: (r, v) => {
      const failed = Object.values(r.checks).some((ok) => !ok);
      if (v === 'passed') return !failed;
      if (v === 'failed') return failed;
      return v in r.checks && !r.checks[v as keyof CatalogRow['checks']];
    },
  },
  {
    key: 'used',
    label: 'Last used',
    all: 'Any time, or never',
    options: () => [
      { value: '7d', label: 'In the last 7 days' },
      { value: '30d', label: 'In the last 30 days' },
      { value: 'idle30', label: 'Not in 30 days, or never' },
      { value: 'never', label: 'Never' },
    ],
    test: (r, v, now) => {
      const since = ago(r.last_used_at, now);
      if (v === '7d') return since <= 7 * DAY;
      if (v === '30d') return since <= 30 * DAY;
      if (v === 'idle30') return since > 30 * DAY;
      return !r.last_used_at;
    },
  },
  {
    key: 'example',
    label: 'Examples',
    all: 'With the examples',
    options: () => [
      { value: 'hide', label: 'Without the examples' },
      { value: 'only', label: 'Only the examples' },
    ],
    test: (r, v) => (v === 'only' ? Boolean(r.example) : !r.example),
  },
];

/** The filters a URL sets, for the keys the catalog knows; a value no API has still filters (to none), and its chip
 * removes it. */
export function filtersFrom(params: URLSearchParams): Filters {
  const out: Filters = {};
  for (const f of FILTERS) {
    const v = params.get(f.key);
    if (v) out[f.key] = v;
  }
  return out;
}

/** The URL's search with `filters` in it, keeping any other parameter. */
export function withFilters(params: URLSearchParams, filters: Filters): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const f of FILTERS) {
    const v = filters[f.key];
    if (v) next.set(f.key, v);
    else next.delete(f.key);
  }
  return next;
}

/** The rows every set filter lets through - leaving out one filter, `except`, to count that filter's options. */
export function applyFilters(
  rows: CatalogRow[],
  filters: Filters,
  now = Date.now(),
  except?: FilterKey,
): CatalogRow[] {
  const set = FILTERS.filter((f) => f.key !== except && filters[f.key]);
  return rows.filter((r) => set.every((f) => f.test(r, filters[f.key]!, now)));
}

/** A filter's options, each with how many APIs it would leave given the other filters - the examples filter only
 * where there are examples, and a filter with nothing to choose from left out. */
export function filterChoices(rows: CatalogRow[], filters: Filters, now = Date.now()) {
  return FILTERS.filter((f) => f.key !== 'example' || rows.some((r) => r.example))
    .map((f) => {
      const others = applyFilters(rows, filters, now, f.key);
      const set = filters[f.key];
      const known = f.options(rows);
      // a value set in the URL that no option has - a collection since deleted - stays chosen in its select
      if (set && !known.some((o) => o.value === set)) known.push({ value: set, label: set });
      const options = known.map((o) => ({ ...o, n: others.filter((r) => f.test(r, o.value, now)).length }));
      return { ...f, options };
    })
    .filter(
      (f) => f.options.length > 0 && (f.key !== 'connection' || f.options.length > 1 || filters[f.key]),
    );
}

/** A set filter in words, for its chip: "Status: Published". */
export function filterLabel(key: FilterKey, value: string, rows: CatalogRow[]): string {
  const f = FILTERS.find((x) => x.key === key)!;
  const option = f.options(rows).find((o) => o.value === value);
  return `${f.label}: ${option?.label ?? value}`;
}
