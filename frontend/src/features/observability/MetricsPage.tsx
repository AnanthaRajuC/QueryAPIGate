import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';

import { useConnections } from '@/app/data';
import { Empty, Loading } from '@/app/feedback';
import { useLive } from '@/app/live';
import { useMetricsSeries, usePoolPoll, useRunMetrics, type RunMetrics } from '@/app/metrics';
import { FullViewButton } from '@/components/FullViewButton';
import {
  ActivityCard,
  AvailabilityCard,
  Callers,
  DetailNote,
  DoorsTable,
  PerformanceCard,
  SectionHead,
  SectionIcon,
  ShareBars,
  ShareSub,
  RangePicker,
  WindowRange,
} from '@/components/RunCharts';
import { SideTabs } from '@/components/SideTabs';
import { StatTile } from '@/components/StatTile';
import { NoMatches, SortHeader, TableFilter } from '@/components/TableControls';
import { useTableControls, type Column } from '@/components/useTableControls';
import { metricGauge, metricGroupSum, metricSum } from '@/lib/metrics';
import { PageTitle } from '@/components/PageTitle';
import { Time } from '@/components/Time';
import { useFullViewHere } from '@/lib/flowFull';
import {
  availabilityTone,
  formatMs,
  formatPercent,
  rangeText,
  runsText,
  useMetricsRange,
  ZoomContext,
} from '@/lib/runMetrics';

// Observability's Metrics: every saved query of the workspace together, as a query's own Metrics tab shows one - tabs
// down the left (Performance, Availability, Activity, APIs, Callers, Served by), each section alone, over 24 hours, 7,
// 30 or 90 days or a custom range (?window=, ?from=&to=). Read from every run counted by the hour (GET /api/v1/metrics,
// runcounts.metrics()) - on PostgreSQL, every instance's - with the same charts (components/RunCharts.tsx). APIs is
// every query's own figures, sortable.
// Live is the classic Metrics screen (ui.py #tab-metrics): this process's totals since it started, from /metrics -
// the two pool tiles refresh every 2s, the rest on Refresh. The section picked is ?section= (performance by default).

/** One card of horizontal bars: label, a track filled in proportion to the largest value, and the number. */
function BarCard({
  title,
  rows,
  colorOf,
}: {
  title: string;
  rows: { label: string; value: number }[];
  colorOf: (label: string) => string;
}) {
  const max = rows.reduce((m, r) => Math.max(m, r.value), 0);
  return (
    <div className="chart-card">
      <h3>{title}</h3>
      {rows.map((r) => (
        <div key={r.label} className="bar-row">
          <span className="bl">{r.label}</span>
          <div className="bar-track">
            <div
              className="bar-fill"
              style={{
                width: (r.value ? Math.max(1, (100 * r.value) / max) : 0) + '%',
                background: colorOf(r.label),
              }}
            />
          </div>
          <span className="bv">{String(r.value)}</span>
        </div>
      ))}
    </div>
  );
}

type ConnectionMetrics = {
  connection: string;
  queries: number;
  errors: number;
  avgMs: number | null;
  rows: number;
};

const METRIC_COLUMNS: Column<ConnectionMetrics>[] = [
  { key: 'connection', label: 'Connection', sort: (r) => r.connection },
  { key: 'queries', label: 'Queries', className: 'num', sort: (r) => r.queries },
  { key: 'errors', label: 'Errors', className: 'num', sort: (r) => r.errors },
  { key: 'latency', label: 'Avg latency', className: 'num', sort: (r) => r.avgMs },
  { key: 'rows', label: 'Rows returned', className: 'num', sort: (r) => r.rows },
];

const metricText = (r: ConnectionMetrics) => [r.connection];

/** Each connection's totals since this process started, sortable and filterable. */
function ConnectionMetricsTable({ items }: { items: ConnectionMetrics[] }) {
  const table = useTableControls(items, { columns: METRIC_COLUMNS, text: metricText });
  return (
    <div className="panel" id="metrics-connections" style={{ overflowX: 'auto' }}>
      <div className="panel-bar">
        <span className="spacer" />
        <TableFilter
          controls={table}
          id="metrics-filter"
          placeholder="Filter connections…"
          label="Filter connections"
        />
      </div>
      <table className="grid">
        <thead>
          <tr>
            {table.columns.map((c) => (
              <SortHeader key={c.key} controls={table} column={c} />
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((r) => (
            <tr key={r.connection}>
              <td>
                <span className="name">{r.connection}</span>
              </td>
              <td className="mono num">{String(r.queries)}</td>
              <td className="mono num">{String(r.errors)}</td>
              <td className="mono num">{r.avgMs === null ? '—' : r.avgMs + ' ms'}</td>
              <td className="mono num">{String(r.rows)}</td>
            </tr>
          ))}
          {!table.rows.length && <NoMatches controls={table} span={METRIC_COLUMNS.length} />}
        </tbody>
      </table>
    </div>
  );
}

const STATUS_COLOR: Record<string, string> = {
  '2xx': 'var(--accent)',
  '3xx': 'var(--accent)',
  '4xx': 'var(--warn)',
  '5xx': 'var(--danger)',
};

function useAge(at: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  if (!at) return '';
  const secs = Math.round((Math.max(now, at) - at) / 1000);
  return secs < 5
    ? 'Updated just now'
    : 'Updated ' + (secs < 90 ? secs + 's' : Math.round(secs / 60) + ' min') + ' ago';
}

function LiveSection() {
  const metrics = useMetricsSeries();
  const pool = usePoolPoll(metrics.isSuccess); // just the two pool gauges - the rest stays as loaded until Refresh
  const connections = useConnections();
  const age = useAge(metrics.dataUpdatedAt);

  let body: React.ReactNode;
  if (metrics.isPending) {
    body = <Loading text="Loading metrics…" />;
  } else if (metrics.isError) {
    body = (
      <div className="empty">
        <strong>Couldn’t load metrics</strong>
        <button type="button" className="btn sm" onClick={() => metrics.refetch()}>
          Retry
        </button>
      </div>
    );
  } else {
    const series = metrics.data;
    const live = pool.data ?? series;
    const totalRequests = metricSum(series, 'queryapigate_requests_total');
    const byStatusClass: Record<string, number> = {};
    series
      .filter((s) => s.name === 'queryapigate_requests_total')
      .forEach((s) => {
        const cls = (s.labels.status || '?').charAt(0) + 'xx';
        byStatusClass[cls] = (byStatusClass[cls] ?? 0) + s.value;
      });
    const errorCount = (byStatusClass['4xx'] ?? 0) + (byStatusClass['5xx'] ?? 0);
    const errorRate = totalRequests ? (100 * errorCount) / totalRequests : 0;
    const statusRows = ['2xx', '3xx', '4xx', '5xx']
      .map((c) => ({ label: c, value: byStatusClass[c] ?? 0 }))
      .filter((r) => r.value > 0);
    const byConnection = metricGroupSum(series, 'queryapigate_queries_total', 'connection');
    const allNames = [
      ...new Set([...(connections.data ?? []).map((c) => c.name), ...Object.keys(byConnection)]),
    ].sort();
    const connRows = allNames.map((c) => ({ label: c, value: byConnection[c] ?? 0 }));
    const errorsByConnection = metricGroupSum(
      series.filter((s) => s.labels.status === 'error'),
      'queryapigate_queries_total',
      'connection',
    );
    const rowsByConnection = metricGroupSum(series, 'queryapigate_rows_returned_total', 'connection');
    const sumByConn = metricGroupSum(series, 'queryapigate_query_duration_seconds_sum', 'connection');
    const countByConn = metricGroupSum(series, 'queryapigate_query_duration_seconds_count', 'connection');
    const connMetrics: ConnectionMetrics[] = Object.keys(byConnection)
      .sort()
      .map((c) => {
        const count = countByConn[c] ?? 0;
        return {
          connection: c,
          queries: byConnection[c] ?? 0,
          errors: errorsByConnection[c] ?? 0,
          avgMs: count ? Math.round((1000 * (sumByConn[c] ?? 0)) / count) : null,
          rows: rowsByConnection[c] ?? 0,
        };
      });
    body = (
      <>
        <div className="stat-tiles">
          <StatTile label="Requests" value={totalRequests} />
          <StatTile label="Error rate" value={errorRate.toFixed(1) + '%'} warn={errorRate >= 5} />
          <StatTile label="Active queries" value={metricGauge(series, 'queryapigate_active_queries')} />
          <StatTile
            label="Pool active connections"
            value={metricGauge(live, 'queryapigate_pool_active_connections')}
            id="metrics-pool-active"
            live
          />
          <StatTile
            label="Pool idle connections"
            value={metricGauge(live, 'queryapigate_pool_idle_connections')}
            id="metrics-pool-idle"
            live
          />
          <StatTile
            label="Rate limit rejections"
            value={metricGauge(series, 'queryapigate_rate_limit_rejections_total')}
          />
          <StatTile
            label="Query share refusals"
            value={metricSum(series, 'queryapigate_query_share_refused_total')}
            id="metrics-share-refused"
            title="Calls refused with 503 query_share: a slow saved query already held its share of the threads (QUERYAPIGATE_QUERY_SHARE)"
          />
          <StatTile label="Rows returned" value={metricSum(series, 'queryapigate_rows_returned_total')} />
        </div>
        <div className="metrics-charts">
          {statusRows.length ? (
            <BarCard title="Requests by status" rows={statusRows} colorOf={(l) => STATUS_COLOR[l]!} />
          ) : null}
          {connRows.length ? (
            <BarCard title="Queries by connection" rows={connRows} colorOf={() => 'var(--accent)'} />
          ) : null}
        </div>
        {connMetrics.length ? <ConnectionMetricsTable items={connMetrics} /> : null}
      </>
    );
  }

  return (
    <section id="qm-live" role="tabpanel" aria-labelledby="qm-tab-live">
      <SectionHead id="live" title="Live">
        This server process since it started, from its <code>/metrics</code> - with several instances, this
        one only. The two pool tiles refresh every 2 seconds, the rest on Refresh. For trends across every
        instance, scrape each one&apos;s <code>/metrics</code> with Prometheus and import the bundled Grafana
        dashboard.
      </SectionHead>
      <div className="qm-toolbar">
        <span className="spacer" />
        <span className="updated" id="metrics-updated">
          {age}
        </span>
        <button id="refresh-metrics" type="button" className="btn sm" onClick={() => void metrics.refetch()}>
          Refresh
        </button>
      </div>
      <div id="metrics-body">{body}</div>
    </section>
  );
}

const SECTIONS = [
  { id: 'performance', label: 'Performance' },
  { id: 'availability', label: 'Availability' },
  { id: 'activity', label: 'Activity' },
  { id: 'apis', label: 'APIs' },
  { id: 'callers', label: 'Callers' },
  { id: 'served', label: 'Served by' },
  { id: 'live', label: 'Live' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];

/** How many APIs Activity's runs by API names before the rest are one bar. */
const SHARE_ROWS = 8;

type ApiFigures = RunMetrics['queries'][number];

const API_COLUMNS: Column<ApiFigures>[] = [
  { key: 'query', label: 'API', sort: (r) => r.query },
  { key: 'share', label: 'Share' },
  { key: 'runs', label: 'Runs', className: 'num', sort: (r) => r.runs },
  { key: 'errors', label: 'Failed', className: 'num', sort: (r) => r.errors },
  { key: 'availability', label: 'Availability', className: 'num', sort: (r) => r.availability },
  { key: 'avg_ms', label: 'Avg time', className: 'num', sort: (r) => r.avg_ms },
  { key: 'p95', label: 'p95', className: 'num', sort: (r) => r.p95, title: '95% of runs finished within' },
  { key: 'avg_rows', label: 'Avg rows', className: 'num', sort: (r) => r.avg_rows },
  { key: 'last', label: 'Last run', sort: (r) => r.last_run_at },
];

const apiText = (r: ApiFigures) => [r.query];

/** Every API's own figures over the window, sortable and filterable; a name opens the API. */
function ApisTable({ data }: { data: RunMetrics }) {
  const table = useTableControls(data.queries, { columns: API_COLUMNS, text: apiText });
  const total = data.summary.runs || 1;
  if (!data.queries.length) return <p className="hint qm-empty">No API ran in this window.</p>;
  return (
    <div className="qm-card qm-table-card" id="metrics-apis">
      <div className="panel-bar">
        <span className="hint">
          {data.other_queries.queries
            ? `The ${data.queries.length} with the most runs - ${data.other_queries.queries.toLocaleString()} more ran ${runsText(data.other_queries.runs)}.`
            : `${data.queries.length} ${data.queries.length === 1 ? 'API' : 'APIs'} ran.`}
        </span>
        <span className="spacer" />
        <TableFilter
          controls={table}
          id="metrics-apis-filter"
          placeholder="Filter APIs…"
          label="Filter APIs"
        />
      </div>
      <table className="qm-table">
        <thead>
          <tr>
            {table.columns.map((c) => (
              <SortHeader key={c.key} controls={table} column={c} />
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((r) => (
            <tr key={r.query} data-api={r.query}>
              <td className="mono">
                <Link to={`/queries/${encodeURIComponent(r.query)}`} title="Open its Metrics">
                  {r.query}
                </Link>
              </td>
              <td className="qm-share">
                <div className="bar-track">
                  <div className="bar-fill" style={{ width: `${Math.max(1, (100 * r.runs) / total)}%` }} />
                </div>
                <span>{Math.round((100 * r.runs) / total)}%</span>
              </td>
              <td className="num">{r.runs.toLocaleString()}</td>
              <td className={'num' + (r.errors ? ' tone-bad' : '')}>{r.errors.toLocaleString()}</td>
              <td className={'num tone-' + availabilityTone(r)}>{formatPercent(r.availability)}</td>
              <td className="num">{formatMs(r.avg_ms)}</td>
              <td className="num">{formatMs(r.p95)}</td>
              <td className="num">{r.avg_rows === null ? '—' : r.avg_rows.toLocaleString()}</td>
              <td>{r.last_run_at ? <Time value={r.last_run_at} seconds={false} short /> : '—'}</td>
            </tr>
          ))}
          {!table.rows.length && <NoMatches controls={table} span={API_COLUMNS.length} />}
        </tbody>
      </table>
    </div>
  );
}

/** Runs by API for Activity: the busiest SHARE_ROWS, then the rest as one. */
function apiShares(data: RunMetrics) {
  const shown = data.queries.slice(0, SHARE_ROWS).map((q) => ({ label: q.query, value: q.runs }));
  const rest = data.queries.slice(SHARE_ROWS).reduce((a, q) => a + q.runs, 0) + data.other_queries.runs;
  const more = data.queries.length - shown.length + data.other_queries.queries;
  return rest ? [...shown, { label: `${more.toLocaleString()} more`, value: rest }] : shown;
}

/** Doors, then - with any cached API - what the response cache answered since the server started, every API's. */
function ServedBy({ data }: { data: RunMetrics }) {
  const live = useLive(5000);
  const snaps = live.data?.snaps;
  const last = snaps?.length ? snaps[snaps.length - 1]! : undefined;
  const tally = last
    ? Object.values(last.byQuery).reduce((a, q) => ({ hits: a.hits + q.hits, misses: a.misses + q.misses }), {
        hits: 0,
        misses: 0,
      })
    : undefined;
  return (
    <div className="qm-card">
      <DoorsTable data={data} />
      <div className="qm-sub" id="qm-cache">
        <div className="qm-sub-head">
          <h4>Response cache</h4>
          <span className="hint">since the server started - a call the cache answers isn&apos;t a run</span>
        </div>
        {tally && tally.hits + tally.misses > 0 ? (
          <ShareBars
            rows={[
              { label: 'From cache', value: tally.hits },
              { label: 'Database', value: tally.misses },
            ]}
          />
        ) : (
          <p className="hint">
            {live.data === undefined || live.data === null
              ? 'Live counts need a server-wide role that may observe.'
              : 'No cacheable calls since the server started.'}
          </p>
        )}
      </div>
    </div>
  );
}

function Sections({ data, long, shown }: { data: RunMetrics; long: string; shown: SectionId }) {
  const s = data.summary;
  return (
    <>
      <p className="qm-lead" id="qm-lead">
        <strong>{runsText(s.runs)}</strong> of every API in this workspace over {long} - every run, whether
        history kept it or not.
      </p>
      {!s.runs ? (
        <Empty title="No runs in this window">
          Runs through /q/, MCP, an export or the data plane appear here.
        </Empty>
      ) : null}

      {shown === 'performance' && (
        <section id="qm-performance" role="tabpanel" aria-labelledby="qm-tab-performance">
          <SectionHead id="performance" title="Performance">
            How long runs of every API took in the database, by percentile: p75 is the time 75% of runs
            finished within. Read from latency buckets - within a quarter of the true value. APIs has each
            one&apos;s.
          </SectionHead>
          <DetailNote data={data} />
          <PerformanceCard data={data} />
        </section>
      )}

      {shown === 'availability' && (
        <section id="qm-availability" role="tabpanel" aria-labelledby="qm-tab-availability">
          <SectionHead id="availability" title="Availability">
            The share of every API&apos;s runs that succeeded. A run fails when the database or QueryAPIGate
            errs - not when a call is refused before it runs (bad parameters, a rate limit, no access).
          </SectionHead>
          <AvailabilityCard data={data} long={long} />
        </section>
      )}

      {shown === 'activity' && (
        <section id="qm-activity" role="tabpanel" aria-labelledby="qm-tab-activity">
          <SectionHead id="activity" title="Activity">
            Runs by {data.step}, those that failed on top, the busiest APIs, and the rows a run returned.
          </SectionHead>
          <ActivityCard data={data}>
            {data.queries.length ? <ShareSub title="Runs by API" rows={apiShares(data)} wide /> : null}
          </ActivityCard>
        </section>
      )}

      {shown === 'apis' && (
        <section id="qm-apis" role="tabpanel" aria-labelledby="qm-tab-apis">
          <SectionHead id="apis" title="APIs">
            Each API&apos;s own figures over the window, the busiest first - sort by any column; a name opens
            the API, on its Metrics tab.
          </SectionHead>
          <DetailNote data={data} />
          <ApisTable data={data} />
        </section>
      )}

      {shown === 'callers' && (
        <section id="qm-callers" role="tabpanel" aria-labelledby="qm-tab-callers">
          <SectionHead id="callers" title="Callers">
            Who ran the APIs: an API key by name, or a signed-in person as jwt:&lt;subject&gt;. Forgetting a
            caller (Settings → Data protection) erases theirs.
          </SectionHead>
          <DetailNote data={data} />
          <Callers data={data} />
        </section>
      )}

      {shown === 'served' && (
        <section id="qm-served" role="tabpanel" aria-labelledby="qm-tab-served">
          <SectionHead id="served" title="Served by">
            The door each run came through: REST (/q/), MCP, an export, or the data plane.
          </SectionHead>
          <DetailNote data={data} />
          <ServedBy data={data} />
        </section>
      )}
    </>
  );
}

export function MetricsPage() {
  const [search, setSearch] = useSearchParams();
  const asked = search.get('section');
  const active: SectionId = SECTIONS.some((x) => x.id === asked) ? (asked as SectionId) : 'performance';
  const [range, setRange] = useMetricsRange();
  const runs = useRunMetrics(range);
  const full = useFullViewHere();
  const select = (id: SectionId) =>
    setSearch(
      (p) => {
        if (id === 'performance') p.delete('section');
        else p.set('section', id);
        return p;
      },
      { replace: true },
    );

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <PageTitle tab>Metrics</PageTitle>
          <span className="sub">
            Every API in this workspace, from every run counted - on PostgreSQL, every instance&apos;s. Each
            API has its own on its Metrics tab. Live is this server process since it started.
          </span>
        </div>
      </div>
      <div className="qm vtabbed" id="run-metrics">
        <SideTabs
          label="Metrics sections"
          prefix="qm"
          tabs={SECTIONS.map((x) => ({ ...x, icon: <SectionIcon id={x.id} /> }))}
          active={active}
          onSelect={select}
        />
        <div className="qm-body">
          {active === 'live' ? (
            <LiveSection />
          ) : (
            <>
              <div className="qm-toolbar">
                <RangePicker value={range} onChange={setRange} data={runs.data} />
                <span className="spacer" />
                {runs.data ? <WindowRange data={runs.data} /> : null}
                <FullViewButton full={full} what="every chart at full width" />
              </div>
              {runs.isError ? (
                <Empty title="Metrics could not be read">{String(runs.error)}</Empty>
              ) : !runs.data ? (
                <Loading />
              ) : (
                <ZoomContext.Provider value={(zoomed) => setRange(zoomed, true)}>
                  <Sections data={runs.data} long={rangeText(runs.data)} shown={active} />
                </ZoomContext.Provider>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}
