import { useQuery } from '@tanstack/react-query';
import { Fragment, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';

import { api, unwrap } from '@/api/client';
import { useAdministrators, useApiKeys, useCan } from '@/app/data';
import { Loading } from '@/app/feedback';
import { PageTitle } from '@/components/PageTitle';
import { StatTile } from '@/components/StatTile';
import { NoMatches, SortHeader, TableFilter } from '@/components/TableControls';
import { Time } from '@/components/Time';
import { useTableControls, type Column } from '@/components/useTableControls';

import { AgentDetail } from './AgentDetail';
import {
  byKind,
  identify,
  KIND_LABELS,
  windowOf,
  WINDOWS,
  type Agent,
  type Identity,
  type RefusalKind,
} from './agentsModel';

// What each AI agent did over MCP (GET /api/v1/usage/agents, BACKLOG #87), from run history. Over a window (?window=,
// kept in the URL with the agent opened, ?agent=): the agents' totals as tiles, then one row per agent - who it is
// (its own key, a signed-in user, or a credential worth changing: the shared admin key, an administrator's token, none
// at all), its calls, rows, how its failures split (refused by its grant, called wrong, stopped by a limit, failed) and
// when it last called. An agent opens below the table (AgentDetail): what it can reach, its calls across the window,
// the tools it used, its SQL, each refusal explained, its writes and its latest calls.

const n = (value: number) => value.toLocaleString();
const KINDS: RefusalKind[] = ['grant', 'call', 'limit', 'failed'];

type Row = Agent & { who: Identity };

const COLUMNS: Column<Row>[] = [
  { key: 'agent', label: 'Agent', sort: (a) => a.agent },
  { key: 'who', label: 'Signs in as', sort: (a) => a.who.label },
  { key: 'calls', label: 'Calls', sort: (a) => a.calls },
  { key: 'rows', label: 'Rows', sort: (a) => a.rows },
  { key: 'masked', label: 'Masked', sort: (a) => a.masked_calls },
  {
    key: 'errors',
    label: 'Failed or refused',
    sort: (a) => a.errors,
    title: 'Sorts by how many calls failed or were refused',
  },
  { key: 'last_seen', label: 'Last call', sort: (a) => a.last_seen },
];

/** What the filter box finds an agent by: its name, identity, connections, refusal codes and saved queries. */
const agentText = (a: Row) => [
  a.agent,
  a.who.label,
  ...a.connections,
  ...Object.keys(a.refusals),
  ...Object.keys(a.queries),
];

/** A row's failures as one bar split by kind, with the codes on hover and for a screen reader. */
function Failures({ agent }: { agent: Agent }) {
  if (!agent.errors) return <span className="dim">0</span>;
  const kinds = byKind(agent.refusals);
  const codes = Object.entries(agent.refusals)
    .map(([code, count]) => `${code} × ${count}`)
    .join(', ');
  const share = agent.calls ? Math.round((100 * agent.errors) / agent.calls) : 0;
  return (
    <span className="agent-fail" title={codes}>
      <span className="num mono">{n(agent.errors)}</span>
      <span className="dim"> · {share}%</span>
      <span className="agent-split" role="img" aria-label={`${agent.agent} failed: ${codes}`}>
        {KINDS.filter((k) => kinds[k]).map((k) => (
          <span key={k} className={`agent-seg ${k}`} style={{ flexGrow: kinds[k] }} />
        ))}
      </span>
    </span>
  );
}

function Who({ who }: { who: Identity }) {
  return (
    <span className="agent-badge" data-kind={who.kind} title={who.warn ?? who.state}>
      {who.warn ? '⚠ ' : ''}
      {who.label}
    </span>
  );
}

export function AgentsPage() {
  const [params, setParams] = useSearchParams();
  const span = windowOf(params.get('window'));
  const open = params.get('agent');
  const can = useCan();
  const keys = useApiKeys();
  const admins = useAdministrators(can('admins.read'));
  const usage = useQuery({
    queryKey: ['usage', 'agents', span.id],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/usage/agents', { params: { query: { hours: span.hours } } })), // the server's clock
    retry: false,
  });
  const set = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
  };
  const adminNames = admins.data?.map((a) => a.name);
  const items: Row[] = (usage.data?.items ?? []).map((a) => ({
    ...a,
    who: identify(a.agent, keys.data, adminNames),
  }));
  const table = useTableControls(items, { columns: COLUMNS, text: agentText });
  const selected = items.find((a) => a.agent === open) ?? null;

  const total = items.reduce((sum, a) => sum + a.calls, 0);
  const busiest = Math.max(1, ...items.map((a) => a.calls));
  const failed = items.reduce((sum, a) => sum + a.errors, 0);
  const refusedByGrant = items.reduce((sum, a) => sum + byKind(a.refusals).grant, 0);
  const pending = items.reduce((sum, a) => sum + (a.writes?.pending ?? 0), 0);
  const risky = items.filter((a) => a.who.warn);

  let body: ReactNode;
  if (usage.isPending) body = <Loading text="Loading agents…" />;
  else if (usage.isError)
    body = (
      <div className="empty">
        <strong>Couldn’t load agent usage</strong>
        <span>{usage.error.message}</span>
      </div>
    );
  else if (!items.length)
    body = (
      <div className="empty">
        <strong>No agent called the MCP server in this window</strong>
        <span>
          Runs over MCP - saved-query tools and execute_sql - appear here, per API key or signed-in user.{' '}
          <Link to="/mcp?tab=connect">Connect a client</Link>
        </span>
      </div>
    );
  else
    body = (
      <div style={{ overflowX: 'auto' }}>
        <table className="grid agents-table">
          <thead>
            <tr>
              {table.columns.map((c) => (
                <SortHeader key={c.key} controls={table} column={c} />
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((a) => {
              const shown = open === a.agent;
              return (
                <Fragment key={a.agent}>
                  <tr className={shown ? 'agent-open' : undefined}>
                    <td>
                      <button
                        type="button"
                        className="agent-name"
                        aria-expanded={shown}
                        aria-controls={shown ? 'agent-detail' : undefined}
                        onClick={() => set({ agent: shown ? null : a.agent })}
                      >
                        {a.agent}
                      </button>
                      <div className="dim" style={{ fontSize: 12 }}>
                        {a.connections.join(', ')}
                      </div>
                    </td>
                    <td>
                      <Who who={a.who} />
                    </td>
                    <td className="num">
                      <span className="agent-calls">
                        <span className="mono">{n(a.calls)}</span>
                        <span className="agent-track" aria-hidden="true">
                          <span style={{ width: `${(100 * a.calls) / busiest}%` }} />
                        </span>
                      </span>
                    </td>
                    <td className="num mono">{n(a.rows)}</td>
                    <td className="num mono">{n(a.masked_calls)}</td>
                    <td>
                      <Failures agent={a} />
                    </td>
                    <td className="mono dim" style={{ whiteSpace: 'nowrap' }}>
                      <Time value={a.last_seen} fallback="" />
                    </td>
                  </tr>
                  {shown && usage.data && (
                    <tr className="agent-detail-row" id="agent-detail">
                      <td colSpan={COLUMNS.length}>
                        <AgentDetail
                          agent={a}
                          who={a.who}
                          since={usage.data.since}
                          until={usage.data.until}
                          count={span.buckets}
                        />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {!table.rows.length && <NoMatches controls={table} span={COLUMNS.length} />}
          </tbody>
        </table>
      </div>
    );

  const notes: string[] = [];
  if (usage.data && usage.data.sample_rate < 1)
    notes.push(
      `Run history keeps ${Math.round(usage.data.sample_rate * 100)}% of successful runs, so successful calls and ` +
        'rows are a sample; failures are all here.',
    );
  if (usage.data?.truncated) notes.push('More runs than one summary reads (100,000) - narrow the window.');

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <PageTitle tab>Agents</PageTitle>
          <span className="sub">
            What each AI agent did over MCP - per API key or signed-in user, from run history.
          </span>
        </div>
        <span className="spacer" />
        <div className="seg" role="group" aria-label="Window">
          {WINDOWS.map((w) => (
            <button
              key={w.id}
              type="button"
              aria-pressed={w.id === span.id}
              className={w.id === span.id ? 'on' : undefined}
              onClick={() => set({ window: w.id === '24h' ? null : w.id })}
            >
              {w.short}
            </button>
          ))}
        </div>
        <button type="button" className="btn" onClick={() => void usage.refetch()}>
          Refresh
        </button>
      </div>

      {usage.isSuccess && items.length > 0 && (
        <div
          className="stat-tiles agents-tiles"
          role="group"
          aria-label={`Agents, ${span.label.toLowerCase()}`}
        >
          <StatTile
            label="Agents"
            value={n(items.length)}
            sub={
              risky.length
                ? `⚠ ${risky.length} on a shared or full-rights credential`
                : 'each on its own credential'
            }
          />
          <StatTile
            label="Calls"
            value={n(total)}
            sub={`${n(items.reduce((s, a) => s + a.adhoc_calls, 0))} ad-hoc SQL`}
          />
          <StatTile
            label="Failed or refused"
            value={n(failed)}
            warn={failed > 0}
            sub={total ? `${Math.round((100 * failed) / total)}% of calls` : 'none'}
          />
          <StatTile
            label="Refused by a grant"
            value={n(refusedByGrant)}
            sub="reached past what it may read"
            title="table_not_allowed, mask_unresolvable, read_only and the like: the grant stopped it"
          />
          <StatTile
            label="Rows read"
            value={n(items.reduce((s, a) => s + a.rows, 0))}
            sub={`${n(items.reduce((s, a) => s + a.masked_calls, 0))} results masked`}
          />
          <StatTile
            label="Writes waiting"
            value={n(pending)}
            warn={pending > 0}
            sub={pending ? <Link to="/approvals">approve or reject</Link> : 'none waiting for a person'}
          />
        </div>
      )}

      <div className="panel" style={{ overflow: 'hidden' }}>
        <div className="panel-bar">
          <span className="agent-legend" aria-label="Failure kinds">
            {KINDS.map((k) => (
              <span key={k}>
                <span className={`agent-seg ${k}`} /> {KIND_LABELS[k]}
              </span>
            ))}
          </span>
          <span className="spacer" />
          <span className="panel-count">
            {usage.data ? `${items.length} agent${items.length === 1 ? '' : 's'}` : ''}
          </span>
          {items.length > 0 && (
            <TableFilter
              controls={table}
              id="agents-filter"
              placeholder="Filter agents…"
              label="Filter agents"
            />
          )}
        </div>
        {notes.map((note) => (
          <div key={note} className="hint" style={{ padding: '6px 12px' }}>
            {note}
          </div>
        ))}
        {open && usage.isSuccess && !selected && (
          <div className="hint" style={{ padding: '6px 12px' }}>
            {open} made no call in this window.{' '}
            <button type="button" className="btn-text" onClick={() => set({ agent: null })}>
              Close
            </button>
          </div>
        )}
        {body}
      </div>
    </>
  );
}
