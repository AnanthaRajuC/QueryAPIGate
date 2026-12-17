import type { Schemas } from '@/api/client';

import { jsonResponse } from './fakeBackend';

type QueryVersion = Schemas['QueryVersion'];
type QuerySummary = Schemas['QuerySummary'];
type Query = Schemas['Query'];

export const ETAG = '"etag-1"';

export function version(
  n: number,
  status: QueryVersion['status'],
  extra: Partial<QueryVersion> = {},
): QueryVersion {
  return {
    version: n,
    status,
    uuid: `u${n}`,
    author: 'alice',
    description: `Films v${n}`,
    tags: ['films'],
    query_type: 'sql',
    sql: 'SELECT title FROM film WHERE film_id = :film_id',
    mongo: null,
    connection_name: 'lite',
    parameters: { film_id: { type: 'integer', required: true, min: 1 } },
    placeholders: ['film_id'],
    cache_ttl: null,
    mask: [],
    mcp: true,
    record_parameters: false,
    max_concurrent: null,
    rate_limit: null,
    rate_limit_burst: null,
    created_at: '2026-10-03 10:00:00',
    last_modified_at: '2026-10-03 10:00:00',
    ...extra,
  };
}

export function summary(
  name: string,
  published: number | null,
  latest: number,
  extra: Partial<QuerySummary> = {},
): QuerySummary {
  return {
    name,
    description: `About ${name}`,
    query_type: 'sql',
    connection_name: 'lite',
    collection: 'catalog',
    tags: [],
    published_version: published,
    latest_version: latest,
    has_draft: latest > (published ?? 0),
    version_count: latest,
    example: false,
    endpoint: `/q/${name}`,
    updated_at: '2026-10-03 10:00:00',
    created_at: '2026-10-01 10:00:00',
    last_used_at: null,
    cache_ttl: null,
    ...extra,
  };
}

/** films: v1 published, v2 a draft. */
export const FILMS: Query = {
  ...summary('films', 1, 2),
  versions: [version(1, 'published'), version(2, 'draft', { description: 'Films v2' })],
  lifecycle: null,
};

/** Every route the shell and the API Repository read, with sensible data; override per test. */
export function baseRoutes(): Record<string, (call: { search: URLSearchParams }) => unknown> {
  return {
    'GET /health': () => ({ status: 'ok', version: '9.9.9', time_zone: 'UTC', utc_offset: '+00:00' }),
    'GET /api/v1/alerts': () => ({ items: [], checked_at: '2026-10-04 12:00:00' }),
    'GET /api/v1/connections': () => ({
      items: [
        { name: 'lite', db: 'sqlite', active: true, host: null, port: null, database: '/data/films.db' },
      ],
    }),
    'GET /api/v1/queries': () => ({
      items: [summary('films', 1, 2), summary('rentals', 1, 1, { collection: null })],
    }),
    'GET /api/v1/queries/films': () => jsonResponse(FILMS, 200, { ETag: ETAG }),
    'GET /api/v1/queries/films/history': () => ({
      items: [
        {
          query: 'films',
          version: 2,
          executed_at: '2026-10-03 09:00:00',
          status: 'success',
          rows: 1,
          duration_ms: 4,
          key_name: 'partner',
        },
      ],
      next_cursor: null,
    }),
    // Every run counted (runcounts.py) - what the strip, the chart and Flow's totals read
    'GET /api/v1/queries/*/stats': () => ({
      query: 'films',
      version: 2,
      runs: 1,
      errors: 0,
      avg_duration_ms: 4,
      max_duration_ms: 4,
      avg_rows: 1,
      since: '2026-10-03T09:00:00+00:00',
      last_run_at: '2026-10-03T09:00:00+00:00',
      days: [{ date: '2026-10-03', runs: 1, errors: 0 }],
      last_24_hours: { runs: 0, errors: 0 },
      keep_days: 400,
    }),
    'GET /api/v1/queries/*/metrics': ({ search }) => queryMetrics(search),
    'GET /api/v1/metrics': ({ search }) => runMetrics(search),
    'GET /api/v1/queries/*/versions/*/flow': () => ({
      tables: ['film'],
      sources: [{ catalog: null, schema: null, table: 'film' }],
      joins: [],
      formatted: null,
      error: null,
      columns: [{ table: 'film', columns: ['title', 'film_id'] }],
      parameters: [{ name: 'film_id', clause: 'WHERE', text: 'film_id = :film_id' }],
      outputs: [{ name: 'title', sources: ['film.title'], expression: null }],
      ctes: [],
      reads: ['film'],
      clauses: ['WHERE'],
      changes: [],
    }),
    // Activity sparklines (KeyActivity/ConnectionActivity/etc.) read this; empty by default, overridden per test.
    'GET /api/v1/history': () => ({ items: [], next_cursor: null }),
    'GET /api/v1/api-keys': () => ({
      items: [apiKey('partner', { connections: [], collections: ['catalog'], rate_limit: '60/minute' })],
    }),
    'GET /api/v1/roles': () => ({ items: [role('analyst', { connections: ['lite'] })] }),
    'GET /api/v1/collections': () => ({
      items: [{ name: 'catalog', queries: ['films'], keys: ['partner'], roles: [] }],
      uncollected: ['rentals'],
    }),
    'GET /api/v1/examples': () => ({
      loaded: false,
      partial: false,
      scenarios: [],
      connection: null,
      queries: [],
      roles: [],
      keys: [],
      collections: [],
      workspace: null,
    }),
    'GET /api/v1/connections/lite/schema': () => ({
      truncated: false,
      tables: [
        {
          name: 'film',
          type: 'table',
          columns: [
            { name: 'film_id', type: 'INTEGER' },
            { name: 'title', type: 'TEXT' },
          ],
        },
      ],
    }),
  };
}

const GRANTS = {
  connections: '*' as '*' | string[],
  queries: [] as ('*' | string | { name: string; allow_writes?: boolean })[] | '*',
  collections: [] as string[],
  allow_writes: false,
  allowed_write_ops: null as string[] | null,
  allowed_tables: null as string[] | null,
  refuse_unknown_functions: false,
  rate_limit: null as string | null,
  rate_limit_burst: null as number | null,
  allowed_ips: null as string[] | null,
};

/** An API key as /api/v1/api-keys returns it. */
export function apiKey(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    ...GRANTS,
    active: true,
    expires_at: null,
    expired: false,
    created_at: '2026-10-01 10:00:00',
    created_from_role: null,
    last_used_at: null,
    previous_expires_at: null,
    previous_last_used_at: null,
    usage_this_period: null,
    example: false,
    usage: { queries: 0, errors: 0, rows: 0 },
    ...extra,
  };
}

/** A role as /api/v1/roles returns it. */
export function role(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    ...GRANTS,
    created_at: '2026-10-01 10:00:00',
    example: false,
    keys_created: 0,
    require_claim_binding: false,
    ...extra,
  };
}

/** A query's Metrics (GET /api/v1/queries/{name}/metrics) for the window and version asked: two hours with runs, the
 * last of them with a failure, two callers and two doors. */
export function queryMetrics(search: URLSearchParams) {
  const version = search.get('version') === null ? null : Number(search.get('version'));
  // a custom range (from, to): an hour a point up to 7 days, as the server draws it
  const [rangeFrom, rangeTo] = [search.get('from'), search.get('to')];
  const span =
    rangeFrom && rangeTo ? (Date.parse(`${rangeTo}:00Z`) - Date.parse(`${rangeFrom}:00Z`)) / 3_600_000 : 0;
  const window = span ? 'custom' : ((search.get('window') ?? '24h') as '24h' | '7d' | '30d' | '90d');
  const hourly = window === '24h' || window === '7d' || (window === 'custom' && span <= 168);
  const n =
    window === 'custom'
      ? hourly
        ? span
        : Math.ceil(span / 24)
      : { '24h': 24, '7d': 168, '30d': 30, '90d': 90 }[window];
  const empty: Omit<Schemas['QueryMetricsSlot'], 'at'> = {
    runs: 0,
    errors: 0,
    availability: null,
    avg_ms: null,
    max_ms: null,
    p50: null,
    p75: null,
    p90: null,
    p95: null,
    p99: null,
    avg_rows: null,
    rows: 0,
  };
  const start = span
    ? Date.parse(`${rangeFrom}:00Z`)
    : Date.parse('2026-10-03T00:00:00Z') - (hourly ? 0 : 86_400_000 * (n - 1));
  const series: Schemas['QueryMetricsSlot'][] = Array.from({ length: n }, (_, i) => {
    const at = new Date(start + i * (hourly ? 3_600_000 : 86_400_000)).toISOString();
    return { at: `${at.slice(0, 10)} ${at.slice(11, 19)}`, ...empty };
  });
  series[n - 2] = {
    ...series[n - 2]!,
    runs: 30,
    availability: 100,
    avg_ms: 4,
    max_ms: 9,
    p50: 3.5,
    p75: 4.4,
    p90: 6,
    p95: 7.5,
    p99: 9,
    avg_rows: 2,
    rows: 60,
  };
  series[n - 1] = {
    ...series[n - 1]!,
    runs: 10,
    errors: 1,
    availability: 90,
    avg_ms: 12,
    max_ms: 40,
    p50: 9,
    p75: 14,
    p90: 22,
    p95: 30,
    p99: 40,
    avg_rows: 3,
    rows: 27,
  };
  return {
    query: 'films',
    version,
    window,
    step: hourly ? 'hour' : 'day',
    from: series[0]!.at,
    to: span ? `${rangeTo!.slice(0, 10)} ${rangeTo!.slice(11, 16)}:00` : '2026-10-03 23:30:00',
    detail_since: series[0]!.at,
    last_run_at: '2026-10-03T23:20:00+00:00',
    summary: {
      runs: 40,
      errors: 1,
      availability: 97.5,
      avg_ms: 6,
      max_ms: 40,
      p50: 3.8,
      p75: 5.1,
      p90: 9.4,
      p95: 14,
      p99: 38,
      avg_rows: 2.2,
      rows: 87,
    },
    series,
    versions:
      version === null
        ? [
            { version: 2, runs: series.map((p) => p.runs - 5 * Number(p.runs > 0)) },
            { version: 1, runs: series.map((p) => 5 * Number(p.runs > 0)) },
          ]
        : [{ version, runs: series.map((p) => p.runs) }],
    callers: [
      {
        caller: 'partner',
        runs: 30,
        errors: 0,
        avg_ms: 4,
        avg_rows: 2,
        last_run_at: '2026-10-03T23:20:00+00:00',
      },
      {
        caller: 'jwt:alice@example.com',
        runs: 10,
        errors: 1,
        avg_ms: 12,
        avg_rows: 3,
        last_run_at: '2026-10-03T23:10:00+00:00',
      },
    ],
    other_callers: { callers: 0, runs: 0 },
    sources: [
      { source: 'rest', runs: 32, errors: 1, avg_ms: 7 },
      { source: 'mcp', runs: 8, errors: 0, avg_ms: 3 },
    ],
  };
}

/** Every query's Metrics (GET /api/v1/metrics) for the window asked: films' figures as queryMetrics() has them, split
 * between two APIs - films and rentals - with two more past the top. */
export function runMetrics(search: URLSearchParams) {
  const rest: Partial<ReturnType<typeof queryMetrics>> = { ...queryMetrics(search) };
  delete rest.query;
  delete rest.version;
  delete rest.versions;
  const api = (query: string, runs: number, errors: number, p95: number, last: string | null) => ({
    query,
    runs,
    errors,
    availability: runs ? Math.round((1000 * (runs - errors)) / runs) / 10 : null,
    avg_ms: p95 / 2,
    max_ms: p95 * 2,
    p50: p95 / 3,
    p75: p95 / 2,
    p90: p95 * 0.8,
    p95,
    p99: p95 * 1.5,
    avg_rows: 2,
    rows: runs * 2,
    last_run_at: last,
  });
  return {
    ...rest,
    queries: [
      api('films', 30, 0, 7.5, '2026-10-03T23:20:00+00:00'),
      api('rentals', 8, 1, 30, '2026-10-03T23:10:00+00:00'),
    ],
    other_queries: { queries: 2, runs: 2 },
  };
}
