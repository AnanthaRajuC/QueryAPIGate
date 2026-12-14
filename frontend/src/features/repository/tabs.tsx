import { useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';

import { timedFetch } from '@/api/client';
import type { ApiKeyEntry, RoleEntry } from '@/app/data';
import { useCan, useConnections } from '@/app/data';
import { useWorkspaceInUse } from '@/app/workspaceHooks';
import { copyText, Empty, Loading, useFeedback } from '@/app/feedback';
import { preferredPageSize, readPrefs } from '@/app/prefs';
import { CodeBox } from '@/components/CodeBox';
import { KeyIcon, ShieldIcon, WorkspaceIcon } from '@/components/icons';
import { readResult, Results, type ResultData } from '@/components/Results';
import { SideTabs } from '@/components/SideTabs';
import { formatSql, PARSEABLE_DIALECTS } from '@/lib/sql';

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

import { isObjectList, itemsLabel } from './paramItems';
import { QueryFlowPanel } from './queryFlow';
import { AccessCell, ReachDot, type Reach } from './reach';
import { UseChip } from './StepsEditor';
import { stepUses } from './stepsModel';
import { Time } from '@/components/Time';

// The saved-query detail tabs - Run, SQL, History and Access (the keys and roles that reach the query, and who can call
// it) - each part ported from its classic renderer (ui.py renderRunTab, renderSqlTab, renderHistoryTab,
// renderQueryKeysTab, renderQueryRolesTab, the Access box + flow diagram), reading the Management API, not the legacy
// routes. Metrics, Flow, Cache, Limits, Lifecycle and Connect have files of their own.

const preferredFormat = () => readPrefs().format;

/** A parameter's declared shape as the classic tables show it: type, constraints (key=value) and description. */
function declared(rule: ParameterRule | undefined) {
  if (!rule) return { type: '', constraints: '', description: '' };
  const { type, description, required, items, ...rest } = rule;
  const parts = Object.entries(rest).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  if (required === false && !('default' in rest)) parts.unshift('required=false');
  // A list (experimental): typed in the form comma-separated, sent as the name repeated - or, a list of objects (a
  // step's for_each), a JSON array of them
  if (isObjectList(rule)) parts.unshift(`JSON array of {${Object.keys(items as object).join(', ')}}`);
  else if (type === 'array') parts.unshift('comma-separated');
  return {
    type: type === 'array' ? `list of ${itemsLabel(items)}` : (type ?? ''),
    constraints: parts.join('  '),
    description: description ?? '',
  };
}

/** A parameter's query-string pairs: a list's comma-separated items each its own, `?ids=1&ids=2`. */
function queryPairs(name: string, value: string, rule: ParameterRule | undefined) {
  const items = rule?.type === 'array' ? value.split(',').map((item) => item.trim()) : [value];
  return items.map((item) => `${encodeURIComponent(name)}=${encodeURIComponent(item)}`);
}

/** A query with steps (ADR 0040) is called with a JSON body: its values typed, a list of objects as JSON. */
function stepsBody(params: string[], values: Record<string, string>, v: QueryVersion) {
  const body: Record<string, unknown> = {};
  for (const p of params) {
    const value = values[p];
    if (!value) continue;
    const rule = v.parameters[p];
    if (isObjectList(rule)) {
      try {
        body[p] = JSON.parse(value);
      } catch {
        throw new Error(`${p}: not a JSON array - e.g. [{"kind": "phone", "value": "555"}]`);
      }
    } else if (rule?.type === 'array') body[p] = value.split(',').map((item) => item.trim());
    else body[p] = value;
  }
  return { params: body };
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
    const withSteps = Boolean(v.steps);
    let init: RequestInit | undefined;
    if (withSteps) {
      try {
        init = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(stepsBody(params, values, v)),
        };
      } catch (e) {
        showError((e as Error).message);
        return;
      }
    }
    const qs = withSteps
      ? []
      : params.filter((p) => values[p]).flatMap((p) => queryPairs(p, values[p]!, v.parameters[p]));
    qs.push(`format=${format}`, `page=${page}`, `page_size=${pageSize}`);
    if (version) qs.push(`version=${version}`);
    if (connection) qs.push(`connection_name=${encodeURIComponent(connection)}`);
    showError('');
    setRunning(true);
    try {
      const { response, elapsed } = await timedFetch(`/${url}?${qs.join('&')}`, init);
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
          <span className="method">{v.steps ? 'POST' : 'GET'}</span>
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
                        {isObjectList(rule) ? (
                          <textarea
                            id={`run-q-${p}`}
                            className="mono"
                            spellCheck={false}
                            rows={3}
                            placeholder={decl.constraints}
                            required={required}
                            value={values[p] ?? ''}
                            aria-label={p}
                            onChange={(e) => setValues((all) => ({ ...all, [p]: e.target.value }))}
                          />
                        ) : (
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
                        )}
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
 * queries only) and the tables it reads. It opens on Query flow. */
export function SqlTab({ query, v }: { query: Query; v: QueryVersion }) {
  // a query with steps (ADR 0040) has each step that reads checked
  const parts = SQL_PARTS.filter((p) => p.id !== 'plan' || v.query_type === 'sql');
  const [asked, setShown] = useState<SqlPart>('flow');
  const shown = parts.some((p) => p.id === asked) ? asked : 'flow';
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
        {shown === 'flow' && <QueryFlowPanel query={query} v={v} reach={null} />}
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

/** A query with steps (ADR 0040): each statement in order, read-only - they run in one transaction, and the call
 * answers with the result step's rows. Steps are written through the API or a configuration file for now. */
function StepsSource({ v }: { v: QueryVersion }) {
  const steps = v.steps ?? [];
  const result = v.result ?? steps[steps.length - 1]?.name;
  const uses = stepUses(steps);
  return (
    <>
      <h4 className="access-h">
        Steps <span className="count">{steps.length}</span>
      </h4>
      <p className="hint">
        Run in order in one transaction: committed only if every step succeeds. The call answers with the rows
        of <code>{result}</code>.
      </p>
      <ol className="query-steps">
        {steps.map((step, i) => (
          <li key={step.name} id={`query-step-${step.name}`}>
            <div className="query-step-head">
              <span className="name mono">{step.name}</span>
              <span className="tag">returns {step.returns ?? 'many'}</span>
              {step.for_each ? (
                <span className="tag mono">
                  for each {step.as ?? step.for_each} in {step.for_each}
                </span>
              ) : null}
              {step.max_affected_rows ? (
                <span className="tag">at most {step.max_affected_rows} rows</span>
              ) : null}
              {step.name === result ? <span className="tag ok">answers the call</span> : null}
            </div>
            <CodeBox sql={step.sql} />
            {uses[i]!.length > 0 && (
              <div className="refs step-uses" aria-label={`What ${step.name} uses`}>
                <span className="hint">Uses:</span>
                {uses[i]!.map((use) => (
                  <UseChip key={use.marker} use={use} idPrefix="query-step-" />
                ))}
              </div>
            )}
          </li>
        ))}
      </ol>
    </>
  );
}

/** The query itself - formatted when it was saved on one line - with Copy SQL and the version's raw file. */
function QuerySource({ query, v }: { query: Query; v: QueryVersion }) {
  if (v.steps) return <StepsSource v={v} />;
  return <SingleSource query={query} v={v} />;
}

function SingleSource({ query, v }: { query: Query; v: QueryVersion }) {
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
  const bySteps = check?.steps ?? null;
  const plans = bySteps
    ? bySteps.filter((st) => st.plan).map((st) => ({ step: st.name, plan: st.plan }))
    : check?.plan;
  const unchecked = bySteps?.filter((st) => !st.checked).map((st) => st.name) ?? [];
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
      {bySteps && !check?.error ? (
        <div className="hint" id="plan-steps">
          Each step that reads is explained as the call runs it, a value from an earlier step or the item as
          &apos;1&apos;
          {unchecked.length ? `; not checked, as they write: ${unchecked.join(', ')}` : ''}.
          {bySteps
            .filter((st) => st.error)
            .map((st) => ` ${st.name}: ${st.error}`)
            .join('')}
        </div>
      ) : null}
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
                {[...(bySteps ? ['Step'] : []), 'Finding', 'Table', 'Rows', 'What it means'].map((t) => (
                  <th key={t}>{t}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {check.findings.map((f, i) => (
                <tr key={i}>
                  {bySteps ? <td className="mono">{f.step}</td> : null}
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
      {plans && (!Array.isArray(plans) || plans.length) ? (
        <>
          <div className="toolbar" style={{ margin: '-6px 0 0' }}>
            <button type="button" className="btn sm ghost" onClick={() => setShowPlan((s) => !s)}>
              {showPlan ? 'Hide plan' : 'Show plan'}
            </button>
          </div>
          <pre className="code" hidden={!showPlan}>
            {JSON.stringify(plans, null, 2)}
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
                  <td
                    className="mono num"
                    title={x.steps?.map((s) => `${s.name}: ${s.rows} rows, ${s.ms} ms`).join('\n')}
                  >
                    {x.rows === undefined || x.rows === null ? '—' : String(x.rows)}
                    {x.steps?.length ? <div className="dim">{x.steps.length} steps</div> : null}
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
                    {x.error
                      ? String(x.error) +
                        (x.step ? ` (step ${x.step}${x.item != null ? `, item ${x.item}` : ''})` : '')
                      : '—'}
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

// ---- API Keys and Roles ----

export function KeysTab({
  query,
  reach,
  keys,
}: {
  query: string;
  reach: Reach;
  keys: Record<string, ApiKeyEntry>;
}) {
  const drawers = useAccessDrawers();
  if (!reach.keys.length)
    return <Empty>No API key reaches this query yet - only administrators can run it.</Empty>;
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
                <AccessCell entry={full} query={query} />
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
  query,
  reach,
  keys,
  roles,
}: {
  query: string;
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
                <AccessCell entry={full} query={query} />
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

// ---- Access: the keys and roles that reach the query, and its flow ----

export type AccessPart = 'keys' | 'roles' | 'flow';

/** The Access tab: API keys, Roles and the query's flow - each a section with its own heading (and count). `focus`
 * opens a section when the tab is opened for it (a link to the old API Keys tab). */
const ACCESS_PARTS: { id: AccessPart; label: string }[] = [
  { id: 'keys', label: 'API keys' },
  { id: 'roles', label: 'Roles' },
  { id: 'flow', label: 'Query flow' },
];

/** The icons of Access's tabs: plain geometry, stroked by .vtab-icon. */
function AccessIcon({ id }: { id: AccessPart }) {
  if (id === 'keys') return <KeyIcon />;
  if (id === 'roles') return <ShieldIcon />;
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 5h6v4H3zM15 15h6v4h-6zM9 7h3a2 2 0 0 1 2 2v6a2 2 0 0 0 2 2" />
    </svg>
  );
}

/** Who can reach the query, in tabs down the left (SideTabs): the API keys that reach it (and how, with the Access
 * map a click away), the roles granted it, and its query flow - the tables it reads out to the keys and roles.
 * `focus` opens one (a link from before, to `keys` or `roles`). */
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
              <KeysBar query={query} reach={reach} />
              <KeysTab query={query.name} reach={reach} keys={keys} />
            </>
          )}
          {shown === 'roles' && (
            <>
              <h4 className="access-h">
                Roles <span className="count">{reach.roles.length}</span>
              </h4>
              {reach.roles.length > 0 && (
                <p className="hint access-roles-note">
                  A role is a template: a key created from it copies its grants then, and stays as it is
                  after. Users who sign in with it (QUERYAPIGATE_JWT_ROLE) get its grants as they are now.
                </p>
              )}
              <RolesTab query={query.name} reach={reach} keys={keys} roles={roles} />
            </>
          )}
          {shown === 'flow' && <QueryFlowPanel query={query} v={v} reach={reach} />}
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

/** Above the keys: what their Reach letters mean, and the Access map opened on this query. */
function KeysBar({ query, reach }: { query: Query; reach: Reach }) {
  const navigate = useNavigate();
  return (
    <div className="access-keys-bar">
      {reach.keys.length ? (
        <span className="legend" aria-label="Reach">
          Reach: <span className="amap-dot">Q</span> named query <span className="amap-dot">C</span>{' '}
          collection <span className="amap-dot conn">W</span> whole connection
        </span>
      ) : null}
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
  );
}
