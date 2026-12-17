import { useInfiniteQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';

import { api, unwrap } from '@/api/client';
import { useAllQueries, useApiKeys, useConnections, useHealth } from '@/app/data';
import { Loading, useFeedback } from '@/app/feedback';
import { Time } from '@/components/Time';
import { QueryInfo } from '@/features/accessmap/QueryInfo';
import { reachVia, type Via } from '@/features/repository/reach';

import { ActivitySpark } from './KeyActivity';
import { useKeyQueryActivity } from './activity';
import { rateLimitText } from './rateLimit';
import { PageTitle } from '@/components/PageTitle';
import { parseOffset } from '@/lib/time';
import { writeAccess, writeQueries } from './writeAccess';

// A single API key in full (reached from the Details button on the API keys table, /api-keys/:name): its limits on
// top, then in tabs the APIs (saved queries) and databases it can reach, the tables and write surface it is allowed,
// and its usage history (/api/v1/history?key=<name>), filtered by what ran, how it ended and when. The tab is in the
// URL (?tab=), so a link can open one; APIs opens first.

const VIA_LABEL: Record<Via['kind'], string> = {
  query: 'named query',
  collection: 'collection',
  connection: 'connection',
};

function Fact({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div>
      <dt>{term}</dt>
      <dd>{children}</dd>
    </div>
  );
}

const TABS = ['apis', 'databases', 'tables', 'usage'] as const;
type TabId = (typeof TABS)[number];

/** A tab's own line under the tabs: what it lists, in short. */
function TabNote({ children }: { children: ReactNode }) {
  return <p className="dim key-tab-note">{children}</p>;
}

export function ApiKeyDetailPage() {
  const { name = '' } = useParams();
  const keys = useApiKeys();
  const queries = useAllQueries();
  const connections = useConnections();
  const perApi = useKeyQueryActivity(name);
  const { openDrawer } = useFeedback();
  const today = new Date().toISOString().slice(0, 10);
  const [params, setParams] = useSearchParams();
  const asked = params.get('tab') as TabId | null;
  const tab: TabId = asked && TABS.includes(asked) ? asked : 'apis';

  if (keys.isPending) return <Loading text="Loading API key…" />;

  const k = keys.data?.[name];
  if (!k) {
    return (
      <>
        <div className="page-head">
          <div className="titles">
            <Link to="/api-keys" className="sub">
              ← API keys
            </Link>
            <PageTitle>{name || 'API key'}</PageTitle>
          </div>
        </div>
        <div className="panel">
          <div className="empty">
            <strong>No such API key</strong>
            <span>It may have been revoked and removed, or the name is wrong.</span>
            <Link to="/api-keys" className="btn sm">
              Back to API keys
            </Link>
          </div>
        </div>
      </>
    );
  }

  const expired = Boolean(k.expires_at && k.expires_at < today);
  const status = !k.active ? 'Revoked' : expired ? 'Expired' : 'Active';

  // APIs this key can reach: every saved query a grant covers (a named `queries` grant, a `collections` grant over
  // its collection, or a `connections` grant over its connection) - the same rule the reach column uses.
  const reachable = (queries.data ?? [])
    .map((q) => ({ q, via: reachVia(k, q.name, q.collection, q.connection_name) }))
    .filter((r) => r.via.length);

  // Connections (databases) it can reach: a `connections: '*'` grant is every one; otherwise the named grants plus
  // the connections of the saved queries above (a query or collection grant reaches that query's connection).
  const allConnNames = (connections.data ?? []).map((c) => c.name);
  const direct = k.connections === '*' ? allConnNames : (k.connections ?? []);
  const viaQueries = reachable
    .map((r) => r.q.connection_name)
    .filter((n): n is string => n != null && !direct.includes(n));
  const reachedConns = [...new Set([...direct, ...viaQueries])].sort();
  const dbType = (n: string) => (connections.data ?? []).find((c) => c.name === n)?.db ?? null;

  // Clicking a query in "APIs it can reach" opens its SQL (and versions) in the shared query-details drawer.
  const openQuery = (q: { name: string; collection: string | null; connection_name: string | null }) =>
    openDrawer({
      title: q.name,
      kicker: `${q.collection || 'uncollected'} · ${q.connection_name || 'no connection'}`,
      content: <QueryInfo name={q.name} dbType={q.connection_name ? dbType(q.connection_name) : null} />,
    });

  const tables = k.allowed_tables ?? [];
  const ips = k.allowed_ips ?? [];
  const period = k.usage_this_period;

  const tabButton = (id: TabId, label: string, extra?: ReactNode) => (
    <button
      type="button"
      role="tab"
      id={'key-tab-' + id}
      data-subtab={id}
      aria-selected={tab === id}
      aria-controls={'key-' + id}
      className={tab === id ? 'on' : ''}
      onClick={() => setParams(id === 'apis' ? {} : { tab: id }, { replace: true })}
    >
      {label}
      {extra}
    </button>
  );

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <Link to="/api-keys" className="sub">
            ← API keys
          </Link>
          <PageTitle style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className={`dot ${k.active && !expired ? 'ok' : 'off'}`} title={status} />
            {name}
            {k.example ? <span className="tag">example</span> : null}
          </PageTitle>
          <span className="sub">
            {status}
            {k.created_from_role ? ` · created from role ${k.created_from_role}` : ''}
          </span>
        </div>
        <span className="spacer" />
        <Link to="/api-keys" className="btn sm">
          Back
        </Link>
      </div>

      <dl className="meta">
        <Fact term="status">{status}</Fact>
        <Fact term="access">{writeAccess(k).text}</Fact>
        <Fact term="created">
          <Time value={k.created_at} />
        </Fact>
        <Fact term="last used">
          <Time value={k.last_used_at} fallback="never" />
        </Fact>
        <Fact term="expires">{k.expires_at ? k.expires_at + (expired ? ' (expired)' : '') : 'never'}</Fact>
        <Fact term="rate limit">{rateLimitText(k)}</Fact>
        <Fact term="query timeout">
          {k.effective_limits?.query_timeout != null
            ? `${k.effective_limits.query_timeout}s`
            : 'server default'}
        </Fact>
        <Fact term="row limit (page)">{k.effective_limits?.max_rows?.page ?? '—'}</Fact>
        <Fact term="max concurrent">{k.effective_limits?.max_concurrent ?? 'unlimited'}</Fact>
        <Fact term="allowed IPs">{ips.length ? ips.join(', ') : 'any'}</Fact>
      </dl>

      <div className="panel key-tabs" style={{ marginTop: 16 }}>
        <div className="subtabs" role="tablist" aria-label={`API key ${name}`}>
          {tabButton(
            'apis',
            'APIs it can reach',
            <span className="count">{k.queries === '*' ? 'all' : reachable.length}</span>,
          )}
          {tabButton(
            'databases',
            'Databases it can reach',
            <span className="count">{k.connections === '*' ? 'all' : reachedConns.length}</span>,
          )}
          {tabButton(
            'tables',
            'Tables it can reach',
            <span className="count">{tables.length || 'all'}</span>,
          )}
          {tabButton('usage', 'Usage history')}
        </div>

        <div role="tabpanel" id="key-apis" aria-labelledby="key-tab-apis" hidden={tab !== 'apis'}>
          <TabNote>
            The saved queries it can call - by name, through a collection, or through a connection it is
            granted.
          </TabNote>
          {k.queries === '*' ? (
            <div className="empty">
              <strong>Every saved query</strong>
              <span>This key carries a wildcard query grant, so it can run any saved query.</span>
            </div>
          ) : reachable.length ? (
            <div style={{ overflowX: 'auto' }}>
              <table className="grid">
                <thead>
                  <tr>
                    {[
                      'API endpoint',
                      'Query',
                      'Connection',
                      'Collection',
                      'Granted via',
                      'Activity (30d)',
                    ].map((t) => (
                      <th key={t}>{t}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {reachable.map(({ q, via }) => (
                    <tr key={q.name} data-query={q.name}>
                      <td className="mono">
                        {q.published_version ? (
                          q.endpoint
                        ) : (
                          <span className="dim" title="No published version yet">
                            {q.endpoint} (draft)
                          </span>
                        )}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="as-link name"
                          title={`Show the SQL for ${q.name}`}
                          onClick={() => openQuery(q)}
                        >
                          {q.name}
                        </button>
                      </td>
                      <td className="dim">{q.connection_name || '—'}</td>
                      <td className="dim">{q.collection || '—'}</td>
                      <td>
                        {via.map((v, i) => (
                          <span key={i} className="tag" style={{ marginRight: 4 }}>
                            {v.kind === 'query' ? VIA_LABEL.query : v.label}
                          </span>
                        ))}
                      </td>
                      <td className="spark-cell">
                        <ActivitySpark
                          label={q.name}
                          items={perApi.by[q.name]}
                          isPending={perApi.isPending}
                          isError={perApi.isError}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty">
              <strong>No saved queries</strong>
              <span>
                This key reaches no saved query by name or collection. It may still run ad-hoc SQL on the
                connections below.
              </span>
            </div>
          )}
        </div>

        <div
          role="tabpanel"
          id="key-databases"
          aria-labelledby="key-tab-databases"
          hidden={tab !== 'databases'}
        >
          <TabNote>
            The connections it reaches: directly, where it may also run ad-hoc SQL, or only through a saved
            query.
          </TabNote>
          {reachedConns.length ? (
            <div style={{ overflowX: 'auto' }}>
              <table className="grid">
                <thead>
                  <tr>
                    {['Connection', 'Type', 'Reached by'].map((t) => (
                      <th key={t}>{t}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {reachedConns.map((n) => (
                    <tr key={n} data-conn={n}>
                      <td className="name">{n}</td>
                      <td>
                        {dbType(n) ? (
                          <span className="tag">{dbType(n)}</span>
                        ) : (
                          <span className="dim">—</span>
                        )}
                      </td>
                      <td className="dim">
                        {k.connections === '*'
                          ? 'all connections'
                          : direct.includes(n)
                            ? 'direct grant (ad-hoc SQL)'
                            : 'saved query only'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty">
              <strong>No connections</strong>
              <span>This key cannot reach any connection directly or through a saved query.</span>
            </div>
          )}
        </div>

        <div role="tabpanel" id="key-tables" aria-labelledby="key-tab-tables" hidden={tab !== 'tables'}>
          <TabNote>Its table allow-list, the writes it may make, and the columns masked for it.</TabNote>
          {tables.length ? (
            <>
              <div style={{ padding: '12px 14px', display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {tables.map((t) => (
                  <span key={t} className="tag mono">
                    {t}
                  </span>
                ))}
              </div>
              {k.refuse_unknown_functions ? (
                <div style={{ padding: '0 14px 12px' }} className="dim">
                  Statements calling a function QueryAPIGate doesn't recognise as a built-in (e.g. a database-defined
                  UDF) are refused — what they read can't be checked against this allow-list.
                </div>
              ) : null}
            </>
          ) : (
            <div style={{ padding: '12px 14px' }} className="dim">
              No table allow-list — this key may read every table on the connections it reaches.
            </div>
          )}
          {k.allow_writes || writeQueries(k).length ? (
            <div style={{ padding: '0 14px 12px', display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              <span className="tag">
                writes: {k.allowed_write_ops?.length ? k.allowed_write_ops.join(', ') : 'all operations'}
              </span>
              {writeQueries(k).length ? (
                <span className="tag">writes only through: {writeQueries(k).join(', ')}</span>
              ) : null}
            </div>
          ) : null}
          {k.mask?.length ? (
            <div style={{ padding: '0 14px 12px', display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {k.mask.map((m, i) => (
                <span key={i} className="tag" title={`${m.column}: ${m.action}`}>
                  masked {m.column}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <div role="tabpanel" id="key-usage" aria-labelledby="key-tab-usage" hidden={tab !== 'usage'}>
          {tab === 'usage' ? (
            <KeyUsage
              name={name}
              summary={
                period
                  ? `${k.usage.queries} queries in all · ${k.usage.rows.toLocaleString()} rows`
                  : `${k.usage.queries} queries · ${k.usage.errors} failed · since this process started`
              }
              queries={reachable.map((r) => r.q.name)}
            />
          ) : null}
        </div>
      </div>
    </>
  );
}

/** When a run happened, as far back as the filter reaches. */
const PERIODS = [
  { id: '', label: 'Any time', ms: 0 },
  { id: '1h', label: 'Last hour', ms: 3_600_000 },
  { id: '24h', label: 'Last 24 hours', ms: 86_400_000 },
  { id: '7d', label: 'Last 7 days', ms: 7 * 86_400_000 },
  { id: '30d', label: 'Last 30 days', ms: 30 * 86_400_000 },
] as const;

/** The key's runs, newest first, 50 at a time: all of them, or those of one saved query or of its ad-hoc SQL, that
 * succeeded or failed, since a while ago. Run history may be unreadable for a role without `observe` - said so. */
function KeyUsage({ name, summary, queries }: { name: string; summary: string; queries: string[] }) {
  const [what, setWhat] = useState(''); // '' every run, 'adhoc', or a saved query's name
  const [status, setStatus] = useState<'' | 'success' | 'error'>('');
  const [period, setPeriod] = useState('');
  const offset = useHealth().data?.utc_offset;
  const ms = PERIODS.find((p) => p.id === period)?.ms ?? 0;
  const history = useInfiniteQuery({
    queryKey: ['apikey-history', name, what, status, period, offset],
    // run history's times are the server's wall clock
    enabled: !ms || offset !== undefined,
    retry: false,
    initialPageParam: '',
    queryFn: async ({ pageParam }) => {
      const since = ms
        ? new Date(Date.now() - ms + parseOffset(offset ?? '+00:00') * 60_000)
            .toISOString()
            .slice(0, 19)
            .replace('T', ' ')
        : undefined;
      return unwrap(
        await api.GET('/api/v1/history', {
          params: {
            query: {
              key: name,
              limit: 50,
              ...(what === 'adhoc' ? { kind: 'adhoc' as const } : what ? { query: what } : {}),
              ...(status ? { status } : {}),
              ...(since ? { since } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      );
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const runs = history.data?.pages.flatMap((p) => p.items) ?? [];
  const filtered = Boolean(what || status || period);

  let body: ReactNode;
  if (history.isPending) body = <Loading text="Loading usage…" />;
  else if (history.isError)
    body = (
      <div style={{ padding: '12px 14px' }} className="dim">
        Usage history isn’t available for this key (the run log may be off, or your role can’t read it).
      </div>
    );
  else if (!runs.length)
    body = filtered ? (
      <div className="empty">
        <strong>No runs match</strong>
        <span>Nothing this key ran fits these filters.</span>
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            setWhat('');
            setStatus('');
            setPeriod('');
          }}
        >
          Clear filters
        </button>
      </div>
    ) : (
      <div className="empty">
        <strong>No runs recorded</strong>
        <span>This key hasn’t run a query yet, or its runs have aged out of the log.</span>
      </div>
    );
  else
    body = (
      <div style={{ overflowX: 'auto' }}>
        <table className="grid">
          <thead>
            <tr>
              {['When', 'What', 'Connection', 'Via', 'Rows', 'Duration', 'Result'].map((t) => (
                <th key={t}>{t}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {runs.map((h, i) => (
              <tr key={h.request_id ?? i}>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <Time value={h.executed_at} />
                </td>
                <td className="name">
                  {h.kind === 'adhoc' ? <span className="dim">ad-hoc SQL</span> : h.query}
                </td>
                <td className="dim">{h.connection_name || '—'}</td>
                <td className="dim">{h.transport || '—'}</td>
                <td className="mono">{h.rows ?? '—'}</td>
                <td className="mono dim" style={{ whiteSpace: 'nowrap' }}>
                  {h.duration_ms != null ? `${h.duration_ms} ms` : '—'}
                </td>
                <td style={h.status === 'error' ? { color: 'var(--danger)' } : undefined}>
                  {h.status === 'error' ? (
                    <span title={h.error ?? undefined}>{h.code || 'error'}</span>
                  ) : (
                    'ok'
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {history.hasNextPage && (
          <div className="panel-bar">
            <button
              type="button"
              className="btn ghost sm"
              disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              Show more
            </button>
          </div>
        )}
      </div>
    );

  return (
    <>
      <div className="panel-bar key-usage-filters" role="group" aria-label="Filter usage">
        <select
          id="key-usage-what"
          aria-label="What ran"
          value={what}
          onChange={(e) => setWhat(e.target.value)}
        >
          <option value="">Every query and ad-hoc SQL</option>
          <option value="adhoc">Ad-hoc SQL only</option>
          {queries.length ? (
            <optgroup label="Saved queries">
              {queries.map((q) => (
                <option key={q} value={q}>
                  {q}
                </option>
              ))}
            </optgroup>
          ) : null}
        </select>
        <select
          id="key-usage-status"
          aria-label="Result"
          value={status}
          onChange={(e) => setStatus(e.target.value as '' | 'success' | 'error')}
        >
          <option value="">Any result</option>
          <option value="success">Succeeded</option>
          <option value="error">Failed</option>
        </select>
        <select
          id="key-usage-when"
          aria-label="When"
          value={period}
          onChange={(e) => setPeriod(e.target.value)}
        >
          {PERIODS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        <span className="spacer" />
        <span className="dim">
          {history.data ? `${runs.length}${history.hasNextPage ? '+' : ''} shown · ` : ''}
          {summary}
        </span>
      </div>
      {body}
    </>
  );
}
