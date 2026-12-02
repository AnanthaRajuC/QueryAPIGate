import { useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';

import { api, apiFetch, unwrap, type Schemas } from '@/api/client';
import { useAllQueries, useApiKeys, useConnections, useRoles } from '@/app/data';
import { Loading, useFeedback } from '@/app/feedback';
import { useMetricsSeries, usePoolPoll } from '@/app/metrics';
import { StatTile } from '@/components/StatTile';
import { apiCallCounts, metricGauge, metricSum } from '@/lib/metrics';
import { alertTab, useAlertFeed } from '@/app/alerts';
import { Time } from '@/components/Time';

// Home: the gateway at a glance. Under the title, its health in one line (the Alerts screen's feed); beside it, the
// actions that start something - New connection, API Designer, New API. Then the stat tiles, Recent activity, and
// Recent API requests / Slowest queries - kept live from GET /events while the screen is open, with a 5s poll if the
// stream can't be reached.

// The forms open in the drawer, loaded on first use: the query form carries the SQL editor.
const QueryForm = lazy(() => import('@/features/repository/forms').then((m) => ({ default: m.QueryForm })));
const ConnectionForm = lazy(() =>
  import('@/features/connections/ConnectionsPage').then((m) => ({ default: m.ConnectionForm })),
);

type Run = Schemas['HistoryEntry'];

/** Which screen an audit action most likely belongs to - a substring match, good enough for "go look". */
function activityTarget(action: string) {
  if (action.includes('connection')) return '/connections';
  if (action.includes('query') || action.includes('sql') || action.includes('collection')) return '/queries';
  if (action.includes('key')) return '/api-keys';
  if (action.includes('role')) return '/roles';
  return '/audit-log';
}

function tone(action: string) {
  if (/^(create|load|save)/.test(action)) return 'ok';
  if (/^(delete|unload|revoke)/.test(action)) return 'bad';
  return '';
}

/** What an ad-hoc run shows in place of a query name: the start of its SQL, or that it wasn't kept. */
function adhocLabel(run: Run) {
  if (run.sql) return run.sql.length > 60 ? run.sql.slice(0, 60) + '…' : run.sql;
  return run.sql_sha256
    ? 'sql ' + run.sql_sha256.slice(0, 12)
    : String(run.mongo_collection ?? 'SQL not kept');
}

async function runs(limit: number): Promise<Run[]> {
  return unwrap(await api.GET('/api/v1/history', { params: { query: { limit } } })).items;
}

/** GET /events while Home is open: any run refreshes the requests panel. A stream that can't be reached (or
 * drops) falls back to polling every 5s, so the panel never just goes quiet. */
function useLiveRuns() {
  const client = useQueryClient();
  useEffect(() => {
    const controller = new AbortController();
    let poll: ReturnType<typeof setInterval> | null = null;
    const refresh = () => void client.invalidateQueries({ queryKey: ['home', 'runs'] });
    (async () => {
      try {
        const response = await apiFetch('/events?type=query.run', { signal: controller.signal });
        if (!response.ok || !response.body) throw new Error('stream unavailable');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const parts = buffer.split('\n\n');
          buffer = parts.pop() ?? '';
          if (parts.some((part) => part.startsWith('data: '))) refresh();
        }
      } catch {
        // falls through to the poll
      }
      if (!controller.signal.aborted) poll = setInterval(refresh, 5000);
    })();
    return () => {
      controller.abort();
      if (poll) clearInterval(poll);
    };
  }, [client]);
}

export function HomePage() {
  const navigate = useNavigate();
  const { openDrawer } = useFeedback();
  const connections = useConnections();
  const queries = useAllQueries();
  const keys = useApiKeys();
  const roles = useRoles();
  const metrics = useMetricsSeries();
  const pool = usePoolPoll(metrics.isSuccess);
  const audit = useQuery({
    queryKey: ['audit'],
    queryFn: async () => unwrap(await api.GET('/api/v1/audit')),
    retry: false,
  });
  useLiveRuns();

  // Every tile from the 2-second poll once it has answered: the first read alone left them as they were when the page
  // opened, until a reload.
  const live = pool.data ?? metrics.data ?? [];
  const conns = connections.data ?? [];
  const calls = apiCallCounts(live);
  const errorRate = calls.total ? (100 * calls.serverErrors) / calls.total : 0;
  const rejections = metricSum(live, 'queryapigate_rate_limit_rejections_total');

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <h1>Home</h1>
          <HealthLine />
        </div>
        <span className="spacer" />
        <div className="home-actions">
          <button
            type="button"
            className="btn"
            onClick={() => {
              navigate('/connections');
              openDrawer({
                title: 'New connection',
                kicker: 'POST /api/v1/connections',
                content: (
                  <Suspense fallback={<Loading />}>
                    <ConnectionForm />
                  </Suspense>
                ),
              });
            }}
          >
            New connection
          </button>
          <button type="button" className="btn" onClick={() => navigate('/designer')}>
            API Designer
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              navigate('/queries');
              openDrawer({
                title: 'New API',
                kicker: 'POST /api/v1/queries',
                content: (
                  <Suspense fallback={<Loading />}>
                    <QueryForm />
                  </Suspense>
                ),
              });
            }}
          >
            New API
          </button>
        </div>
      </div>
      <div id="home-stats">
        {/* what the gateway is doing now: live numbers, as tinted tiles that wrap rather than leave gaps */}
        <div className="stat-tiles home-tiles">
          <StatTile
            label="API calls"
            value={calls.total}
            live
            title="Calls to /q/, /execute_sql, /execute_mongo and MCP tools since the server started - not the Console's own requests"
          />
          <StatTile
            label="Error rate"
            value={errorRate.toFixed(1) + '%'}
            warn={errorRate >= 5}
            live
            title={`Calls that failed on the server's side (5xx): ${calls.serverErrors} of ${calls.total}. Refused for the caller's own mistake (4xx - a bad parameter, no key, a rate limit): ${calls.clientErrors}.`}
          />
          <StatTile label="Active queries" value={metricGauge(live, 'queryapigate_active_queries')} live />
          <div className="stat-tile">
            <div className="label">
              Pool connections
              <span className="live-dot" title="Updates every 2s" />
            </div>
            <div className="value home-pool">
              <span>
                <span id="home-pool-active">{metricGauge(live, 'queryapigate_pool_active_connections')}</span>{' '}
                <small>active</small>
              </span>
              <span>
                <span id="home-pool-idle">{metricGauge(live, 'queryapigate_pool_idle_connections')}</span>{' '}
                <small>idle</small>
              </span>
            </div>
          </div>
          <StatTile label="Rate limit rejections" value={rejections} warn={rejections > 0} live />
        </div>
        {/* what is configured: counts, each a link to where it is managed */}
        <nav className="home-inventory" aria-label="Configured">
          <Link to="/connections" title="Active connections, of all of them">
            Connections <b>{`${conns.filter((c) => c.active).length} / ${conns.length}`}</b>
          </Link>
          <Link to="/queries">
            APIs <b>{queries.data?.length ?? 0}</b>
          </Link>
          <Link to="/api-keys">
            API keys <b>{Object.keys(keys.data ?? {}).length}</b>
          </Link>
          <Link to="/roles">
            Roles <b>{Object.keys(roles.data ?? {}).length}</b>
          </Link>
        </nav>
      </div>
      {/* the requests table, and a narrow column of recent activity beside it - under it when narrow */}
      <div className="home-main">
        <Requests />
        <section id="home-activity" aria-label="Recent activity">
          <div className="home-section-head">
            <h2>Recent activity</h2>
            <span className="spacer" />
            <Link className="health-link" to="/audit-log">
              Audit log
            </Link>
          </div>
          {(audit.data?.items ?? []).length ? (
            audit.data!.items.slice(0, 5).map((e, i) => (
              <div key={i} className="home-activity-item">
                <div>
                  <span className={'tag act ' + tone(e.action)}>{e.action || ''}</span>
                  <Link className="run-query" to={activityTarget(e.action)}>
                    {e.target || '(unknown)'}
                  </Link>
                </div>
                <Time value={e.timestamp} fallback={<time />} short />
              </div>
            ))
          ) : (
            <p className="home-activity-empty">No administrative changes recorded yet.</p>
          )}
        </section>
      </div>
    </>
  );
}

const SEVERITY_RANK = { critical: 0, warning: 1, info: 2 } as const;

/** The gateway's health, in one line under the title: the Alerts screen's feed - checking, unreadable without the
 * admin key, all clear, or its most pressing alert (critical, then warning) with how many more there are. A link to
 * Alerts says what it holds: "All N alerts" past one, "Open alerts" when any is urgent. */
function HealthLine() {
  const navigate = useNavigate();
  const { query, active, urgent } = useAlertFeed();
  const alertsLink = (label: string) => (
    <button type="button" className="health-link" onClick={() => navigate('/alerts')}>
      {label}
    </button>
  );
  if (query.isError)
    return (
      <div className="health-line" id="home-health">
        <span className="dim">Alerts need the admin key.</span>
      </div>
    );
  if (!query.data)
    return (
      <div className="health-line" id="home-health">
        <span className="dim">Checking…</span>
      </div>
    );
  if (!active.length)
    return (
      <div className="health-line" id="home-health">
        <span className="tag health-ok">OK</span>
        <span>No issues detected.</span>
        {alertsLink('Alerts')}
      </div>
    );
  const first = [...active].sort(
    (a, b) => (SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3),
  )[0]!;
  const tone = first.severity === 'critical' ? 'danger' : first.severity === 'warning' ? 'warn' : 'ok';
  const more = active.length - 1;
  return (
    <div className={'health-line ' + tone} id="home-health">
      <span className={'tag health-' + tone}>
        {first.severity === 'critical' ? 'Critical' : first.severity === 'warning' ? 'Warning' : 'Info'}
      </span>
      <button
        type="button"
        className={'health-link health-text-' + tone}
        onClick={() => navigate('/alerts/' + alertTab(first.kind))}
      >
        {first.title}
      </button>
      {more > 0 && <span className="dim">and {more === 1 ? '1 more' : `${more} more`}</span>}
      {alertsLink(more > 0 ? `All ${active.length} alerts` : urgent ? 'Open alerts' : 'Alerts')}
    </div>
  );
}

// Which view the requests panel shows, kept while the page lives - as the classic tab did.
let requestsView: 'recent' | 'slowest' = 'recent';
const rememberView = (view: 'recent' | 'slowest') => {
  requestsView = view;
};

/** How many runs the table shows before "Show more" - enough to read at a glance, with the page on one screen. */
const SHOWN = 8;

/** Recent API requests (the newest 20 runs) and Slowest queries (the 10 slowest of the newest 1000): the first 8, and
 * the rest behind Show more. A run that failed says so in words as well as colour. */
function Requests() {
  const queries = useAllQueries();
  const [view, setViewState] = useState(requestsView);
  const [all, setAll] = useState(false);
  const setView = (next: 'recent' | 'slowest') => {
    rememberView(next);
    setViewState(next);
  };
  const recent = useQuery({ queryKey: ['home', 'runs', 'recent'], queryFn: () => runs(20), retry: false });
  const wide = useQuery({
    queryKey: ['home', 'runs', 'window'],
    queryFn: () => runs(1000),
    retry: false,
    enabled: view === 'slowest',
  });
  const connectionOf = (name: string) => queries.data?.find((q) => q.name === name)?.connection_name ?? '';

  const loaded =
    view === 'recent'
      ? (recent.data ?? [])
      : (wide.data ?? [])
          .filter((e) => e.duration_ms !== undefined && e.duration_ms !== null)
          .sort((a, b) => (b.duration_ms ?? 0) - (a.duration_ms ?? 0))
          .slice(0, 10);
  const rows = all ? loaded : loaded.slice(0, SHOWN);
  const pending = view === 'recent' ? recent.isPending : wide.isPending;

  let table: React.ReactNode;
  if (pending) table = <Loading />;
  else if (!rows.length)
    table =
      view === 'recent' ? (
        <div className="empty">
          <strong>No saved-query runs recorded yet</strong>
          <span>Runs of a saved query through /q/&lt;name&gt;, and ad-hoc SQL, show up here.</span>
        </div>
      ) : (
        <div className="empty">
          <strong>No timed runs recorded yet</strong>
          <span>Shows up once a query has run at least once.</span>
        </div>
      );
  else
    table = (
      <div className="home-requests-scroll">
        <table className="grid home-requests">
          <thead>
            <tr>
              <th>Time</th>
              <th>Query</th>
              <th>Connection</th>
              <th>Caller</th>
              <th className="num">Rows</th>
              <th className="num">Duration</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e, i) => {
              const ok = e.status === 'success';
              return (
                <tr key={i} className={ok ? undefined : 'failed'}>
                  <td className="when">
                    {ok ? (
                      <span className="run-mark ok" role="img" aria-label="Succeeded" />
                    ) : (
                      <span className="run-mark bad" aria-hidden="true" />
                    )}
                    <Time value={e.executed_at} fallback="" short />
                    {!ok && (
                      <span className="run-failed" title={String(e.status ?? '')}>
                        Failed
                      </span>
                    )}
                  </td>
                  <td>
                    {e.query === null ? (
                      // ad-hoc SQL (BACKLOG #62): no saved query to open - its SQL, as history keeps it
                      <span title={e.sql ?? undefined}>
                        <span className="tag">ad-hoc</span>{' '}
                        <span className="mono dim adhoc-sql">{adhocLabel(e)}</span>
                      </span>
                    ) : (
                      <Link
                        className="run-query"
                        to={`/queries/${encodeURIComponent(e.query!)}`}
                        state={{ tab: 'history', version: e.version }}
                      >
                        {e.query}
                      </Link>
                    )}
                  </td>
                  <td className="dim">{e.connection_name ?? (e.query ? connectionOf(e.query) : '')}</td>
                  <td className="dim">{String(e.key_name ?? '')}</td>
                  <td className="num">{e.rows === undefined || e.rows === null ? '—' : String(e.rows)}</td>
                  <td className="num">
                    {e.duration_ms === undefined || e.duration_ms === null ? '' : e.duration_ms + ' ms'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );

  return (
    <section
      id="home-requests-panel"
      aria-label={view === 'recent' ? 'Recent API requests' : 'Slowest queries'}
    >
      <div className="home-section-head">
        <h2>{view === 'recent' ? 'Recent API requests' : 'Slowest queries'}</h2>
        <div className="seg" role="group" aria-label="Show">
          {(['recent', 'slowest'] as const).map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              className={view === v ? 'on' : undefined}
              onClick={() => setView(v)}
            >
              {v === 'recent' ? 'Recent' : 'Slowest'}
            </button>
          ))}
        </div>
        <span className="spacer" />
        {loaded.length > SHOWN && (
          <button type="button" className="btn-text" aria-expanded={all} onClick={() => setAll((a) => !a)}>
            {all ? 'Show fewer' : `Show ${loaded.length - SHOWN} more`}
          </button>
        )}
      </div>
      {table}
    </section>
  );
}
