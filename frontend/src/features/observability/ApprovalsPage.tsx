import { useQuery } from '@tanstack/react-query';
import { useEffect, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';

import { api, unwrap } from '@/api/client';
import { useAdministrators, useApiKeys, useCan, useGate } from '@/app/data';
import { Loading, useFeedback } from '@/app/feedback';
import { PageTitle } from '@/components/PageTitle';
import { StatTile } from '@/components/StatTile';
import { NoMatches, SortHeader, TableFilter } from '@/components/TableControls';
import { Time } from '@/components/Time';
import { useTableControls, type Column } from '@/components/useTableControls';

import { identify } from './agentsModel';
import { ApprovalDetail } from './ApprovalDetail';
import {
  outcome,
  SOON_MS,
  changes,
  STATUS_LABEL,
  STATUS_TONE,
  tabOf,
  TABS,
  timeLeft,
  useInstant,
  useNow,
  waited,
  type Tab,
  type WriteRequest,
} from './approvalsModel';

// Writes AI agents asked to make over MCP (ADR 0008): a person approves or rejects each one before it runs. Tabs by
// status with their counts (?status=, Waiting by default), narrowed to one agent or tool (?agent=, ?query=), tiles for
// what needs a person now, and a row per request - who asked, the tool and what it changes, the arguments, and the
// time it has left or what became of it. A request opens in the drawer (ApprovalDetail); the link an agent is given -
// /console/approvals/wr_... - opens it there too.

const n = (value: number) => value.toLocaleString();

function useRequests(tab: Tab) {
  const gate = useGate('writes.approve', 'write requests');
  return useQuery({
    queryKey: ['write-requests', 'list', tab],
    queryFn: async () => {
      await gate.check();
      return unwrap(
        await api.GET('/api/v1/write-requests', {
          params: { query: tab === 'all' ? { limit: 1000 } : { status: tab, limit: 1000 } },
        }),
      );
    },
    enabled: gate.ready,
    refetchInterval: tab === 'pending' ? 15_000 : false,
    retry: false,
  });
}

type Row = WriteRequest & { asked: number; ends: number };

const COLUMNS: Column<Row>[] = [
  { key: 'asked', label: 'Asked', sort: (r) => r.asked },
  { key: 'caller', label: 'Agent', sort: (r) => r.caller },
  { key: 'query', label: 'Tool', sort: (r) => r.query },
  { key: 'arguments', label: 'Arguments' },
  { key: 'status', label: 'Status', sort: (r) => r.status },
  { key: 'ends', label: 'Time left or outcome', sort: (r) => r.ends },
];

const requestText = (r: Row) => [
  r.id,
  r.caller,
  r.query,
  r.connection,
  r.reason ?? '',
  JSON.stringify(r.arguments),
  outcome(r),
];

function ArgumentChips({ args }: { args: Record<string, unknown> }) {
  const entries = Object.entries(args);
  if (!entries.length) return <span className="dim">none</span>;
  const shown = entries.slice(0, 3);
  return (
    <span className="approval-chips" title={JSON.stringify(args)}>
      {shown.map(([name, value]) => (
        <span key={name} className="approval-chip mono">
          {name} = {JSON.stringify(value)}
        </span>
      ))}
      {entries.length > shown.length ? <span className="dim">+{entries.length - shown.length}</span> : null}
    </span>
  );
}

export function ApprovalsPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { openDrawer } = useFeedback();
  const tab = tabOf(params.get('status'));
  const agent = params.get('agent');
  const tool = params.get('query');
  const requests = useRequests(tab);
  const waiting = useRequests('pending');
  const can = useCan();
  const keys = useApiKeys();
  const admins = useAdministrators(can('admins.read'));
  const now = useNow();
  const instant = useInstant();

  const set = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
  };

  const open = (requestId: string, pending = false) =>
    openDrawer({
      title: pending ? 'Approve a write' : 'A write request',
      kicker: requestId,
      wide: true,
      content: <ApprovalDetail id={requestId} />,
    });

  useEffect(() => {
    if (id) {
      openDrawer({ title: 'A write request', kicker: id, wide: true, content: <ApprovalDetail id={id} /> });
      navigate({ pathname: '/approvals', search: params.toString() }, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the link opens its request once
  }, [id]);

  const items: Row[] = (requests.data?.items ?? [])
    .filter((r) => (!agent || r.caller === agent) && (!tool || r.query === tool))
    .map((r) => ({ ...r, asked: instant(r.created_at) ?? 0, ends: instant(r.expires_at) ?? 0 }));
  const table = useTableControls(items, { columns: COLUMNS, text: requestText });

  const counts = requests.data?.counts ?? waiting.data?.counts;
  const pending = (waiting.data?.items ?? []).map((r) => ({
    ...r,
    asked: instant(r.created_at) ?? now,
    ends: instant(r.expires_at) ?? now,
  }));
  const soon = pending.filter((r) => r.ends - now < SOON_MS);
  const oldest = pending.reduce<number | null>((a, r) => (a === null || r.asked < a ? r.asked : a), null);
  const total = counts ? Object.values(counts).reduce((s, c) => s + c, 0) : 0;
  const c = (status: string) => counts?.[status] ?? 0;

  let body: ReactNode;
  if (requests.isPending) body = <Loading text="Loading write requests…" />;
  else if (requests.isError)
    body = (
      <div className="empty">
        <strong>Couldn’t load write requests</strong>
        <span>{requests.error.message}</span>
      </div>
    );
  else if (!items.length)
    body = (
      <div className="empty">
        <strong>
          {tab === 'pending' && !agent && !tool
            ? 'No writes are waiting for approval'
            : total
              ? 'No write requests here'
              : 'No write requests yet'}
        </strong>
        <span>
          When an AI agent calls a write tool, its write waits here for a person to approve it - the agent is
          given a link to this screen.
        </span>
      </div>
    );
  else
    body = (
      <div style={{ overflowX: 'auto' }}>
        <table className="grid approvals-table">
          <thead>
            <tr>
              {table.columns.map((col) => (
                <SortHeader key={col.key} controls={table} column={col} />
              ))}
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {table.rows.map((r) => {
              const who = identify(
                r.caller,
                keys.data,
                admins.data?.map((a) => a.name),
              );
              const [what, ...more] = changes(r);
              const left = timeLeft(r.ends, now);
              const live = r.status === 'pending' || r.status === 'approved';
              return (
                <tr
                  key={r.id}
                  data-request={r.id}
                  className={r.status === 'pending' ? 'approval-waiting' : undefined}
                >
                  <td className="mono dim" style={{ whiteSpace: 'nowrap' }}>
                    <Time value={r.created_at} short fallback="" />
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn-text mono"
                      title={`Show only ${r.caller}'s requests`}
                      onClick={() => set({ agent: r.caller })}
                    >
                      {r.caller}
                    </button>
                    {who.warn ? (
                      <div className="approval-warn" title={who.warn}>
                        ⚠ {who.label}
                      </div>
                    ) : null}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn-text mono approval-tool"
                      onClick={() => open(r.id, r.status === 'pending')}
                    >
                      {r.query}
                    </button>
                    <div className="dim mono" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                      {what?.verb}
                      {what?.table ? ` ${what.table}` : ''}
                      {more.length ? ` +${more.length}` : ''} · {r.connection}
                    </div>
                  </td>
                  <td>
                    <ArgumentChips args={r.arguments as Record<string, unknown>} />
                  </td>
                  <td>
                    <span className={`tag approval-status ${STATUS_TONE[r.status]}`}>
                      {r.status === 'approved' ? 'Approved' : STATUS_LABEL[r.status]}
                    </span>
                  </td>
                  <td
                    className={
                      live && r.ends - now < SOON_MS
                        ? 'approval-soon'
                        : r.status === 'failed'
                          ? undefined
                          : 'dim'
                    }
                  >
                    {live ? (
                      r.status === 'pending' ? (
                        `expires ${left ?? 'now'}`
                      ) : (
                        `${left ? left.replace('in ', '') : 'no time'} left to run`
                      )
                    ) : r.status === 'failed' ? (
                      <span className="mono">{outcome(r)}</span>
                    ) : (
                      outcome(r)
                    )}
                    {r.decided_by && r.status !== 'pending' ? (
                      <div className="dim" style={{ fontSize: 12 }}>
                        {r.status === 'rejected' ? 'rejected' : 'approved'} by {r.decided_by}
                      </div>
                    ) : null}
                  </td>
                  <td>
                    {r.status === 'pending' ? (
                      <button type="button" className="btn sm primary" onClick={() => open(r.id, true)}>
                        Review
                      </button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
            {!table.rows.length && <NoMatches controls={table} span={COLUMNS.length + 1} />}
          </tbody>
        </table>
      </div>
    );

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <PageTitle tab>Approvals</PageTitle>
          <span className="sub">
            Writes AI agents asked to make over MCP. Each runs only once a person approves it - with exactly
            the arguments shown.
          </span>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="btn"
          onClick={() => {
            void requests.refetch();
            void waiting.refetch();
          }}
        >
          Refresh
        </button>
      </div>

      {counts && total > 0 && (
        <div className="stat-tiles approvals-tiles" role="group" aria-label="Write requests, last 30 days">
          <StatTile
            label="Waiting for a person"
            value={n(c('pending'))}
            warn={c('pending') > 0}
            sub={oldest !== null ? `the oldest for ${waited(oldest, now)}` : 'none waiting'}
          />
          <StatTile
            label="Expiring within 5 min"
            value={n(soon.length)}
            warn={soon.length > 0}
            sub={soon.length ? 'decide them, or they lapse' : 'none about to lapse'}
          />
          <StatTile
            label="Approved"
            value={n(c('approved') + c('running') + c('done') + c('failed'))}
            sub={`${n(c('done'))} ran · ${n(c('failed'))} failed · ${n(c('approved'))} not run yet`}
          />
          <StatTile label="Rejected" value={n(c('rejected'))} sub="the agent was told why" />
          <StatTile label="Expired" value={n(c('expired'))} sub="nobody decided, or not run in time" />
        </div>
      )}

      <div className="panel" style={{ overflow: 'hidden' }}>
        <div className="panel-bar approvals-bar">
          <div className="seg" role="group" aria-label="Show">
            {TABS.map((t) => {
              const count = t.id === 'all' ? total : c(t.id);
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={t.id === tab}
                  className={t.id === tab ? 'on' : undefined}
                  onClick={() => set({ status: t.id === 'pending' ? null : t.id })}
                >
                  {t.label}
                  {counts ? (
                    <>
                      {' '}
                      <span className="n">{n(count)}</span>
                    </>
                  ) : null}
                </button>
              );
            })}
          </div>
          {agent || tool ? (
            <ul className="cat-chips approvals-chips" aria-label="Narrowed to">
              {(
                [
                  ['agent', 'Agent', agent],
                  ['query', 'Tool', tool],
                ] as const
              )
                .filter(([, , value]) => value)
                .map(([key, label, value]) => (
                  <li key={key} className="cat-chip">
                    {label}: <span className="mono">&nbsp;{value}</span>
                    <button
                      type="button"
                      className="btn ghost icon sm"
                      aria-label={`Remove ${label} ${value}`}
                      onClick={() => set({ [key]: null })}
                    >
                      ×
                    </button>
                  </li>
                ))}
            </ul>
          ) : null}
          <span className="spacer" />
          <span className="panel-count">
            {requests.data ? `${items.length} request${items.length === 1 ? '' : 's'}` : ''}
          </span>
          {items.length > 0 && (
            <TableFilter
              controls={table}
              id="approvals-filter"
              placeholder="Filter requests…"
              label="Filter requests"
            />
          )}
        </div>
        {body}
      </div>
    </>
  );
}
