import { useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';

import { timedFetch } from '@/api/client';
import type { ApiKeyEntry, RoleEntry } from '@/app/data';
import { useCan, useConnections, useSettings } from '@/app/data';
import { useWorkspaceInUse } from '@/app/workspaceHooks';
import { copyText, Empty, Field, Loading, useFeedback } from '@/app/feedback';
import { preferredPageSize, readPrefs } from '@/app/prefs';
import { CodeBox } from '@/components/CodeBox';
import { KeyIcon, ShieldIcon, WorkspaceIcon } from '@/components/icons';
import { readResult, Results, type ResultData } from '@/components/Results';
import { SideTabs } from '@/components/SideTabs';
import { formatSql, PARSEABLE_DIALECTS, shQuote } from '@/lib/sql';

import {
  usePlanCheck,
  useQueryActions,
  useQueryFlow,
  type HistoryEntry,
  type ParameterRule,
  type Query,
  type QueryVersion,
} from './api';
import { useAccessDrawers } from '@/features/access/forms';
import { presetQuery } from '@/features/accessmap/state';

import { AccessCell, AccessPill, ReachDot, type Reach } from './reach';
import { Time } from '@/components/Time';

// The saved-query detail tabs - Run, SQL, History, Metrics, Access (the keys and roles that reach the query, and who
// can call it), Cache and Connect (curl, CLI, MCP) - each part ported from its classic renderer (ui.py renderRunTab,
// renderSqlTab, renderHistoryTab, renderCurlTab, renderQueryKeysTab, renderQueryRolesTab, the Access box + flow
// diagram, renderCacheTab, renderQueryMetricsTab, renderCliTab), reading the Management API, not the legacy routes.

const preferredFormat = () => readPrefs().format;

/** A parameter's declared shape as the classic tables show it: type, constraints (key=value) and description. */
function declared(rule: ParameterRule | undefined) {
  if (!rule) return { type: '', constraints: '', description: '' };
  const { type, description, required, items, ...rest } = rule;
  const parts = Object.entries(rest).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  if (required === false && !('default' in rest)) parts.unshift('required=false');
  // A list (experimental): typed in the form comma-separated, sent as the name repeated
  if (type === 'array') parts.unshift('comma-separated');
  return {
    type: type === 'array' ? `list of ${items ?? ''}` : (type ?? ''),
    constraints: parts.join('  '),
    description: description ?? '',
  };
}

/** A parameter's query-string pairs: a list's comma-separated items each its own, `?ids=1&ids=2`. */
function queryPairs(name: string, value: string, rule: ParameterRule | undefined) {
  const items = rule?.type === 'array' ? value.split(',').map((item) => item.trim()) : [value];
  return items.map((item) => `${encodeURIComponent(name)}=${encodeURIComponent(item)}`);
}

/** Parameters callers supply - every placeholder except those bound from the caller's token (from_claim). */
function callerParams(v: QueryVersion) {
  return v.placeholders.filter((p) => !v.parameters[p]?.from_claim);
}

/** ?version= is needed for anything but the published version. */
function versionSuffix(query: Query, v: QueryVersion) {
  return v.version === query.published_version ? null : v.version;
}

// ---- Run ----

export function RunTab({ query, v }: { query: Query; v: QueryVersion }) {
  const connections = useConnections();
  const { showError } = useFeedback();
  const params = callerParams(v);
  const [values, setValues] = useState<Record<string, string>>({});
  const [connection, setConnection] = useState('');
  const [format, setFormat] = useState(preferredFormat);
  const [size, setSize] = useState(preferredPageSize);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ResultData | null>(null);
  const version = versionSuffix(query, v);
  const url = `q/${encodeURIComponent(query.name)}`;

  async function run(page: number, pageSize = size) {
    const qs = params.filter((p) => values[p]).flatMap((p) => queryPairs(p, values[p]!, v.parameters[p]));
    qs.push(`format=${format}`, `page=${page}`, `page_size=${pageSize}`);
    if (version) qs.push(`version=${version}`);
    if (connection) qs.push(`connection_name=${encodeURIComponent(connection)}`);
    showError('');
    setRunning(true);
    try {
      const { response, elapsed } = await timedFetch(`/${url}?${qs.join('&')}`);
      const data = await readResult(response, {
        page,
        size: pageSize,
        format,
        elapsed,
        filename: query.name,
      });
      if (data.error) showError(data.error, { status: data.status });
      setResult(data);
    } catch (e) {
      setResult({
        ok: false,
        status: 0,
        statusText: '',
        contentType: '',
        headers: [],
        page,
        size: pageSize,
        hasMore: false,
        elapsed: 0,
        format,
        error: 'Network error: ' + (e as Error).message,
      });
    } finally {
      setRunning(false);
    }
  }

  return (
    <>
      <form
        noValidate
        style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void run(1);
        }}
      >
        <div className="get-row">
          <span className="method">GET</span>
          <span className="endpoint" title={`/${url}`}>
            {`/${url}${version ? `?version=${version}` : ''}`}
          </span>
          <select
            id="rq-connection"
            aria-label="Connection"
            value={connection}
            onChange={(e) => setConnection(e.target.value)}
          >
            <option value="">{`saved: ${v.connection_name || 'none'}`}</option>
            {(connections.data ?? []).map((c) => (
              <option key={c.name} value={c.name}>
                {c.name + (c.active ? '' : ' (inactive)')}
              </option>
            ))}
          </select>
          <select
            id="rq-format"
            aria-label="Format"
            value={format}
            onChange={(e) => setFormat(e.target.value)}
          >
            {['json', 'csv', 'tsv', 'xml', 'yaml', 'ndjson', 'xlsx', 'parquet'].map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
          <select
            id="rq-page-size"
            aria-label="Page size"
            value={String(size)}
            onChange={(e) => setSize(Number(e.target.value))}
          >
            {[10, 25, 50, 100, 500].map((n) => (
              <option key={n} value={String(n)}>
                {n} rows
              </option>
            ))}
          </select>
          <button type="submit" className="btn primary md" style={{ padding: '0 16px' }} disabled={running}>
            Run
          </button>
        </div>
        {params.length ? (
          <div className="panel" style={{ overflow: 'auto' }}>
            <table className="grid">
              <thead>
                <tr>
                  {['Name', 'Type', 'Constraints', 'Description'].map((t) => (
                    <th key={t}>{t}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {params.map((p) => {
                  const rule = v.parameters[p];
                  const decl = declared(rule);
                  const required = !rule || (rule.required && !('default' in rule));
                  return (
                    <tr key={p}>
                      <td>
                        <span className="name">{p}</span>
                        {required ? <span className="req"> *</span> : null}
                      </td>
                      <td className="mono">{decl.type}</td>
                      <td>
                        <input
                          id={`run-q-${p}`}
                          className="mono"
                          spellCheck={false}
                          autoComplete="off"
                          placeholder={decl.constraints}
                          required={required}
                          type={rule?.type === 'integer' ? 'number' : 'text'}
                          value={values[p] ?? ''}
                          aria-label={p}
                          onChange={(e) => setValues((all) => ({ ...all, [p]: e.target.value }))}
                        />
                      </td>
                      <td>{decl.description}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="hint run-noparams">No parameters. This query runs as-is.</p>
        )}
        {v.status === 'draft' && (
          <div className="hint">
            A draft: only the admin key can run it (with <code>?version={v.version}</code>) until it is
            published.
          </div>
        )}
      </form>
      {result || running ? (
        <Results
          result={result}
          running={running}
          filename={query.name}
          layout="side"
          onPage={(n) => void run(n)}
          onPageSize={(n) => {
            setSize(n);
            void run(1, n);
          }}
        />
      ) : (
        <div className="run-empty">Run the query to see its rows here.</div>
      )}
    </>
  );
}

// ---- SQL ----

/** The SQL tab's sections, in tabs down the left (SideTabs) as Metrics and Access have. */
type SqlPart = 'parameters' | 'columns' | 'query' | 'plan' | 'flow';

const SQL_PARTS: { id: SqlPart; label: string; tag?: string }[] = [
  { id: 'parameters', label: 'Parameters' },
  { id: 'columns', label: 'Result columns', tag: 'experimental' },
  { id: 'query', label: 'Query' },
  { id: 'plan', label: 'Query plan', tag: 'experimental' },
  { id: 'flow', label: 'Query flow' },
];

/** The icons of the SQL tab's sections: plain geometry, stroked by .vtab-icon. */
function SqlIcon({ id }: { id: SqlPart }) {
  const d = {
    parameters: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4',
    columns: 'M3 4h18v16H3zM9 4v16M15 4v16M3 9h18',
    query: 'M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 4l-3 16',
    plan: 'M4 5h7v4H4zM13 15h7v4h-7zM7.5 9v3a2 2 0 0 0 2 2h4M4 15h5v4H4z',
    flow: 'M3 5h6v4H3zM15 15h6v4h-6zM9 7h3a2 2 0 0 1 2 2v6a2 2 0 0 0 2 2',
  }[id];
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

/** A version's SQL, in sections down the left: its parameters, its result columns, the query itself, its plan (SQL
 * queries only) and the tables it reads. It opens on Parameters. */
export function SqlTab({ query, v }: { query: Query; v: QueryVersion }) {
  const parts = SQL_PARTS.filter((p) => p.id !== 'plan' || v.query_type === 'sql');
  const [asked, setShown] = useState<SqlPart>('parameters');
  const shown = parts.some((p) => p.id === asked) ? asked : 'parameters';
  const counts: Partial<Record<SqlPart, number>> = {
    parameters: Object.keys(v.parameters).length,
    ...(v.result_columns && !v.result_columns.error ? { columns: v.result_columns.columns.length } : {}),
  };
  return (
    <div className="vtabbed sql-tabbed">
      <SideTabs
        label="SQL sections"
        prefix="sql"
        tabs={parts.map((x) => ({ ...x, icon: <SqlIcon id={x.id} />, count: counts[x.id] }))}
        active={shown}
        onSelect={setShown}
      />
      <section
        className="access-panel"
        id={`sql-${shown}`}
        role="tabpanel"
        aria-labelledby={`sql-tab-${shown}`}
      >
        {shown === 'parameters' && <Parameters v={v} />}
        {shown === 'columns' && <ResultColumns query={query} v={v} />}
        {shown === 'query' && <QuerySource query={query} v={v} />}
        {shown === 'plan' && <PlanCheck key={v.version} query={query} v={v} />}
        {shown === 'flow' && <FlowPanel query={query} v={v} reach={null} />}
      </section>
    </div>
  );
}

function Parameters({ v }: { v: QueryVersion }) {
  const keys = Object.keys(v.parameters);
  return (
    <>
      <h4 className="access-h">
        Parameters <span className="count">{keys.length}</span>
      </h4>
      {!keys.length ? (
        <div className="hint">This version declares no query_parameters.</div>
      ) : (
        <div className="panel" style={{ overflow: 'auto' }}>
          <table className="grid">
            <thead>
              <tr>
                {['Name', 'Type', 'Constraints', 'Description'].map((t) => (
                  <th key={t}>{t}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => {
                const decl = declared(v.parameters[k]);
                return (
                  <tr key={k}>
                    <td>
                      <span className="name">{k}</span>
                    </td>
                    <td className="mono">{decl.type}</td>
                    <td className="mono dim">{decl.constraints}</td>
                    <td>{decl.description}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/** The query itself - formatted when it was saved on one line - with Copy SQL and the version's raw file. */
function QuerySource({ query, v }: { query: Query; v: QueryVersion }) {
  const { toast } = useFeedback();
  const connections = useConnections();
  const dialect = connections.data?.find((c) => c.name === v.connection_name)?.db;
  const [raw, setRaw] = useState(false);
  const source = v.query_type === 'mongo' ? JSON.stringify(v.mongo, null, 2) : (v.sql ?? '');
  const needsFormat = v.query_type === 'sql' && !source.includes('\n');
  const flow = useQueryFlow(query.name, v.version, v.query_type === 'sql');
  let shown = source;
  if (needsFormat) {
    shown =
      dialect && PARSEABLE_DIALECTS.includes(dialect) && flow.data?.formatted
        ? flow.data.formatted
        : formatSql(source);
  }
  return (
    <>
      <h4 className="access-h">Query</h4>
      {needsFormat && flow.isPending && dialect && PARSEABLE_DIALECTS.includes(dialect) ? (
        <Loading />
      ) : (
        <CodeBox sql={shown} />
      )}
      <div className="toolbar" style={{ margin: '-6px 0 0' }}>
        <button type="button" className="btn sm ghost" onClick={() => copyText(shown, toast)}>
          Copy SQL
        </button>
        <button type="button" className="btn sm ghost" onClick={() => setRaw((r) => !r)}>
          {raw ? 'Hide raw file' : 'Show raw file'}
        </button>
      </div>
      <pre className="code" hidden={!raw}>
        {JSON.stringify(v, null, 2)}
      </pre>
    </>
  );
}

const PLAN_KINDS: Record<string, string> = {
  full_scan: 'Full scan',
  full_index_scan: 'Full index scan',
  index_unused: 'Index unused',
  big_sort: 'Big sort',
  temporary_table: 'Temporary table',
};

/** The version's plan, checked (experimental): EXPLAIN - never run - and where it reads or sorts a big table. On
 * demand, or shown from the publish or import that checked it. A finding is a warning; nothing is saved or blocked. */
const PLAN_SOURCE = {
  request: 'Checked',
  publish: 'Checked when it was published',
  import: 'Checked when it was imported',
};

function PlanCheck({ query, v }: { query: Query; v: QueryVersion }) {
  const { showError } = useFeedback();
  const actions = useQueryActions(query.name);
  const check = usePlanCheck(query.name, v.version);
  const [showPlan, setShowPlan] = useState(false);
  const run = () =>
    actions.checkPlan.mutate(
      { version: v.version },
      {
        onSuccess: () => showError(''),
        onError: (e) => showError((e as Error).message),
      },
    );
  const values = Object.entries(check?.values ?? {});
  return (
    <div id="plan-check" className="access-panel">
      <h4 className="access-h">
        Query plan <span className="tag-chip">experimental</span>
      </h4>
      <div className="toolbar" style={{ margin: 0 }}>
        <button
          type="button"
          id="check-plan"
          className="btn sm ghost"
          disabled={actions.checkPlan.isPending}
          onClick={run}
        >
          {check ? 'Check again' : 'Check plan'}
        </button>
        <span className="dim">
          {check && !check.error
            ? `${PLAN_SOURCE[check.source]}: ${check.dialect === 'postgres' ? 'PostgreSQL' : 'MySQL'}'s EXPLAIN` +
              (values.length
                ? `, with ${values.map(([k, val]) => `${k}=${JSON.stringify(val)}`).join(', ')}`
                : '') +
              '.'
            : 'EXPLAIN, not run: where the plan reads or sorts a big table - checked when a version is published, or here. A warning, never a block.'}
        </span>
      </div>
      {check?.error ? (
        <div className="hint" id="plan-error">
          Not checked: {check.error}
        </div>
      ) : check && !check.findings.length ? (
        <div className="hint" id="plan-clean">
          Nothing reads or sorts a table of {check.rows.toLocaleString()} rows or more.
        </div>
      ) : check ? (
        <div className="panel" style={{ overflow: 'auto' }}>
          <table className="grid" id="plan-findings">
            <thead>
              <tr>
                {['Finding', 'Table', 'Rows', 'What it means'].map((t) => (
                  <th key={t}>{t}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {check.findings.map((f, i) => (
                <tr key={i}>
                  <td>{PLAN_KINDS[f.kind] ?? f.kind}</td>
                  <td className="mono">{f.table ?? '—'}</td>
                  <td className="mono dim">{f.rows === null ? 'unknown' : f.rows.toLocaleString()}</td>
                  <td>{f.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {check?.plan ? (
        <>
          <div className="toolbar" style={{ margin: '-6px 0 0' }}>
            <button type="button" className="btn sm ghost" onClick={() => setShowPlan((s) => !s)}>
              {showPlan ? 'Hide plan' : 'Show plan'}
            </button>
          </div>
          <pre className="code" hidden={!showPlan}>
            {JSON.stringify(check.plan, null, 2)}
          </pre>
        </>
      ) : null}
    </div>
  );
}

/** A version's result columns and their types (ADR 0034): described when it was saved, at its first run, or again
 * from here - what /openapi.json, MCP and the catalog tell callers its rows hold. */
function ResultColumns({ query, v }: { query: Query; v: QueryVersion }) {
  const { showError, toast } = useFeedback();
  const actions = useQueryActions(query.name);
  const record = v.result_columns;
  const again = () =>
    actions.describe.mutate(
      { version: v.version },
      {
        onSuccess: () => {
          showError('');
          toast(`Described v${v.version} again`);
        },
        onError: (e) => showError((e as Error).message),
      },
    );
  const button = (
    <button
      type="button"
      id="describe-again"
      className="btn sm ghost"
      disabled={actions.describe.isPending}
      onClick={again}
    >
      {record ? 'Describe again' : 'Describe now'}
    </button>
  );
  return (
    <div id="result-columns" className="access-panel">
      <h4 className="access-h">
        Result columns <span className="tag-chip">experimental</span>
      </h4>
      {!record ? (
        <div className="hint">Not described yet - it will be at its next run. {button}</div>
      ) : record.error ? (
        <div className="hint">
          Not described: {record.error} {button}
        </div>
      ) : (
        <>
          <div className="panel" style={{ overflow: 'auto' }}>
            <table className="grid">
              <thead>
                <tr>
                  {['Name', 'Type', 'Database type', 'Null', 'Description'].map((t) => (
                    <th key={t}>{t}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {record.columns.map((c) => (
                  <tr key={c.name}>
                    <td>
                      <span className="name">{c.name}</span>
                    </td>
                    <td className={c.kind === 'unknown' ? 'mono dim' : 'mono'}>
                      {c.kind === 'array' ? `array of ${c.items ?? 'unknown'}` : c.kind}
                      {c.declared ? <span className="dim"> (declared)</span> : null}
                    </td>
                    <td className="mono dim">{c.db_type ?? '—'}</td>
                    <td className="dim">{c.nullable ? 'yes' : 'no'}</td>
                    <td>{v.columns?.[c.name] ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="toolbar" style={{ margin: '-6px 0 0' }}>
            <span className="dim">
              Described <Time value={record.described_at} />
              {record.source === 'run' ? ' at its first run' : ''}.
            </span>
            {button}
          </div>
        </>
      )}
    </div>
  );
}

// ---- History ----

/** A run's parameter values as `name=value`, in the order the run gave them - text quoted, so `""` and a value with
 * spaces read as what they were. */
function parameterPairs(parameters: Record<string, unknown> | undefined) {
  return Object.entries(parameters ?? {}).map(([name, value]) => `${name}=${JSON.stringify(value)}`);
}

/** Whether run history keeps this version's parameter values - off unless switched on, since a value may be personal
 * data (DATA_PROTECTION.md). Changed in place, like cache_ttl and mcp. */
function RecordParameters({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  const can = useCan();
  const { showError, toast } = useFeedback();
  const actions = useQueryActions(query.name);
  const toggle = (on: boolean) =>
    actions.setRecordParameters.mutate(
      { version: v.version, on, etag },
      {
        onSuccess: () => {
          showError('');
          toast(
            on
              ? `v${v.version}'s runs now keep their parameter values`
              : `v${v.version}'s runs no longer keep their parameter values`,
          );
        },
        onError: (e) => showError((e as Error).message),
      },
    );
  return (
    <label className="switch history-params-switch">
      <input
        id="history-record-parameters"
        type="checkbox"
        checked={v.record_parameters}
        disabled={!can('queries.write') || actions.setRecordParameters.isPending}
        onChange={(e) => toggle(e.target.checked)}
      />
      Keep each run’s parameter values
      <span className="hint">
        {' '}
        — off by default: a value may be personal data. Runs from before it was on show none; erasing a
        caller’s history erases them too.
      </span>
    </label>
  );
}

export function HistoryTab({
  query,
  v,
  etag,
  runs,
}: {
  query: Query;
  v: QueryVersion;
  etag: string | null;
  runs: HistoryEntry[];
}) {
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [mcpOnly, setMcpOnly] = useState(false);
  const newest = useMemo(() => [...runs].reverse(), [runs]);
  if (!runs.length)
    return (
      <>
        <RecordParameters query={query} v={v} etag={etag} />
        <Empty title="No runs recorded">{`Runs of v${v.version} through /q/ appear here.`}</Empty>
      </>
    );
  const needle = q.trim().toLowerCase();
  const rows = newest.filter(
    (x) =>
      (!status || x.status === status) &&
      (!mcpOnly || x.transport === 'mcp') &&
      (!needle ||
        [x.connection_name, x.key_name, x.request_id, x.error, ...parameterPairs(x.parameters)]
          .join(' ')
          .toLowerCase()
          .includes(needle)),
  );
  return (
    <>
      <RecordParameters query={query} v={v} etag={etag} />
      <div className="toolbar" style={{ margin: '0 0 10px' }}>
        <select value={status} aria-label="Filter by status" onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          <option value="success">Success</option>
          <option value="error">Failed</option>
        </select>
        <label
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            fontSize: '12.5px',
            whiteSpace: 'nowrap',
          }}
          title="Show only runs an AI agent made over MCP"
        >
          <input type="checkbox" checked={mcpOnly} onChange={(e) => setMcpOnly(e.target.checked)} />
          MCP only
        </label>
        <input
          className="search"
          type="search"
          placeholder="Filter by connection, caller, parameter, request id, error…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <div className="panel" style={{ overflow: 'auto', maxHeight: '60vh' }}>
        {!rows.length ? (
          <Empty>No runs match this filter.</Empty>
        ) : (
          <table className="grid">
            <thead>
              <tr>
                {['', 'Executed at', 'Caller', 'Parameters', 'Rows', 'Duration', 'Request ID', 'Error'].map(
                  (t, i) => (
                    <th key={i} className={i === 4 || i === 5 ? 'num' : ''}>
                      {t}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((x, i) => (
                <tr key={`${x.request_id ?? ''}${i}`}>
                  <td style={{ width: 20, paddingRight: 0 }}>
                    <span
                      className={`dot ${x.status === 'success' ? 'ok' : 'bad'}`}
                      title={String(x.status ?? '')}
                    />
                  </td>
                  <td
                    className="mono dim"
                    style={{ whiteSpace: 'nowrap' }}
                    title={x.connection_name ? 'connection: ' + x.connection_name : undefined}
                  >
                    <Time value={x.executed_at} fallback="" />
                  </td>
                  <td className="mono">{x.key_name ?? ''}</td>
                  <td className="history-params">
                    {x.parameters && Object.keys(x.parameters).length ? (
                      <span className="tags">
                        {parameterPairs(x.parameters).map((pair) => (
                          <span key={pair} className="tag mono" title={pair}>
                            {pair}
                          </span>
                        ))}
                      </span>
                    ) : (
                      <span
                        className="dim"
                        title={
                          v.record_parameters
                            ? 'None given, or run before values were kept'
                            : 'Not kept - switch on “Keep each run’s parameter values” above'
                        }
                      >
                        —
                      </span>
                    )}
                  </td>
                  <td className="mono num">
                    {x.rows === undefined || x.rows === null ? '—' : String(x.rows)}
                  </td>
                  <td className="mono num">
                    {x.duration_ms === undefined || x.duration_ms === null ? '' : `${x.duration_ms} ms`}
                  </td>
                  <td
                    className="mono dim"
                    title={String(x.request_id ?? '')}
                    style={{
                      maxWidth: 200,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {x.request_id ?? ''}
                  </td>
                  <td
                    style={{
                      color: 'var(--danger)',
                      whiteSpace: 'normal',
                      wordBreak: 'break-word',
                      maxWidth: 320,
                    }}
                  >
                    {x.error ? String(x.error) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

// ---- Curl and CLI ----

function paramValue(v: QueryVersion, p: string) {
  const rule = v.parameters[p];
  return rule && 'default' in rule && rule.default !== undefined ? String(rule.default) : `<${p}>`;
}

export function CurlTab({ query, v }: { query: Query; v: QueryVersion }) {
  const { toast } = useFeedback();
  const params = callerParams(v);
  const version = versionSuffix(query, v);
  const qs = params.map((p) => {
    const value = paramValue(v, p);
    return value.startsWith('<')
      ? `${encodeURIComponent(p)}=${value}`
      : `${encodeURIComponent(p)}=${encodeURIComponent(value)}`;
  });
  qs.push('format=json');
  if (version) qs.push(`version=${version}`);
  const base = new URL(
    `/q/${encodeURIComponent(query.name)}`,
    globalThis.location?.href ?? 'http://localhost',
  ).href;
  const lines = [
    `curl ${shQuote(`${base}?${qs.join('&')}`)}`,
    "  -H 'X-API-Key: YOUR_KEY_HERE'  # replace with your own key",
  ];
  const cmd = lines.join(' \\\n');
  return (
    <>
      <pre className="curlbox">{cmd}</pre>
      <div className="connect-actions">
        <button type="button" className="btn md" onClick={() => copyText(cmd, toast)}>
          Copy command
        </button>
        {!version && (
          <Link className="btn md ghost" to={`/integrations/app?query=${encodeURIComponent(query.name)}`}>
            In Python, JavaScript or Java
          </Link>
        )}
      </div>
      {params.length > 0 && (
        <div className="hint">
          Replace the &lt;placeholder&gt; value(s) with real parameters before running it.
        </div>
      )}
    </>
  );
}

export function CliTab({ query, v }: { query: Query; v: QueryVersion }) {
  const { toast } = useFeedback();
  if (v.status !== 'published') {
    return (
      <div className="hint">
        `queryapigate export` always runs a saved query’s published version - switch to it to see this
        command.
      </div>
    );
  }
  const params = callerParams(v);
  const lines = [`queryapigate export ${shQuote(query.name)}`];
  params.forEach((p) => lines.push(`  --param ${shQuote(`${p}=${paramValue(v, p)}`)}`));
  lines.push('  --format csv', `  --out ${shQuote(`/exports/${query.name}_{date}.csv`)}`);
  const cmd = lines.join(' \\\n');
  return (
    <>
      <pre className="curlbox">{cmd}</pre>
      <div>
        <button type="button" className="btn md" onClick={() => copyText(cmd, toast)}>
          Copy command
        </button>
      </div>
      <div className="hint">
        Runs entirely against <code>QUERYAPIGATE_HOME</code> - no server needs to be running, no API key
        needed. <code>{'{date}'}</code> and <code>{'{name}'}</code> in <code>--out</code> are filled in
        automatically.
      </div>
      {params.length > 0 && (
        <div className="hint">
          Replace the &lt;placeholder&gt; value(s) with real parameters before running it.
        </div>
      )}
      <div className="hint">
        See{' '}
        <a
          href="https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/INSTALLATION_AND_SETUP.md#scheduled-exports-to-a-file"
          target="_blank"
          rel="noopener"
        >
          Scheduled exports to a file
        </a>{' '}
        for scheduling it with cron, systemd or a Kubernetes CronJob.
      </div>
    </>
  );
}

// ---- API Keys and Roles ----

export function KeysTab({ reach, keys }: { reach: Reach; keys: Record<string, ApiKeyEntry> }) {
  const drawers = useAccessDrawers();
  if (!reach.keys.length)
    return <Empty>No API key reaches this query yet - only the admin key can run it.</Empty>;
  const today = new Date().toISOString().slice(0, 10);
  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="grid">
        <thead>
          <tr>
            {['Key', 'Reach', 'Access', 'Rate limit', 'Expires', 'Last used', ''].map((t, i) => (
              <th key={i}>{t}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {reach.keys.map((k) => {
            const full: Partial<ApiKeyEntry> = keys[k.name] ?? {};
            const expires = full.expires_at ?? undefined;
            const expired = Boolean(expires && expires < today);
            return (
              <tr key={k.name} data-name={k.name}>
                <td>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span
                      className={`dot ${k.active && !expired ? 'ok' : 'off'}`}
                      title={!k.active ? 'Revoked' : expired ? 'Expired' : 'Active'}
                    />
                    <span className="name">{k.name}</span>
                  </div>
                </td>
                <td>
                  <ReachDot via={k.via} />
                </td>
                <AccessCell entry={full} />
                <td className={full.rate_limit ? 'mono' : 'mono dim'} style={{ whiteSpace: 'nowrap' }}>
                  {full.rate_limit || 'server default'}
                </td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  {expires ? (
                    <span style={expired ? { color: 'var(--danger)' } : undefined}>
                      {expires + (expired ? ' (expired)' : '')}
                    </span>
                  ) : (
                    <span className="dim">never</span>
                  )}
                </td>
                <td className="mono dim" style={{ whiteSpace: 'nowrap' }}>
                  <Time value={full.last_used_at} fallback="never" />
                </td>
                <td>
                  <button type="button" className="btn ghost sm" onClick={() => drawers.editKey(k.name)}>
                    Edit
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function RolesTab({
  reach,
  keys,
  roles,
}: {
  reach: Reach;
  keys: Record<string, ApiKeyEntry>;
  roles: Record<string, RoleEntry>;
}) {
  const drawers = useAccessDrawers();
  if (!reach.roles.length) return <Empty>No role grants reach to this query.</Empty>;
  const keysFrom: Record<string, number> = {};
  Object.values(keys).forEach((k) => {
    const from = k.created_from_role;
    if (from) keysFrom[from] = (keysFrom[from] ?? 0) + 1;
  });
  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="grid">
        <thead>
          <tr>
            {['Role', 'Reach', 'Access', 'Rate limit', 'Keys', ''].map((t, i) => (
              <th key={i}>{t}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {reach.roles.map((r) => {
            const full: Partial<RoleEntry> = roles[r.name] ?? {};
            return (
              <tr key={r.name} data-name={r.name}>
                <td>
                  <span className="name">{r.name}</span>
                </td>
                <td>
                  <ReachDot via={r.via} role />
                </td>
                <AccessCell entry={full} />
                <td className={full.rate_limit ? 'mono' : 'mono dim'} style={{ whiteSpace: 'nowrap' }}>
                  {full.rate_limit || 'server default'}
                </td>
                <td className={keysFrom[r.name] ? 'mono' : 'mono dim'} title="Keys created from this role">
                  {keysFrom[r.name] ?? 0}
                </td>
                <td>
                  <button type="button" className="btn ghost sm" onClick={() => drawers.editRole(r.name)}>
                    Edit
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ---- Access: the keys and roles that reach the query, and who can call it ----

export type AccessPart = 'keys' | 'roles' | 'who' | 'flow';

/** The Access tab: API keys, Roles, then who can call it and the query's flow - each a section with its own heading
 * (and count). `focus` scrolls to a section when the tab is opened for it (a link to the old API Keys tab). */
const ACCESS_PARTS: { id: AccessPart; label: string }[] = [
  { id: 'keys', label: 'API keys' },
  { id: 'roles', label: 'Roles' },
  { id: 'who', label: 'Who can call it' },
  { id: 'flow', label: 'Query flow' },
];

/** The icons of Access's tabs: plain geometry, stroked by .vtab-icon. */
function AccessIcon({ id }: { id: AccessPart }) {
  if (id === 'keys') return <KeyIcon />;
  if (id === 'roles') return <ShieldIcon />;
  const d =
    id === 'who'
      ? 'M16 21v-2a4 4 0 0 0 -4 -4H6a4 4 0 0 0 -4 4v2M9 11a4 4 0 1 0 0 -8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0 -3 -3.9M16 3.1a4 4 0 0 1 0 7.8'
      : 'M3 5h6v4H3zM15 15h6v4h-6zM9 7h3a2 2 0 0 1 2 2v6a2 2 0 0 0 2 2';
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

/** Who can reach the query, in tabs down the left (SideTabs): the API keys that reach it, the roles granted it, a
 * summary of who can call it, and its query flow - the tables it reads out to the keys and roles. `focus` opens one
 * (a link from before, to `keys` or `roles`). */
export function AccessTab({
  query,
  v,
  reach,
  keys,
  roles,
  focus,
}: {
  query: Query;
  v: QueryVersion;
  reach: Reach;
  keys: Record<string, ApiKeyEntry>;
  roles: Record<string, RoleEntry>;
  focus?: AccessPart;
}) {
  const [shown, setShown] = useState<AccessPart>(focus ?? 'keys');
  const counts: Partial<Record<AccessPart, number>> = { keys: reach.keys.length, roles: reach.roles.length };
  return (
    <>
      <WorkspaceScope />
      <div className="vtabbed access-tabbed">
        <SideTabs
          label="Access sections"
          prefix="access"
          tabs={ACCESS_PARTS.map((x) => ({ ...x, icon: <AccessIcon id={x.id} />, count: counts[x.id] }))}
          active={shown}
          onSelect={setShown}
        />
        <section
          className="access-panel"
          id={`access-${shown}`}
          role="tabpanel"
          aria-labelledby={`access-tab-${shown}`}
        >
          {shown === 'keys' && (
            <>
              <h4 className="access-h">
                API keys <span className="count">{reach.keys.length}</span>
              </h4>
              <KeysTab reach={reach} keys={keys} />
            </>
          )}
          {shown === 'roles' && (
            <>
              <h4 className="access-h">
                Roles <span className="count">{reach.roles.length}</span>
              </h4>
              <RolesTab reach={reach} keys={keys} roles={roles} />
            </>
          )}
          {shown === 'who' && (
            <>
              <h4 className="access-h">Who can call it</h4>
              <ReachSummary query={query} reach={reach} />
            </>
          )}
          {shown === 'flow' && <FlowPanel query={query} v={v} reach={reach} />}
        </section>
      </div>
    </>
  );
}

/** Access's first line, when workspaces are in use: the workspace is the outer bound on who can call the query - the
 * keys and roles below are its own, and a key or a signed-in user from another workspace can't reach it (ADR 0023). */
function WorkspaceScope() {
  const { current, inUse } = useWorkspaceInUse();
  if (!inUse) return null;
  return (
    <p className="access-scope" id="access-scope">
      <WorkspaceIcon />
      <span>
        In the <b>{current}</b> workspace. Only its own API keys and roles can call this API; a key or a
        signed-in user from another workspace can’t reach it.
      </span>
      <Link to={`/workspaces?workspace=${encodeURIComponent(current)}`}>Workspace members</Link>
    </p>
  );
}

function ReachSummary({ query, reach }: { query: Query; reach: Reach }) {
  const navigate = useNavigate();
  return (
    <>
      <div className="access-box">
        <div className="access-summary">
          <b>{reach.keys.length}</b>
          {` ${reach.keys.length === 1 ? 'API key' : 'API keys'}${reach.keys.length ? ' reach' : ' reaches'} this query`}
          {reach.keys.length ? (
            <span className="legend">
              <span className="amap-dot">Q</span> named query <span className="amap-dot">C</span> collection{' '}
              <span className="amap-dot conn">W</span> whole connection
            </span>
          ) : null}
          {!reach.keys.length && <span className="hint">Only administrators can run it.</span>}
          <button
            type="button"
            className="btn sm ghost"
            style={{ marginLeft: 'auto' }}
            onClick={() => {
              presetQuery(query.name);
              navigate('/access-map');
            }}
          >
            View in Access map
          </button>
        </div>
        {reach.keys.length > 0 && (
          <div className="access-reach">
            {reach.keys.map((k) => (
              <AccessPill key={k.name} entry={k} />
            ))}
          </div>
        )}
        {reach.roles.length > 0 && (
          <div className="access-roles hint">
            {'Also granted to role' + (reach.roles.length > 1 ? 's' : '') + ': '}
            <div className="access-reach" style={{ display: 'inline-flex', marginLeft: 4 }}>
              {reach.roles.map((r) => (
                <AccessPill key={r.name} entry={r} role />
              ))}
            </div>
            {' - a key must be created from one of these to actually call it.'}
          </div>
        )}
      </div>
    </>
  );
}

const FLOW_MAX_PER_COL = 10;

/** "Query flow": the tables (and joins) the SQL touches, flowing into the query and - on the Access tab - out to
 * the keys and roles that can call it. Nodes are HTML; only the connecting lines are SVG, drawn from the nodes'
 * measured positions (ui.py renderFlowDiagram). */
function FlowPanel({ query, v, reach }: { query: Query; v: QueryVersion; reach: Reach | null }) {
  const flow = useQueryFlow(query.name, v.version, v.query_type === 'sql');
  const note = (
    <span className="hint" style={{ marginLeft: 8, fontWeight: 400 }}>
      best effort, detected from this query’s SQL
    </span>
  );
  return (
    <>
      <h4 className="access-h">Query flow {note}</h4>
      <div className="access-box">
        {v.query_type !== 'sql' ? (
          <div className="hint">SQL analysis isn&apos;t available for this query</div>
        ) : flow.isPending ? (
          <div className="hint">Analyzing…</div>
        ) : flow.isError ? (
          <div className="hint">{flow.error.message}</div>
        ) : flow.data.error ? (
          <div className="hint">{flow.data.error}</div>
        ) : !flow.data.tables.length ? (
          <div className="hint">No tables detected.</div>
        ) : (
          <FlowDiagram tables={flow.data.tables} joins={flow.data.joins} name={query.name} reach={reach} />
        )}
      </div>
    </>
  );
}

function FlowDiagram({
  tables: allTables,
  joins,
  name,
  reach,
}: {
  tables: string[];
  joins: { left: string; right: string; type: string }[];
  name: string;
  reach: Reach | null;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<
    { d: string; join: boolean; label?: { x: number; y: number; text: string } }[]
  >([]);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const tables = allTables.slice(0, FLOW_MAX_PER_COL);
  const keys = reach ? reach.keys.slice(0, FLOW_MAX_PER_COL) : [];
  const roles = reach ? reach.roles.slice(0, Math.max(0, FLOW_MAX_PER_COL - keys.length)) : [];
  const omitted = reach ? reach.keys.length - keys.length + (reach.roles.length - roles.length) : 0;

  useLayoutEffect(() => {
    const root = wrap.current;
    if (!root) return;
    const b = root.getBoundingClientRect();
    const node = (sel: string) => root.querySelector<HTMLElement>(sel);
    const anchor = (el: HTMLElement, side: 'left' | 'right') => {
      const a = el.getBoundingClientRect();
      return { x: (side === 'right' ? a.left + a.width : a.left) - b.left, y: a.top - b.top + a.height / 2 };
    };
    const curve = (p1: { x: number; y: number }, p2: { x: number; y: number }) => {
      const mx = (p1.x + p2.x) / 2;
      return `M ${p1.x} ${p1.y} C ${mx} ${p1.y}, ${mx} ${p2.y}, ${p2.x} ${p2.y}`;
    };
    const queryNode = node('.flow-query');
    if (!queryNode) return;
    const out: typeof edges = [];
    joins.forEach((j) => {
      const l = node(`[data-table="${CSS.escape(j.left)}"]`);
      const r = node(`[data-table="${CSS.escape(j.right)}"]`);
      if (!l || !r) return;
      const p1 = anchor(l, 'left');
      const p2 = anchor(r, 'left');
      p1.x -= 32;
      p2.x -= 32;
      out.push({
        d: curve(p1, p2),
        join: true,
        label: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 - 4, text: j.type },
      });
    });
    root
      .querySelectorAll<HTMLElement>('[data-table]')
      .forEach((t) => out.push({ d: curve(anchor(t, 'right'), anchor(queryNode, 'left')), join: false }));
    root
      .querySelectorAll<HTMLElement>('.flow-col-reach .access-pill')
      .forEach((p) => out.push({ d: curve(anchor(queryNode, 'right'), anchor(p, 'left')), join: false }));
    setEdges(out);
    setBox({ w: b.width, h: b.height });
  }, [tables.join(','), joins, keys.length, roles.length]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="flow-diagram" ref={wrap}>
      <div className="flow-cols">
        <div className="flow-col">
          {tables.map((t) => (
            <span key={t} className="tag flow-node" data-table={t}>
              {t}
            </span>
          ))}
          {allTables.length > tables.length && (
            <div className="hint">{`+${allTables.length - tables.length} more`}</div>
          )}
        </div>
        <div className="flow-col flow-col-mid">
          <span className="flow-node flow-query">{name}</span>
        </div>
        {reach && (
          <div className="flow-col flow-col-reach">
            {keys.map((k) => (
              <AccessPill key={k.name} entry={k} />
            ))}
            {roles.map((r) => (
              <AccessPill key={r.name} entry={r} role />
            ))}
            {!keys.length && !roles.length ? (
              <div className="hint">Only administrators can run it.</div>
            ) : omitted > 0 ? (
              <div className="hint">{`+${omitted} more — see above`}</div>
            ) : null}
          </div>
        )}
      </div>
      <svg className="flow-edges" width={box.w} height={box.h} viewBox={`0 0 ${box.w} ${box.h}`}>
        {edges.map((e, i) => (
          <g key={i}>
            <path d={e.d} className={e.join ? 'flow-edge join' : 'flow-edge'} />
            {e.label && (
              <text x={e.label.x} y={e.label.y} className="flow-edge-label">
                {e.label.text}
              </text>
            )}
          </g>
        ))}
      </svg>
    </div>
  );
}

// ---- Cache ----

export function CacheTab({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  const { showError, toast } = useFeedback();
  const actions = useQueryActions(query.name);
  const [enabled, setEnabled] = useState(Boolean(v.cache_ttl));
  const [ttl, setTtl] = useState(String(v.cache_ttl || 60));
  const save = () => {
    const seconds = enabled ? Number(ttl) : 0;
    if (enabled && (!Number.isInteger(seconds) || seconds < 1)) {
      showError('TTL must be a whole number of seconds, at least 1.');
      return;
    }
    actions.setCacheTtl.mutate(
      { version: v.version, ttl: seconds || null, etag },
      {
        onSuccess: () => {
          showError('');
          toast(
            seconds
              ? `Caching enabled for v${v.version} (${seconds}s)`
              : `Caching disabled for v${v.version}`,
          );
        },
        onError: (e) => showError((e as Error).message),
      },
    );
  };
  return (
    <div className="form" style={{ maxWidth: 560 }}>
      <label className="switch">
        <input
          id="cache-on"
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        Cache this version’s responses
        <span className="hint">
          — only takes effect for read-only SQL; a query that writes is never cached, regardless of this
          setting.
        </span>
      </label>
      {enabled && (
        <Field
          id="cache-ttl"
          label="TTL (seconds)"
          hint="How long a response is served from cache before the query runs again for real."
        >
          <input
            id="cache-ttl"
            type="number"
            min="1"
            step="1"
            value={ttl}
            onChange={(e) => setTtl(e.target.value)}
          />
        </Field>
      )}
      <CacheStore />
      <button
        type="button"
        id="cache-save"
        className="btn primary"
        disabled={actions.setCacheTtl.isPending}
        onClick={save}
      >
        Save
      </button>
    </div>
  );
}

/** Where cached responses are kept: one place for the whole server, QUERYAPIGATE_REDIS_URL's (Settings' Cache backend
 * row: "in-process", "Valkey 8.1.12 (redis://...)" or "... - not reachable now"). Nothing for a role that can't read
 * the server's settings. */
function CacheStore() {
  const can = useCan();
  const settings = useSettings();
  const row = settings.data?.flatMap((s) => s.rows).find((r) => r.env === 'QUERYAPIGATE_REDIS_URL');
  if (!row) return null;
  const setUp = can('settings.read') && (
    <Link className="btn-text" to="/integrations/data/cache">
      {row.source === 'default' ? 'Set up a cache server' : 'Cache servers'}
    </Link>
  );
  if (row.source === 'default')
    return (
      <p className="dim" id="cache-store">
        Cached responses are kept in this process&rsquo;s memory: a restart empties it, and each instance
        keeps its own. To keep them in Redis, Valkey, Dragonfly or Garnet for every instance: {setUp}.
      </p>
    );
  const unreachable = row.value.endsWith(' - not reachable now');
  return (
    <p className="dim" id="cache-store">
      Cached responses are kept in <strong>{row.value.replace(/ - not reachable now$/, '')}</strong>, shared
      by every instance and kept through a restart.{' '}
      {unreachable && 'It isn’t reachable now: until it is, every call runs the query. '}
      {setUp}
    </p>
  );
}

/** Limits: the query's own, for every caller. */
export function LimitsTab({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  return (
    <div className="form" style={{ maxWidth: 560 }}>
      <LimitsForm query={query} v={v} etag={etag} />
    </div>
  );
}

/** Lifecycle: deprecating and retiring the query. */
export function LifecycleTab({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  return (
    <div className="form" style={{ maxWidth: 560 }}>
      <LifecycleForm query={query} v={v} etag={etag} />
    </div>
  );
}

/** Retiring the query: deprecated (every answer says so), a sunset (from then, 410) and its successor - changed in
 * place, kept by a new version. Who called it in the last 7 days is who to tell. */
function LifecycleForm({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  const { showError, toast } = useFeedback();
  const actions = useQueryActions(query.name);
  const today = new Date().toISOString().slice(0, 10);
  const [deprecated, setDeprecated] = useState(Boolean(v.deprecated));
  const [since, setSince] = useState(v.deprecated ?? today);
  const [sunset, setSunset] = useState(v.sunset ?? '');
  const [successor, setSuccessor] = useState(v.successor ?? '');
  const callers = v.status === 'published' ? (query.lifecycle?.callers ?? []) : [];
  const save = () =>
    actions.setLifecycle.mutate(
      {
        version: v.version,
        lifecycle: deprecated
          ? { deprecated: since || today, sunset: sunset || null, successor: successor.trim() || null }
          : { deprecated: null, sunset: null, successor: null },
        etag,
      },
      {
        onSuccess: () => {
          showError('');
          toast(deprecated ? `v${v.version} is deprecated` : `v${v.version} is no longer deprecated`);
        },
        onError: (e) => showError((e as Error).message),
      },
    );
  return (
    <section className="limits-form" aria-labelledby="lifecycle-title">
      <h3 id="lifecycle-title">Retire this query</h3>
      <p className="hint">
        Deprecated, every answer says so (a Deprecation header), generated clients warn where it’s called and
        its MCP tool says so first. From its sunset it answers 410 Gone, naming its successor.
      </p>
      <label className="switch">
        <input
          id="lifecycle-deprecated"
          type="checkbox"
          checked={deprecated}
          onChange={(e) => setDeprecated(e.target.checked)}
        />
        Deprecated
      </label>
      {deprecated && (
        <div className="grant-limits">
          <Field id="lifecycle-since" label="Since">
            <input
              id="lifecycle-since"
              type="date"
              value={since}
              onChange={(e) => setSince(e.target.value)}
            />
          </Field>
          <Field
            id="lifecycle-sunset"
            label="Sunset"
            hint="Stops answering from this day. Blank: no date yet."
          >
            <input
              id="lifecycle-sunset"
              type="date"
              min={since}
              value={sunset}
              onChange={(e) => setSunset(e.target.value)}
            />
          </Field>
          <Field id="lifecycle-successor" label="Use instead" hint="A saved query’s name, a path or a URL.">
            <input
              id="lifecycle-successor"
              value={successor}
              placeholder="e.g. films_v2"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setSuccessor(e.target.value)}
            />
          </Field>
        </div>
      )}
      {v.deprecated && v.status === 'published' && (
        <p className="hint" id="lifecycle-callers">
          {callers.length
            ? `Called in the last 7 days by: ${callers.join(', ')} — tell them before the sunset.`
            : 'Nobody called it in the last 7 days.'}
        </p>
      )}
      <button
        type="button"
        id="lifecycle-save"
        className="btn primary"
        disabled={actions.setLifecycle.isPending}
        onClick={save}
      >
        Save
      </button>
    </section>
  );
}

/** The query's own limits, for every caller - administrators too: runs at once, and a rate limit with its burst.
 * They protect the database behind the query whoever calls; a cached answer never counts. Changed in place. */
function LimitsForm({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  const { showError, toast } = useFeedback();
  const actions = useQueryActions(query.name);
  const [maxConcurrent, setMaxConcurrent] = useState(v.max_concurrent?.toString() ?? '');
  const [rateLimit, setRateLimit] = useState(v.rate_limit ?? '');
  const [burst, setBurst] = useState(v.rate_limit_burst?.toString() ?? '');
  const num = (text: string) => (text.trim() ? Number(text) : null);
  const save = () =>
    actions.setLimits.mutate(
      {
        version: v.version,
        limits: {
          max_concurrent: num(maxConcurrent),
          rate_limit: rateLimit.trim() || null,
          rate_limit_burst: rateLimit.trim() ? num(burst) : null,
        },
        etag,
      },
      {
        onSuccess: () => {
          showError('');
          toast(`Limits saved for v${v.version}`);
        },
        onError: (e) => showError((e as Error).message),
      },
    );
  return (
    <section className="limits-form" aria-labelledby="limits-title">
      <h3 id="limits-title">Limits, for every caller</h3>
      <p className="hint">
        Protect the database behind this query, whoever calls it — administrators too. A cached answer never
        counts. Over a limit, a call gets 429. Blank: no limit of its own.
      </p>
      <div className="grant-limits">
        <Field id="limit-concurrent" label="Runs at once" hint="Across every caller and instance.">
          <input
            id="limit-concurrent"
            type="number"
            min={1}
            max={1000}
            step={1}
            value={maxConcurrent}
            onChange={(e) => setMaxConcurrent(e.target.value)}
          />
        </Field>
        <Field id="limit-rate" label="Rate limit" hint='Runs across every caller, e.g. "100/minute".'>
          <input
            id="limit-rate"
            value={rateLimit}
            placeholder="e.g. 100/minute"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setRateLimit(e.target.value)}
          />
        </Field>
        <Field
          id="limit-burst"
          label="Burst"
          hint="Runs at once within the rate limit. Blank: the whole limit."
        >
          <input
            id="limit-burst"
            type="number"
            min={1}
            step={1}
            value={burst}
            disabled={!rateLimit.trim()}
            placeholder={rateLimit.trim() ? 'whole limit' : 'needs a rate limit'}
            onChange={(e) => setBurst(e.target.value)}
          />
        </Field>
      </div>
      <button
        type="button"
        id="limits-save"
        className="btn primary"
        disabled={actions.setLimits.isPending}
        onClick={save}
      >
        Save limits
      </button>
    </section>
  );
}

/** Connect's MCP view: whether this query is exposed as a tool (toggled in place, like cache_ttl), and a read-only
 * summary of the tool it becomes - its name, kind (read-only / write with approval / insert) and any agent-write row
 * ceiling.
 * Agent-write settings themselves are part of the version definition, so they change by adding a version. */
export function McpTab({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  const { showError, toast } = useFeedback();
  const actions = useQueryActions(query.name);
  const toggle = (next: boolean) =>
    actions.setMcp.mutate(
      { version: v.version, mcp: next, etag },
      {
        onSuccess: () => {
          showError('');
          toast(next ? `'${query.name}' is now an MCP tool` : `'${query.name}' is no longer an MCP tool`);
        },
        onError: (e) => showError((e as Error).message),
      },
    );
  const ceiling = v.max_affected_rows ?? 1;
  const kind =
    v.agent_writes === 'approval'
      ? 'a write tool — each call approved by a person'
      : v.agent_writes === 'insert'
        ? 'an insert tool — a single INSERT, no approval'
        : 'a read-only tool';
  return (
    <div className="form" style={{ maxWidth: 560 }}>
      <label className="switch">
        <input
          id="mcp-on"
          type="checkbox"
          checked={v.mcp}
          disabled={actions.setMcp.isPending}
          onChange={(e) => toggle(e.target.checked)}
        />
        Expose this query as an MCP tool
        <span className="hint">
          {' '}
          — when off, the query still serves over REST, but AI agents can’t see or call it over MCP.
        </span>
      </label>
      {v.mcp && (
        <div className="panel" style={{ marginTop: 12, padding: '12px 14px' }}>
          <div>
            <strong>As a tool:</strong> <span className="mono">{query.name}</span> — {kind}
            {v.agent_writes ? `, at most ${ceiling} row${ceiling === 1 ? '' : 's'} per write` : ''}.
          </div>
          <p className="hint" style={{ margin: '8px 0 0' }}>
            Agent-write settings are part of the query definition — change them by adding a version.
          </p>
          {v.mask.length > 0 && (
            <p className="hint" style={{ margin: '6px 0 0' }}>
              {`Masks ${v.mask.length} column${v.mask.length === 1 ? '' : 's'} in its result — the same for an agent.`}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// ---- Connect: calling the query from outside the Console ----

export type ConnectView = 'curl' | 'cli' | 'mcp';

const CONNECT_VIEWS: { id: ConnectView; label: string }[] = [
  { id: 'curl', label: 'curl' },
  { id: 'cli', label: 'CLI' },
  { id: 'mcp', label: 'MCP' },
];

/** The Connect tab: a curl command, the CLI export command, and the query as an MCP tool - one at a time, by a small
 * switcher. `view` is the one to open with (a link to the old Curl, CLI or MCP tab). */
export function ConnectTab({
  query,
  v,
  etag,
  view,
}: {
  query: Query;
  v: QueryVersion;
  etag: string | null;
  view?: ConnectView;
}) {
  const [shown, setShown] = useState<ConnectView>(view ?? 'curl');
  return (
    <div className="connect-tab">
      <div className="seg" role="tablist" aria-label="Connect with">
        {CONNECT_VIEWS.map((x) => (
          <button
            key={x.id}
            type="button"
            role="tab"
            id={`connect-${x.id}`}
            aria-selected={shown === x.id}
            aria-controls="connect-panel"
            className={shown === x.id ? 'on' : undefined}
            onClick={() => setShown(x.id)}
          >
            {x.label}
          </button>
        ))}
      </div>
      <div id="connect-panel" role="tabpanel" aria-labelledby={`connect-${shown}`} className="connect-panel">
        {shown === 'curl' && <CurlTab query={query} v={v} />}
        {shown === 'cli' && <CliTab query={query} v={v} />}
        {shown === 'mcp' && <McpTab query={query} v={v} etag={etag} />}
      </div>
    </div>
  );
}
