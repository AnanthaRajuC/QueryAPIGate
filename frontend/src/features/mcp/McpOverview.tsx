import { useQuery } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import { Link, useSearchParams } from 'react-router';

import { api, unwrap, type Schemas } from '@/api/client';
import { useAllQueries, useCollections } from '@/app/data';
import { Loading } from '@/app/feedback';
import { StatTile } from '@/components/StatTile';
import { Time } from '@/components/Time';

import { WINDOWS } from './mcpApi';

// The MCP server at a glance (its Overview tab): over a window (24 hours, 7 or 30 days - ?hours= in the URL) the calls
// agents made, how many failed or were refused and why, the rows they read and the results masking changed; the tools
// agents can see, by collection, with who is granted each collection; which collections agents used most; the
// published queries taken off MCP; and the agents calling each tool. From the tools list, collections, saved queries
// and the agent usage report (GET /api/v1/usage/agents).

type Tool = Schemas['McpToolList']['items'][number];
type Agent = Schemas['AgentUsage'];

/** What an ad-hoc run is, as a tool: the agent usage report counts execute_sql calls. */
const ADHOC_TOOL = 'execute_sql';

export function McpOverview({ tools, toolsPending }: { tools: Tool[] | undefined; toolsPending: boolean }) {
  const [params, setParams] = useSearchParams();
  const asked = Number(params.get('hours'));
  const span = WINDOWS.find((w) => w.hours === asked) ?? WINDOWS[0]!;
  const HOURS = span.hours;
  const setWindow = (hours: number) => {
    const next = new URLSearchParams(params);
    if (hours === WINDOWS[0]!.hours) next.delete('hours');
    else next.set('hours', String(hours));
    setParams(next, { replace: true });
  };
  const collections = useCollections();
  const queries = useAllQueries();
  const usage = useQuery({
    queryKey: ['usage', 'agents', 'mcp-overview', HOURS],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/usage/agents', { params: { query: { hours: HOURS } } })),
    retry: false,
  });

  if (toolsPending || collections.isPending) return <Loading text="Loading the MCP server's tools…" />;
  const list = tools ?? [];
  const exposed = new Set(list.filter((t) => t.kind === 'saved query').map((t) => t.name));
  const builtIn = list.filter((t) => t.kind !== 'saved query').map((t) => t.name);
  const info = collections.data ?? { collections: {}, uncollected: [] };

  // the tools, by collection - what an agent with a grant to it can call
  const rows = Object.entries(info.collections)
    .map(([name, c]) => ({
      name,
      roles: c.roles,
      keys: c.keys,
      tools: c.queries.filter((q) => exposed.has(q)),
    }))
    .filter((r) => r.tools.length)
    .sort((a, b) => a.name.localeCompare(b.name));
  const loose = info.uncollected.filter((q) => exposed.has(q));

  // usage over the window: calls per query, then per collection
  const agents: Agent[] = usage.data?.items ?? [];
  const callsOf: Record<string, number> = {};
  for (const a of agents) for (const [q, n] of Object.entries(a.queries)) callsOf[q] = (callsOf[q] ?? 0) + n;
  const adhoc = agents.reduce((n, a) => n + a.adhoc_calls, 0);
  const collectionOf = (q: string) =>
    Object.entries(info.collections).find(([, c]) => c.queries.includes(q))?.[0] ?? null;
  const byCollection: Record<string, number> = {};
  for (const [q, n] of Object.entries(callsOf)) {
    const c = collectionOf(q) ?? 'Not in a collection';
    byCollection[c] = (byCollection[c] ?? 0) + n;
  }
  if (adhoc) byCollection['Ad-hoc SQL'] = adhoc;
  const ranked = Object.entries(byCollection).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = agents.reduce((n, a) => n + a.calls, 0);
  const sum = (f: (a: Agent) => number) => agents.reduce((n, a) => n + f(a), 0);
  const failed = sum((a) => a.errors);
  const writes = sum((a) => Object.values(a.writes ?? {}).reduce((n, c) => n + c, 0));
  const reasons: Record<string, number> = {};
  for (const a of agents)
    for (const [code, n] of Object.entries(a.refusals)) reasons[code] = (reasons[code] ?? 0) + n;
  const refusals = Object.entries(reasons).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  // published queries that are no tool: taken off MCP
  const offMcp = (queries.data ?? []).filter((q) => q.published_version !== null && !exposed.has(q.name));

  // the agents calling each tool
  const byTool: Record<string, { agent: string; calls: number; last: string | null }[]> = {};
  for (const a of agents) {
    const add = (tool: string, calls: number) =>
      (byTool[tool] ??= []).push({ agent: a.agent, calls, last: a.last_seen ?? null });
    for (const [q, n] of Object.entries(a.queries)) add(q, n);
    if (a.adhoc_calls) add(ADHOC_TOOL, a.adhoc_calls);
  }
  const toolRows = Object.entries(byTool)
    .map(([tool, users]) => ({
      tool,
      users: users.sort((x, y) => y.calls - x.calls),
      calls: users.reduce((n, u) => n + u.calls, 0),
    }))
    .sort((a, b) => b.users.length - a.users.length || b.calls - a.calls || a.tool.localeCompare(b.tool));

  return (
    <section
      className="mcp-tab mcp-overview"
      id="mcp-overview"
      role="tabpanel"
      aria-labelledby="mcp-tab-overview"
    >
      <div className="mcp-ov-head">
        <h3 id="mcp-ov-calls">Agents&apos; calls, last {span.label}</h3>
        <span className="spacer" />
        <div className="seg" role="group" aria-label="Window">
          {WINDOWS.map((w) => (
            <button
              key={w.hours}
              type="button"
              aria-pressed={w.hours === HOURS}
              className={w.hours === HOURS ? 'on' : undefined}
              onClick={() => setWindow(w.hours)}
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>
      {usage.isSuccess && (
        <div className="stat-tiles mcp-ov-tiles" role="group" aria-labelledby="mcp-ov-calls">
          <StatTile
            label="Calls"
            value={total.toLocaleString()}
            sub={`by ${agents.length} ${agents.length === 1 ? 'agent' : 'agents'}`}
          />
          <StatTile
            label="Failed or refused"
            value={failed.toLocaleString()}
            warn={failed > 0}
            sub={total ? `${Math.round((100 * failed) / total)}% of calls` : 'none'}
          />
          <StatTile
            label="Rows read"
            value={sum((a) => a.rows).toLocaleString()}
            sub="all results together"
          />
          <StatTile
            label="Masked results"
            value={sum((a) => a.masked_calls).toLocaleString()}
            sub="calls masking changed"
          />
          <StatTile label="Ad-hoc SQL" value={adhoc.toLocaleString()} sub="execute_sql calls" />
          <StatTile label="Write requests" value={writes.toLocaleString()} sub="asked through write tools" />
        </div>
      )}
      {refusals.length > 0 && (
        <section className="mcp-ov-block" aria-labelledby="mcp-ov-refused">
          <h3 id="mcp-ov-refused">Why calls failed or were refused</h3>
          <ul className="mcp-ov-reasons">
            {refusals.map(([code, n]) => (
              <li key={code}>
                <span className="mono">{code}</span> <span className="count">{n}</span>
              </li>
            ))}
          </ul>
          <p className="mcp-ov-foot">
            <Link to="/agents">Agents</Link> has which agent, and each statement.
          </p>
        </section>
      )}

      <div className="mcp-ov-row">
        <section className="mcp-ov-block mcp-ov-wide" aria-labelledby="mcp-ov-tools">
          <h3 id="mcp-ov-tools">Tools by collection</h3>
          {!rows.length && !loose.length && !builtIn.length ? (
            <p className="hint">No tools yet: publish a saved query, and it is a tool.</p>
          ) : (
            <div className="mcp-ov-scroll">
              <table className="grid mcp-ov-table">
                <thead>
                  <tr>
                    <th>Collection</th>
                    <th>Granted to</th>
                    <th>Tools</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.name}>
                      <td className="mcp-ov-name">{r.name}</td>
                      <td>
                        <Grants roles={r.roles} keys={r.keys} />
                      </td>
                      <td>
                        <Chips names={r.tools} />
                      </td>
                    </tr>
                  ))}
                  {loose.length > 0 && (
                    <tr>
                      <td className="dim">Not in a collection</td>
                      <td className="dim" title="A key or role reaches these through a connection grant">
                        connection grants
                      </td>
                      <td>
                        <Chips names={loose} />
                      </td>
                    </tr>
                  )}
                  {builtIn.length > 0 && (
                    <tr>
                      <td className="dim">Built in</td>
                      <td className="dim" title="Any key granted a connection, within its grants">
                        keys with a connection
                      </td>
                      <td>
                        <Chips names={builtIn} />
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
          <p className="mcp-ov-foot">
            {rows.length + (loose.length ? 1 : 0) + (builtIn.length ? 1 : 0)} rows ·{' '}
            {exposed.size + builtIn.length} tools
          </p>
        </section>

        <section className="mcp-ov-block mcp-ov-narrow" aria-labelledby="mcp-ov-used">
          <h3 id="mcp-ov-used">Most used, last {span.label}</h3>
          {usage.isPending ? (
            <Loading />
          ) : usage.isError ? (
            <p className="hint">{usage.error.message}</p>
          ) : !total ? (
            <p className="hint">No MCP calls in the last {span.label}.</p>
          ) : (
            <>
              <p className="mcp-ov-total">
                <b>{total}</b> {total === 1 ? 'call' : 'calls'}
                <span>
                  {' '}
                  by {agents.length} {agents.length === 1 ? 'agent' : 'agents'}
                </span>
              </p>
              {/* ranked bars on one baseline, largest first - the parts compared, which a ring does poorly */}
              <ol className="mcp-ov-bars" aria-label="MCP calls by collection">
                {ranked.map(([name, n]) => (
                  <li key={name} title={`${name}: ${n} ${n === 1 ? 'call' : 'calls'}`}>
                    <span className="mcp-ov-bar-name">{name}</span>
                    <span className="mcp-ov-bar-track" aria-hidden="true">
                      <span className="mcp-ov-bar" style={{ width: `${(100 * n) / ranked[0]![1]}%` }} />
                    </span>
                    <span className="mcp-ov-bar-n">{n}</span>
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>
      </div>

      <section className="mcp-ov-block" aria-labelledby="mcp-ov-off">
        <h3 id="mcp-ov-off">Taken off MCP</h3>
        {queries.isPending ? (
          <Loading />
        ) : !offMcp.length ? (
          <p className="hint">Every published saved query is a tool.</p>
        ) : (
          <div className="mcp-ov-scroll">
            <table className="grid mcp-ov-table">
              <thead>
                <tr>
                  <th>Saved query</th>
                  <th>Collection</th>
                  <th>Status</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                {offMcp.map((q) => (
                  <tr key={q.name}>
                    <td>
                      <Link className="run-query" to={`/queries/${encodeURIComponent(q.name)}`}>
                        {q.name}
                      </Link>
                    </td>
                    <td className="dim">{q.collection ?? '—'}</td>
                    <td>
                      <span
                        className="tag mcp-off"
                        title="Published, and served at /q/, but hidden from agents: its MCP switch is off"
                      >
                        off MCP
                      </span>
                    </td>
                    <td className="dim mcp-ov-desc">{q.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {offMcp.length > 0 && (
          <p className="mcp-ov-foot">
            {offMcp.length} {offMcp.length === 1 ? 'query' : 'queries'}
          </p>
        )}
      </section>

      <section className="mcp-ov-block" aria-labelledby="mcp-ov-agents">
        <h3 id="mcp-ov-agents">Agents using each tool, last {span.label}</h3>
        {usage.isPending ? (
          <Loading />
        ) : usage.isError ? (
          <p className="hint">{usage.error.message}</p>
        ) : !toolRows.length ? (
          <p className="hint">No agent has called a tool in the last {span.label}.</p>
        ) : (
          <AgentsByTool rows={toolRows} />
        )}
        <p className="mcp-ov-foot">
          <Link to="/agents">Agents</Link> has each agent&apos;s calls, refusals and statements.
        </p>
      </section>
    </section>
  );
}

function Grants({ roles, keys }: { roles: string[]; keys: string[] }) {
  if (!roles.length && !keys.length) return <span className="dim">no role or key</span>;
  return (
    <span className="tags">
      {roles.map((r) => (
        <span key={r} className="tag mcp-role" title={`Role ${r}`}>
          {r}
        </span>
      ))}
      {keys.length > 0 && (
        <span className="dim" title={keys.join(', ')}>
          {roles.length ? '+ ' : ''}
          {keys.length} {keys.length === 1 ? 'key' : 'keys'}
        </span>
      )}
    </span>
  );
}

function Chips({ names }: { names: string[] }) {
  return (
    <span className="tags mcp-chips">
      {names.map((n) => (
        <span key={n} className="tag">
          {n}
        </span>
      ))}
    </span>
  );
}

type ToolRow = {
  tool: string;
  calls: number;
  users: { agent: string; calls: number; last: string | null }[];
};

/** Each tool with how many agents called it; opened, the agents, their calls and when each last called. */
function AgentsByTool({ rows }: { rows: ToolRow[] }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (tool: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (next.has(tool)) next.delete(tool);
      else next.add(tool);
      return next;
    });
  return (
    <div className="mcp-ov-scroll">
      <table className="grid mcp-ov-table">
        <thead>
          <tr>
            <th>Tool</th>
            <th className="num">Agents</th>
            <th className="num">Calls</th>
            <th>Last call</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const shown = open.has(r.tool);
            const last =
              r.users
                .map((u) => u.last)
                .filter((t): t is string => Boolean(t))
                .sort()
                .pop() ?? null;
            return (
              <Fragment key={r.tool}>
                <tr>
                  <td>
                    <button
                      type="button"
                      className="mcp-ov-toggle"
                      aria-expanded={shown}
                      onClick={() => toggle(r.tool)}
                    >
                      <span className="mono">{r.tool}</span>
                      <span className="mcp-ov-chevron" aria-hidden="true">
                        {shown ? '▾' : '▸'}
                      </span>
                    </button>
                  </td>
                  <td className="num">
                    <span className="count">{r.users.length}</span>
                  </td>
                  <td className="num mono">{r.calls}</td>
                  <td className="mono dim">
                    <Time value={last} short />
                  </td>
                </tr>
                {shown &&
                  r.users.map((u) => (
                    <tr key={r.tool + '/' + u.agent} className="mcp-ov-sub">
                      <td>
                        <Link to="/agents" className="run-query">
                          {u.agent}
                        </Link>
                      </td>
                      <td />
                      <td className="num mono">{u.calls}</td>
                      <td className="mono dim" title="This agent's last call, to any tool">
                        <Time value={u.last} short />
                      </td>
                    </tr>
                  ))}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
