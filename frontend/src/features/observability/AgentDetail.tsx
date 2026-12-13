import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';

import { api, unwrap } from '@/api/client';
import { useCan } from '@/app/data';
import { Loading } from '@/app/feedback';
import { CodeBox } from '@/components/CodeBox';
import { SideTabs } from '@/components/SideTabs';
import { Time } from '@/components/Time';
import { useMcpTools } from '@/features/mcp/mcpApi';

import { buckets, called, KIND_LABELS, refusal, type Agent, type Identity, type Run } from './agentsModel';

// One agent, opened on the Agents screen: who it is and what it can reach, its calls across the window, the tools it
// used, its ad-hoc SQL, why its calls failed (each code, what it means and what to do), the writes it asked for, and
// its latest calls. The calls come from run history (GET /api/v1/history?key=), the rest from the usage report.

type TabId = 'overview' | 'tools' | 'sql' | 'refusals' | 'writes' | 'calls';
const RUNS_READ = 1000;

const n = (value: number) => value.toLocaleString();
const plural = (count: number, one: string, many = one + 's') => `${n(count)} ${count === 1 ? one : many}`;

/** The window's calls as bars - failures stacked on top in the danger colour - with its ends labelled. */
function Activity({
  agent,
  runs,
  since,
  until,
  count,
}: {
  agent: string;
  runs: Run[];
  since: string;
  until: string;
  count: number;
}) {
  const bars = buckets(runs, since, until, count);
  const max = Math.max(1, ...bars.map((b) => b.calls));
  const busiest = bars.reduce((a, b) => (b.calls > a.calls ? b : a), bars[0]!);
  const total = bars.reduce((sum, b) => sum + b.calls, 0);
  const W = 600;
  const H = 90;
  const gap = 2;
  const w = W / count;
  return (
    <figure className="agent-activity">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`${agent}: ${plural(total, 'call')} across the window, at most ${n(busiest.calls)} in one step`}
      >
        <line x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} className="agent-activity-base" />
        {bars.map((b, i) => {
          const h = (b.calls / max) * (H - 4);
          const f = (b.failed / max) * (H - 4);
          return (
            <g key={i}>
              <title>{`${new Date(b.start).toLocaleString()}: ${plural(b.calls, 'call')}${b.failed ? `, ${b.failed} failed` : ''}`}</title>
              {b.calls > 0 && (
                <rect x={i * w + gap / 2} y={H - h} width={w - gap} height={h - f} className="agent-bar" />
              )}
              {b.failed > 0 && (
                <rect x={i * w + gap / 2} y={H - f} width={w - gap} height={f} className="agent-bar failed" />
              )}
            </g>
          );
        })}
      </svg>
      <figcaption>
        <Time value={since} short />
        <span className="dim">
          {plural(total, 'call')}
          {runs.length >= RUNS_READ ? ` - its latest ${n(RUNS_READ)} runs` : ''}
        </span>
        <Time value={until} short />
      </figcaption>
    </figure>
  );
}

function Overview({
  agent,
  who,
  runs,
  since,
  until,
  count,
}: {
  agent: Agent;
  who: Identity;
  runs: Run[] | undefined;
  since: string;
  until: string;
  count: number;
}) {
  const can = useCan();
  const asKey = who.kind === 'key' && can('access.read');
  const tools = useMcpTools(`key:${agent.agent}`, asKey);
  return (
    <>
      <div className={'agent-who' + (who.warn ? ' warn' : '')}>
        <div>
          <strong>{who.label}</strong>
          {who.state ? <span className="dim"> · {who.state}</span> : null}
          {who.href ? (
            <>
              {' '}
              <Link to={who.href}>Open →</Link>
            </>
          ) : null}
        </div>
        {who.warn ? <p>{who.warn}</p> : null}
        {asKey && tools.data ? (
          <p>
            Its agent is listed {plural(tools.data.length, 'tool')}.{' '}
            <Link to={`/mcp?tab=tools&as=${encodeURIComponent(`key:${agent.agent}`)}`}>See them</Link>
          </p>
        ) : null}
      </div>
      <dl className="agent-facts">
        <div>
          <dt>Calls</dt>
          <dd>
            {n(agent.calls)}
            <span className="dim"> · {n(agent.adhoc_calls)} ad-hoc SQL</span>
          </dd>
        </div>
        <div>
          <dt>Rows read</dt>
          <dd>
            {n(agent.rows)}
            {agent.calls ? (
              <span className="dim"> · {n(Math.round(agent.rows / agent.calls))} a call</span>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>Masked results</dt>
          <dd>{n(agent.masked_calls)}</dd>
        </div>
        <div>
          <dt>Connections</dt>
          <dd>{agent.connections.length ? agent.connections.join(', ') : '—'}</dd>
        </div>
        <div>
          <dt>First call in the window</dt>
          <dd>
            <Time value={agent.first_seen} fallback="—" />
          </dd>
        </div>
        <div>
          <dt>Last call</dt>
          <dd>
            <Time value={agent.last_seen} fallback="—" />
          </dd>
        </div>
      </dl>
      <h4 className="agent-h">Calls across the window</h4>
      {runs === undefined ? (
        <Loading text="Loading its calls…" />
      ) : agent.agent === '-' ? (
        <p className="dim">Calls with no credential aren’t looked up by caller.</p>
      ) : (
        <Activity agent={agent.agent} runs={runs} since={since} until={until} count={count} />
      )}
    </>
  );
}

function Tools({ agent, onSql }: { agent: Agent; onSql: () => void }) {
  const queries = Object.entries(agent.queries);
  const max = Math.max(1, ...queries.map(([, c]) => c), agent.adhoc_calls);
  if (!queries.length && !agent.adhoc_calls) return <p className="dim">No tool calls in this window.</p>;
  return (
    <ol className="agent-tools">
      {queries.map(([name, count]) => (
        <li key={name}>
          <Link className="mono" to={`/queries/${encodeURIComponent(name)}`}>
            {name}
          </Link>
          <span className="agent-track" aria-hidden="true">
            <span style={{ width: `${(100 * count) / max}%` }} />
          </span>
          <span className="num mono">{n(count)}</span>
        </li>
      ))}
      {agent.adhoc_calls > 0 && (
        <li>
          <button type="button" className="btn-text mono" onClick={onSql}>
            execute_sql
          </button>
          <span className="agent-track adhoc" aria-hidden="true">
            <span style={{ width: `${(100 * agent.adhoc_calls) / max}%` }} />
          </span>
          <span className="num mono">{n(agent.adhoc_calls)}</span>
        </li>
      )}
    </ol>
  );
}

function Sql({ agent }: { agent: Agent }) {
  if (!agent.top_statements.length)
    return (
      <p className="dim">
        {agent.adhoc_calls
          ? 'Run history keeps no SQL text here (QUERYAPIGATE_HISTORY_ADHOC_SQL is none).'
          : 'No ad-hoc SQL: it used saved queries only.'}
      </p>
    );
  return (
    <>
      <p className="dim">Its most frequent statements, whitespace aside.</p>
      {agent.top_statements.map((s, i) => (
        <div key={i} className="agent-statement">
          <div className="hint">
            {`${plural(s.count, 'call')} · ${plural(s.rows, 'row')}` +
              (s.errors ? ` · ${s.errors} failed` : '')}
          </div>
          {s.sql ? <CodeBox sql={s.sql} /> : <span className="mono dim">{`sha256 ${s.sql_sha256}`}</span>}
        </div>
      ))}
    </>
  );
}

function Refusals({ agent }: { agent: Agent }) {
  const entries = Object.entries(agent.refusals);
  if (!entries.length) return <p className="dim">No call failed or was refused in this window.</p>;
  return (
    <table className="grid agent-refusals">
      <thead>
        <tr>
          <th>Code</th>
          <th className="num">Calls</th>
          <th>Kind</th>
          <th>What it means</th>
          <th>What to do</th>
        </tr>
      </thead>
      <tbody>
        {entries.map(([code, count]) => {
          const r = refusal(code);
          return (
            <tr key={code}>
              <td className="mono">{code}</td>
              <td className="num mono">{n(count)}</td>
              <td>
                <span className={`tag agent-kind ${r.kind}`}>{KIND_LABELS[r.kind]}</span>
              </td>
              <td>{r.means}</td>
              <td className="dim">{r.todo}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Writes({ agent }: { agent: Agent }) {
  const parts = Object.entries(agent.writes ?? {}).filter(([, count]) => count);
  if (!parts.length) return <p className="dim">It asked for no write in this window.</p>;
  return (
    <>
      <ul className="agent-writes">
        {parts.map(([outcome, count]) => (
          <li key={outcome}>
            <span className="num mono">{n(count)}</span> {outcome}
          </li>
        ))}
      </ul>
      <p className="dim">
        Each write an agent asks for waits for a person.{' '}
        <Link to={`/approvals?status=all&agent=${encodeURIComponent(agent.agent)}`}>
          See its requests on Approvals
        </Link>
      </p>
    </>
  );
}

function Calls({ runs }: { runs: Run[] | undefined }) {
  if (runs === undefined) return <Loading text="Loading its calls…" />;
  if (!runs.length) return <p className="dim">No call in run history for this window.</p>;
  return (
    <table className="grid agent-calls">
      <thead>
        <tr>
          <th>When</th>
          <th>Called</th>
          <th>Result</th>
          <th className="num">Rows</th>
          <th className="num">Took</th>
        </tr>
      </thead>
      <tbody>
        {runs.slice(0, 50).map((r, i) => (
          <tr key={r.run_id ?? i}>
            <td className="mono dim">
              <Time value={r.executed_at} short />
            </td>
            <td className={r.query ? 'mono' : 'mono dim'} title={r.sql ?? undefined}>
              {called(r)}
            </td>
            <td>
              {r.status === 'error' ? (
                <span className="tag agent-kind failed" title={r.error ?? undefined}>
                  {r.code ?? 'error'}
                </span>
              ) : (
                <span className="dim">ok</span>
              )}
            </td>
            <td className="num mono">{typeof r.rows === 'number' ? n(r.rows) : '—'}</td>
            <td className="num mono dim">
              {typeof r.duration_ms === 'number' ? `${n(r.duration_ms)} ms` : '—'}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function AgentDetail({
  agent,
  who,
  since,
  until,
  count,
}: {
  agent: Agent;
  who: Identity;
  since: string;
  until: string;
  count: number;
}) {
  const [tab, setTab] = useState<TabId>('overview');
  const runs = useQuery({
    queryKey: ['agent-runs', agent.agent, since, until],
    queryFn: async () =>
      (
        unwrap(
          await api.GET('/api/v1/history', {
            params: { query: { key: agent.agent, since, until, limit: RUNS_READ } },
          }),
        ).items as Run[]
      ).filter((r) => r.transport === 'mcp'),
    enabled: agent.agent !== '-',
    retry: false,
  });
  const failed = Object.values(agent.refusals).reduce((sum, c) => sum + c, 0);
  const writes = Object.values(agent.writes ?? {}).reduce((sum, c) => sum + c, 0);
  const list = agent.agent === '-' ? [] : runs.data;
  const tabs = [
    { id: 'overview' as const, label: 'Overview' },
    {
      id: 'tools' as const,
      label: 'Tools used',
      count: Object.keys(agent.queries).length + (agent.adhoc_calls ? 1 : 0),
    },
    { id: 'sql' as const, label: 'Ad-hoc SQL', count: agent.top_statements.length },
    { id: 'refusals' as const, label: 'Failed or refused', count: failed },
    { id: 'writes' as const, label: 'Writes asked', count: writes },
    { id: 'calls' as const, label: 'Latest calls' },
  ];
  return (
    <section className="agent-detail" aria-label={`Agent ${agent.agent}`}>
      <div className="vtabbed">
        <SideTabs label={`About ${agent.agent}`} prefix="agent" tabs={tabs} active={tab} onSelect={setTab} />
        <div className="agent-panel" role="tabpanel" id={`agent-${tab}`} aria-labelledby={`agent-tab-${tab}`}>
          {tab === 'overview' && (
            <Overview agent={agent} who={who} runs={list} since={since} until={until} count={count} />
          )}
          {tab === 'tools' && <Tools agent={agent} onSql={() => setTab('sql')} />}
          {tab === 'sql' && <Sql agent={agent} />}
          {tab === 'refusals' && <Refusals agent={agent} />}
          {tab === 'writes' && <Writes agent={agent} />}
          {tab === 'calls' &&
            (runs.isError ? <p className="hint">{runs.error.message}</p> : <Calls runs={list} />)}
        </div>
      </div>
    </section>
  );
}
