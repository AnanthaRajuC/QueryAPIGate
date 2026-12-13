import { Fragment, useState } from 'react';
import { Link, useSearchParams } from 'react-router';

import { Loading } from '@/app/feedback';
import { useApiKeys, useCan, useRoles } from '@/app/data';
import { NoMatches, SortHeader, TableFilter } from '@/components/TableControls';
import { useTableControls, type Column } from '@/components/useTableControls';
import { ActivitySpark } from '@/features/access/KeyActivity';
import { useQueryActivityMap } from '@/features/access/activity';

import { seeAsParts, useMcpTools, type McpServer, type McpTool } from './mcpApi';

// The MCP server's Tools tab: what tools/list returns - to any caller in this workspace, or, chosen in "See as", to an
// agent using one API key or signed in with one role (kept in the URL as ?as=key:<name>). Each tool opens to what an
// agent is told of it: its arguments, typed and required or not, the columns its result has, and whether it writes.

const COLUMNS: Column<McpTool>[] = [
  { key: 'name', label: 'Name', sort: (t) => t.name },
  { key: 'kind', label: 'Kind', sort: (t) => t.kind },
  { key: 'params', label: 'Parameters', sort: (t) => t.params.length || null },
  { key: 'description', label: 'Description', sort: (t) => t.description },
  { key: 'activity', label: 'MCP activity (30d)' },
];

const toolText = (t: McpTool) => [
  t.name,
  t.kind,
  t.read_only ? 'read-only' : 'writes',
  t.query,
  ...t.params,
  t.description,
];

/** What a tool does to data, as tags: read-only, or a write - approved by a person, or insert-only. */
function Hints({ tool }: { tool: McpTool }) {
  return (
    <>
      <span className="tag">{tool.kind === 'ad-hoc' ? 'built in' : 'saved query'}</span>
      {tool.read_only ? (
        <span className="tag">read-only</span>
      ) : (
        <span
          className="tag mcp-writes"
          title={
            tool.approval
              ? 'A person approves each call before it runs'
              : 'Only adds rows; runs without an approval'
          }
        >
          {tool.approval ? 'writes, approved' : 'inserts'}
        </span>
      )}
    </>
  );
}

function ToolDetail({ tool, maxRows }: { tool: McpTool; maxRows: number | undefined }) {
  return (
    <div className="mcp-tool-detail">
      <section aria-label={`Arguments of ${tool.name}`}>
        <h4>Arguments</h4>
        {tool.parameters.length ? (
          <table className="grid mcp-args">
            <tbody>
              {tool.parameters.map((p) => (
                <tr key={p.name}>
                  <td className="mono">{p.name}</td>
                  <td className="mono dim">{p.type}</td>
                  <td>
                    {p.required ? (
                      <span className="tag">required</span>
                    ) : (
                      <span className="dim">optional</span>
                    )}
                  </td>
                  <td className="dim">{p.description ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="dim">None: an agent calls it as it is.</p>
        )}
      </section>
      <section aria-label={`Result of ${tool.name}`}>
        <h4>Result</h4>
        {!tool.read_only ? (
          <p className="dim">
            {tool.approval
              ? 'The first call answers where a person approves it; the call again, with that approval, runs it and says how many rows it changed.'
              : 'How many rows it added; the same idempotency_key on a retry returns the first answer.'}
          </p>
        ) : tool.columns.length ? (
          <>
            <ul className="mcp-cols">
              {tool.columns.map((c) => (
                <li key={c.name} title={c.description ?? undefined}>
                  <span className="mono">{c.name}</span>
                  {c.type !== 'any' && <span className="dim mono"> {c.type}</span>}
                </li>
              ))}
            </ul>
            <p className="dim">
              Rows, up to {maxRows ?? 'the MCP row cap'} a call - typed, so an agent reads them right.
            </p>
          </>
        ) : (
          <p className="dim">
            {tool.kind === 'ad-hoc'
              ? 'What it finds - its own shape, described in its output schema.'
              : 'Rows - their columns not known yet: run it once in API Repository, and agents are told their types.'}
          </p>
        )}
        {tool.query && (
          <Link className="btn sm" to={`/queries/${encodeURIComponent(tool.query)}`}>
            Open in API Repository
          </Link>
        )}
      </section>
    </div>
  );
}

export function McpTools({ server }: { server: McpServer | undefined }) {
  const [params, setParams] = useSearchParams();
  const as = params.get('as') ?? '';
  const who = seeAsParts(as);
  const can = useCan();
  const mayRead = can('access.read');
  const keys = useApiKeys();
  const roles = useRoles();
  const tools = useMcpTools(as);
  const activity = useQueryActivityMap();
  const list = tools.data ?? [];
  const table = useTableControls(list, { columns: COLUMNS, text: toolText });
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (name: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  const choose = (value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set('as', value);
    else next.delete('as');
    setParams(next, { replace: true });
  };
  const keyNames = Object.keys(keys.data ?? {}).sort();
  const roleNames = Object.keys(roles.data ?? {}).sort();

  return (
    <section className="mcp-tab" id="mcp-tools" role="tabpanel" aria-labelledby="mcp-tab-tools">
      <div className="mcp-intro-row">
        {mayRead && (
          <label className="mcp-seeas">
            See as
            <select value={as} onChange={(e) => choose(e.target.value)}>
              <option value="">Any caller (every grant)</option>
              {keyNames.length > 0 && (
                <optgroup label="An agent using API key">
                  {keyNames.map((k) => (
                    <option key={k} value={`key:${k}`}>
                      {k}
                    </option>
                  ))}
                </optgroup>
              )}
              {roleNames.length > 0 && (
                <optgroup label="An agent signed in with role">
                  {roleNames.map((r) => (
                    <option key={r} value={`role:${r}`}>
                      {r}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
        )}
        <p className="mcp-intro">
          {who?.kind === 'key' ? (
            <>
              What tools/list returns to an agent using key{' '}
              <Link to={`/api-keys/${encodeURIComponent(who.name)}`}>{who.name}</Link>, by its grants - an
              inactive or expired key is refused before it lists anything.
            </>
          ) : who?.kind === 'role' ? (
            <>
              What tools/list returns to an agent signed in with role <Link to="/roles">{who.name}</Link>
              {server?.oauth && server.role === who.name
                ? ' - every OAuth caller’s, unless a claim names another'
                : ''}
              .
            </>
          ) : (
            'What tools/list returns for an unrestricted caller in this workspace. Click a tool for what an agent is told of it.'
          )}
        </p>
        {list.length > 0 && (
          <TableFilter
            controls={table}
            id="mcp-tools-filter"
            placeholder="Filter tools…"
            label="Filter tools"
          />
        )}
      </div>
      {tools.isPending ? (
        <Loading text="Loading tools…" />
      ) : tools.isError ? (
        <div className="hint">{tools.error.message}</div>
      ) : !list.length ? (
        <div className="empty">
          <strong>{who ? `No tools for this ${who.kind}` : 'No tools yet'}</strong>
          <span>
            {who
              ? `Its agent would see none: grant the ${who.kind} a collection, a query or a connection.`
              : 'Publish a saved query, or grant a key a connection, and it appears here as a tool.'}
          </span>
        </div>
      ) : (
        <table className="grid mcp-tools-table">
          <thead>
            <tr>
              {table.columns.map((c) => (
                <SortHeader key={c.key} controls={table} column={c} />
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((t) => {
              const shown = open.has(t.name);
              return (
                <Fragment key={t.name}>
                  <tr className={shown ? 'mcp-open' : undefined}>
                    <td>
                      <button
                        type="button"
                        className="mcp-ov-toggle"
                        aria-expanded={shown}
                        aria-controls={`mcp-tool-${t.name}`}
                        onClick={() => toggle(t.name)}
                      >
                        <span className="mcp-ov-chevron" aria-hidden="true">
                          {shown ? '▾' : '▸'}
                        </span>
                        <span className="mono">{t.name}</span>
                      </button>
                      {t.query && t.query !== t.name && (
                        <div className="dim mcp-runs" title="The saved query this tool runs">
                          runs {t.query}
                        </div>
                      )}
                    </td>
                    <td>
                      <span className="tags">
                        <Hints tool={t} />
                      </span>
                    </td>
                    <td className="mono">
                      {t.parameters.length
                        ? t.parameters.map((p, i) => (
                            <Fragment key={p.name}>
                              {i ? ', ' : ''}
                              {p.name}
                              {p.required ? <span title="required">*</span> : null}
                            </Fragment>
                          ))
                        : '—'}
                    </td>
                    <td>{t.description}</td>
                    <td className="spark-cell">
                      {t.query ? (
                        <ActivitySpark
                          label={t.name}
                          items={(activity.by[t.query] ?? []).filter((r) => r.transport === 'mcp')}
                          isPending={activity.isPending}
                          isError={activity.isError}
                        />
                      ) : (
                        <span className="dim" title="Built-in tool - its calls aren't tracked per tool">
                          —
                        </span>
                      )}
                    </td>
                  </tr>
                  {shown && (
                    <tr className="mcp-tool-row" id={`mcp-tool-${t.name}`}>
                      <td colSpan={COLUMNS.length}>
                        <ToolDetail tool={t} maxRows={server?.max_rows} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {!table.rows.length && <NoMatches controls={table} span={COLUMNS.length} />}
          </tbody>
        </table>
      )}
    </section>
  );
}
