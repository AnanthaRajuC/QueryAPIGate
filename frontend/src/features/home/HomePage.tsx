import { useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';

import { api, unwrap, type Schemas } from '@/api/client';
import { useAllQueries, useApiKeys, useConnections, useRoles } from '@/app/data';
import { Loading, useFeedback } from '@/app/feedback';
import { useRunEvents } from '@/app/events';
import { useLive } from '@/app/live';
import { useAlertFeed } from '@/app/alerts';
import { Time } from '@/components/Time';

import { BusiestApis, DataFlow, HealthBanner, LiveCharts, LiveTiles, NearLimits, ServerHealth } from './live';

// Home: the gateway at a glance, live. Beside the title, the actions that start something - New connection, API
// Designer, New API. Under it, its health in one sentence; then, for a role that may read /metrics, the numbers now,
// where the traffic flows, throughput and latency over the last minutes, the busiest APIs and the server's own health
// (./live.tsx, from /metrics every 2 seconds). Then what's configured, Recent API requests / Slowest queries - kept
// live from GET /events while the screen is open, with a 5s poll if the stream can't be reached - who runs near a
// rate limit, and recent activity.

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

/** The live runs while Home is open (app/events.ts): a run refreshes the requests panel - once a second at most, however
 * busy the server - and while the stream is down a 5s poll does, so the panel never just goes quiet. */
function useLiveRuns() {
  const client = useQueryClient();
  const [down, setDown] = useState(false);
  const last = useRef(0);
  const refresh = useCallback(() => void client.invalidateQueries({ queryKey: ['home', 'runs'] }), [client]);
  useRunEvents(() => {
    if (Date.now() - last.current < 1000) return;
    last.current = Date.now();
    refresh();
  }, setDown);
  useEffect(() => {
    if (!down) return;
    const poll = setInterval(refresh, 5000);
    return () => clearInterval(poll);
  }, [down, refresh]);
}

export function HomePage() {
  const navigate = useNavigate();
  const { openDrawer } = useFeedback();
  const connections = useConnections();
  const queries = useAllQueries();
  const keys = useApiKeys();
  const roles = useRoles();
  const live = useLive(2000);
  const { active } = useAlertFeed();
  const audit = useQuery({
    queryKey: ['audit'],
    queryFn: async () => unwrap(await api.GET('/api/v1/audit')),
    retry: false,
  });
  useLiveRuns();

  const conns = connections.data ?? [];
  const snaps = live.data?.snaps.length ? live.data.snaps : null;

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <h1>Home</h1>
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
      <HealthBanner snaps={snaps} />
      {snaps && (
        <>
          <LiveTiles snaps={snaps} />
          <DataFlow snaps={snaps} alerts={active} />
          <LiveCharts snaps={snaps} />
          <div className="home-row">
            <BusiestApis snaps={snaps} />
            <ServerHealth snaps={snaps} uptime={live.data?.uptime ?? null} />
          </div>
        </>
      )}
      <div id="home-stats">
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
        <div className="home-side">
          {snaps && <NearLimits snaps={snaps} alerts={active} />}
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
      </div>
    </>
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
