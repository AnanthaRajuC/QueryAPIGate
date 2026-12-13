// What the server is doing now, from /metrics read every few seconds: each read a snapshot of its counters, and the
// rates between snapshots. /metrics holds this process's totals since it started and no history, so the history is
// the snapshots this tab has taken - the last five minutes of them. Home, the sidebar's card and a query's Flow Diagram tab
// read the same poll (app/live.ts).

import { isApiCall, metricGauge, metricSum, type Reading, type Series } from './metrics';

/** Calls and how they ended: `failed` on the server's side (5xx), `limited` refused by a rate limit (429); and for a
 * saved query, what its response cache did - `hits` answered from it, `misses` asked the database and kept. */
export interface Tally {
  calls: number;
  failed: number;
  limited: number;
  hits: number;
  misses: number;
}

/** A tally of nothing. */
export const NO_CALLS: Tally = { calls: 0, failed: 0, limited: 0, hits: 0, misses: 0 };

/** The calls of a cached query its cache answered, as a share of those that went through it; null for none. */
export const hitShare = (t: Tally | undefined) =>
  t && t.hits + t.misses > 0 ? t.hits / (t.hits + t.misses) : null;

/** One read of /metrics. A Reading (when, which process, its API calls), and what the screens draw from. */
export interface Snapshot extends Reading {
  failed: number;
  refused: number;
  limited: number;
  /** Ad-hoc SQL and MongoDB: /execute_sql, /execute_mongo and MCP's execute_sql tool. */
  adhoc: number;
  cacheHits: number;
  cacheMisses: number;
  /** API calls by duration: how many took at most each of LATENCY_EDGES, then all of them (+Inf). Cumulative. */
  latency: number[];
  /** In the tab's workspace, by name: a saved query's calls, a caller's (key, `admin`, `jwt`, `-`), and the
   * queries run on a connection. */
  byQuery: Record<string, Tally>;
  byKey: Record<string, Tally>;
  byConnection: Record<string, Tally>;
  active: number;
  poolActive: number;
  poolIdle: number;
  historyPending: number;
  historyDropped: number;
  dataplaneServed: number;
}

const ADHOC_ENDPOINTS = new Set([
  'api.execute_sql_endpoint',
  'api.execute_mongo_endpoint',
  'mcp.execute_sql',
]);

/** metrics.py _BUCKETS: the latency histograms' edges, in seconds. */
export const LATENCY_EDGES = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

/** How long snapshots are kept: the longest window a chart shows, and a little. */
export const KEEP = 5 * 60_000 + 15_000;

/** A label's name in `workspace`, or null for another workspace's: /metrics qualifies a name outside `default` -
 * `team-b/partner` - and leaves `default`'s as they are (metrics.py _in_workspace()). */
export function localName(label: string | undefined, workspace: string): string | null {
  if (label === undefined) return null;
  if (workspace === 'default') return label.includes('/') ? null : label;
  return label.startsWith(workspace + '/') ? label.slice(workspace.length + 1) : null;
}

const add = (into: Record<string, Tally>, name: string, value: number, status: string, cache?: string) => {
  const t = (into[name] ??= { ...NO_CALLS });
  t.calls += value;
  if (status.startsWith('5')) t.failed += value;
  if (status === '429' || status === 'rate_limited') t.limited += value;
  if (cache === 'hit') t.hits += value;
  if (cache === 'miss') t.misses += value;
};

/** A snapshot of `series`, read at `at` (ms) from the process that started at `started` (s). */
export function snapshot(series: Series[], at: number, workspace: string): Snapshot {
  const status = (labels: Record<string, string>) => labels.status ?? '';
  const api = (match?: (s: string) => boolean) =>
    metricSum(
      series,
      'queryapigate_requests_total',
      (labels) => isApiCall(labels) && (!match || match(status(labels))),
    );
  const latency = LATENCY_EDGES.map(() => 0).concat(0);
  const byQuery: Record<string, Tally> = {};
  const byKey: Record<string, Tally> = {};
  const byConnection: Record<string, Tally> = {};
  for (const s of series) {
    if (s.name === 'queryapigate_request_duration_seconds_bucket' && isApiCall(s.labels)) {
      const le = s.labels.le === '+Inf' ? LATENCY_EDGES.length : LATENCY_EDGES.indexOf(Number(s.labels.le));
      if (le >= 0) latency[le]! += s.value;
    } else if (s.name === 'queryapigate_saved_query_calls_total') {
      const name = localName(s.labels.query, workspace);
      if (name !== null) add(byQuery, name, s.value, status(s.labels), s.labels.cache);
    } else if (s.name === 'queryapigate_requests_total' && isApiCall(s.labels)) {
      const name = localName(s.labels.key, workspace);
      if (name !== null) add(byKey, name, s.value, status(s.labels));
    } else if (s.name === 'queryapigate_queries_total') {
      const name = localName(s.labels.connection, workspace);
      if (name !== null) add(byConnection, name, s.value, status(s.labels) === 'error' ? '500' : '200');
    }
  }
  return {
    at,
    started: metricGauge(series, 'process_start_time_seconds'),
    calls: api(),
    failed: api((s) => s.startsWith('5')),
    refused: api((s) => s.startsWith('4')),
    limited: metricSum(series, 'queryapigate_rate_limit_rejections_total'),
    adhoc: metricSum(
      series,
      'queryapigate_requests_total',
      (labels) => isApiCall(labels) && ADHOC_ENDPOINTS.has(labels.endpoint ?? ''),
    ),
    cacheHits: metricSum(series, 'queryapigate_cache_hits_total'),
    cacheMisses: metricSum(series, 'queryapigate_cache_misses_total'),
    latency,
    byQuery,
    byKey,
    byConnection,
    active: metricGauge(series, 'queryapigate_active_queries'),
    poolActive: metricGauge(series, 'queryapigate_pool_active_connections'),
    poolIdle: metricGauge(series, 'queryapigate_pool_idle_connections'),
    historyPending: metricGauge(series, 'queryapigate_history_pending'),
    historyDropped: metricSum(series, 'queryapigate_history_runs_total', (l) => l.outcome === 'dropped'),
    dataplaneServed: metricSum(series, 'queryapigate_dataplane_served_total'),
  };
}

/** The snapshots kept after `next`: the last KEEP of them. */
export function keep(snaps: Snapshot[], next: Snapshot): Snapshot[] {
  return [...snaps.filter((s) => next.at - s.at <= KEEP), next];
}

/** The two snapshots a window's rates come from: the last, and the earliest of the same process within `ms` of it -
 * two instances behind one address each count from their own start. Null until there are two. */
export function span(snaps: Snapshot[], ms: number, end = snaps.length - 1): [Snapshot, Snapshot] | null {
  const last = snaps[end];
  if (!last) return null;
  for (let i = 0; i < end; i++) {
    const s = snaps[i]!;
    if (s.started === last.started && last.at - s.at <= ms && s.calls <= last.calls) return [s, last];
  }
  return null;
}

/** The quantile `q` of the calls between two cumulative latency counts, in ms - as Prometheus' histogram_quantile()
 * reads a histogram: within its bucket, in proportion. Null without calls. */
export function quantile(q: number, from: number[], to: number[]): number | null {
  const counts = to.map((c, i) => c - (from[i] ?? 0));
  const total = counts.at(-1) ?? 0;
  if (total <= 0) return null;
  const rank = q * total;
  for (let i = 0; i < LATENCY_EDGES.length; i++) {
    if (counts[i]! >= rank) {
      const lower = i ? LATENCY_EDGES[i - 1]! : 0;
      const below = i ? counts[i - 1]! : 0;
      const inBucket = counts[i]! - below;
      const share = inBucket > 0 ? (rank - below) / inBucket : 1;
      return 1000 * (lower + (LATENCY_EDGES[i]! - lower) * share);
    }
  }
  return 1000 * LATENCY_EDGES.at(-1)!; // beyond the last edge: at least that
}

const minus = (a: Record<string, Tally>, b: Record<string, Tally>) => {
  const out: Record<string, Tally> = {};
  for (const [name, t] of Object.entries(a)) {
    const was = b[name] ?? NO_CALLS;
    const d = {
      calls: t.calls - was.calls,
      failed: t.failed - was.failed,
      limited: t.limited - was.limited,
      hits: t.hits - was.hits,
      misses: t.misses - was.misses,
    };
    if (d.calls > 0) out[name] = d;
  }
  return out;
};

/** What happened in a window: its calls and how they ended, latency, the cache, and the same by query, caller and
 * connection - counts in the window, `seconds` long. */
export interface Window {
  seconds: number;
  calls: number;
  failed: number;
  refused: number;
  limited: number;
  adhoc: number;
  cacheHits: number;
  cacheMisses: number;
  dropped: number;
  served: number;
  p50: number | null;
  p95: number | null;
  byQuery: Record<string, Tally>;
  byKey: Record<string, Tally>;
  byConnection: Record<string, Tally>;
}

/** The last `ms` of the snapshots, or what there is of it; null until two snapshots of one process. */
export function windowOf(snaps: Snapshot[], ms: number): Window | null {
  const pair = span(snaps, ms);
  if (!pair) return null;
  const [a, b] = pair;
  return {
    seconds: (b.at - a.at) / 1000,
    calls: b.calls - a.calls,
    failed: b.failed - a.failed,
    refused: b.refused - a.refused,
    limited: b.limited - a.limited,
    adhoc: b.adhoc - a.adhoc,
    cacheHits: b.cacheHits - a.cacheHits,
    cacheMisses: b.cacheMisses - a.cacheMisses,
    dropped: b.historyDropped - a.historyDropped,
    served: b.dataplaneServed - a.dataplaneServed,
    p50: quantile(0.5, a.latency, b.latency),
    p95: quantile(0.95, a.latency, b.latency),
    byQuery: minus(b.byQuery, a.byQuery),
    byKey: minus(b.byKey, a.byKey),
    byConnection: minus(b.byConnection, a.byConnection),
  };
}

/** A per-second figure from a window's count; 0 for a window of no length. */
export const perSecond = (count: number, w: Window) => (w.seconds > 0 ? count / w.seconds : 0);

export interface Point {
  at: number;
  calls: number;
  failed: number;
  p50: number | null;
  p95: number | null;
}

/** How averaged each point of a chart is: one read alone jumps about (a data plane reports once a second). */
const SMOOTH = 10_000;

/** A chart's points over the last `ms`: at each snapshot, calls and failures a second and latency over the SMOOTH
 * before it. A restart, or another instance answering, leaves a gap rather than a spike. */
export function timeline(snaps: Snapshot[], ms: number): Point[] {
  const last = snaps.at(-1);
  if (!last) return [];
  const points: Point[] = [];
  snaps.forEach((s, i) => {
    if (last.at - s.at > ms) return;
    const pair = span(snaps, SMOOTH, i);
    if (!pair) return;
    const [a, b] = pair;
    const seconds = (b.at - a.at) / 1000;
    if (seconds <= 0) return;
    points.push({
      at: b.at,
      calls: (b.calls - a.calls) / seconds,
      failed: (b.failed - a.failed) / seconds,
      p50: quantile(0.5, a.latency, b.latency),
      p95: quantile(0.95, a.latency, b.latency),
    });
  });
  return points;
}

/** "300/hour" - a rate limit as the API writes it - as calls and seconds; null for one this can't read. */
export function parseLimit(limit: string | null | undefined): { count: number; seconds: number } | null {
  const m = /^\s*(\d+)\s*(?:\/|per)\s*(second|minute|hour|day)s?\s*$/i.exec(limit ?? '');
  if (!m) return null;
  const seconds = { second: 1, minute: 60, hour: 3600, day: 86400 }[m[2]!.toLowerCase() as 'second'];
  return { count: Number(m[1]), seconds };
}

/** 2.4 ms, 38 ms, 1.2 s */
export function msText(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 10) return `${Number(ms.toFixed(1))} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${Number((ms / 1000).toFixed(1))} s`;
}

/** Dots for a line carrying `perSecond`: one for a trickle, up to six for a flood - more would only blur. */
export const dotsFor = (perSecond: number) =>
  perSecond <= 0 ? 0 : Math.min(6, Math.max(1, Math.ceil(Math.log2(1 + perSecond))));
