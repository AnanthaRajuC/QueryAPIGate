import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router';

import { api, timedFetch, unwrap } from '@/api/client';
import { getApiKey } from '@/auth/apiKey';
import { useConnections, type Connection } from '@/app/data';
import { Loading, useFeedback } from '@/app/feedback';
import { pageZoom } from '@/app/prefs';
import { readResult, Results, type ResultData } from '@/components/Results';
import { SchemaField, useSchema } from '@/components/SchemaBrowser';
import { SqlEditor, type SqlEditorHandle } from '@/components/SqlEditor';
import { MaskRulesField } from '@/features/access/MaskRules';
import { maskPayload } from '@/features/access/maskRules';
import type { QueryStarter } from '@/features/repository/forms';
import { tableLabel, type ParamRule, type Table } from '@/features/templates/templates';
import { shQuote, sqlParams } from '@/lib/sql';

import {
  candidateAt,
  literalToValue,
  loadDesignerState,
  loadRunHistory,
  mongoDocParams,
  parameterSpec,
  parseParams,
  recordResult,
  recordRun,
  saveDesignerState,
  type Candidate,
  type DesignerState,
  type HistoryEntry,
} from './state';
import { PageTitle } from '@/components/PageTitle';

import { buildQuery, newBuilder, type BuilderState } from './builder';
import { ConnectionPicker } from './ConnectionPicker';
import { ParamRow } from './ParamRow';
import { QueryBuilder } from './QueryBuilder';

// API Designer: ad-hoc SQL (or a Mongo find()) against any connection. One searchable connection picker (and the
// database, where its type can switch), the editor with a row for its :name parameters under it, the sidebar (Recent
// Queries, Settings, Schema) behind a draggable splitter, Explain, and the results - their format picked in their
// bar. Save as API opens the New API screen filled in from here: one form for a new API, wherever it starts.
// Build, beside SQL, puts a query together from choices instead (QueryBuilder): the SQL it writes is run the same.

const DB_SWITCHABLE_TYPES = ['mysql', 'postgres', 'clickhouse', 'mongo', 'trino'];
const SIDE_TAB_KEY = 'queryapigate-ui-run-side-tab';
const SIDE_W_KEY = 'queryapigate-ui-runner-side-w';
const MIN_SIDE_W = 220;
const MAX_SIDE_W = 560;
const MIN_MAIN_W = 320;

function usageText(usage: Connection['usage'] | undefined) {
  if (!usage || !usage.queries) return null;
  const parts = [usage.queries + (usage.queries === 1 ? ' query' : ' queries')];
  if (usage.errors) parts.push(usage.errors + ' failed');
  if (usage.avg_duration_ms !== undefined && usage.avg_duration_ms !== null)
    parts.push(usage.avg_duration_ms + 'ms avg');
  return parts.join(' · ');
}

function readLocal(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeLocal(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // a preference only
  }
}

const EDITOR_H_KEY = 'queryapigate-ui-designer-editor-h';
const FORMATS = ['json', 'ndjson', 'csv', 'tsv', 'xml', 'yaml', 'xlsx', 'parquet'];

/** The editor's height, as last dragged: kept per browser, as the sidebar's width is. */
function useRememberedHeight() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = ref.current?.querySelector<HTMLElement>('.editor');
    if (!box) return;
    const saved = Number(readLocal(EDITOR_H_KEY));
    if (saved >= 120) box.style.height = saved + 'px';
    if (typeof ResizeObserver === 'undefined') return;
    let first = true;
    const watch = new ResizeObserver(() => {
      if (first) {
        first = false; // its first report is the height it opened at, not a drag
        return;
      }
      writeLocal(EDITOR_H_KEY, String(Math.round(box.getBoundingClientRect().height / pageZoom())));
    });
    watch.observe(box);
    return () => watch.disconnect();
  }, []);
  return ref;
}

export function DesignerPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { showError } = useFeedback();
  const connections = useConnections();
  const conns = useMemo(() => connections.data ?? [], [connections.data]);
  const byName = useMemo(() => Object.fromEntries(conns.map((c) => [c.name, c])), [conns]);

  const [state, setState] = useState<DesignerState>(loadDesignerState);
  useEffect(() => saveDesignerState(state), [state]);
  const set = (patch: Partial<DesignerState>) => setState((s) => ({ ...s, ...patch }));
  const editor = useRef<SqlEditorHandle>(null);
  const editorBox = useRememberedHeight();

  // the one picked, or the first active one
  const connection = byName[state.connection]
    ? state.connection
    : ([...conns].sort((a, b) => a.name.localeCompare(b.name)).find((c) => c.active)?.name ?? '');
  const conn = byName[connection];
  const isMongo = conn?.db === 'mongo';

  // Database: another database on the same server, where the type supports listing them.
  const switchable = Boolean(conn && DB_SWITCHABLE_TYPES.includes(conn.db));
  const databases = useQuery({
    queryKey: ['connections', connection, 'databases'],
    queryFn: async () =>
      unwrap(await api.POST('/api/v1/connections/databases', { body: { name: connection } })),
    enabled: switchable,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const dbList = databases.data?.databases ?? [];
  const database = dbList.includes(state.database) ? state.database : (conn?.database ?? '');
  const databaseOverride = conn && database && database !== conn.database ? database : null;

  const schema = useSchema(connection || undefined, databaseOverride);
  const completion = useMemo(
    () => Object.fromEntries((schema.data?.tables ?? []).map((t) => [t.name, t.columns.map((c) => c.name)])),
    [schema.data],
  );

  // ---- Build: the query from choices ----
  const tables = (schema.data?.tables ?? []) as Table[];
  const building = state.mode === 'build' && !isMongo;
  const built = building && state.builder ? buildQuery(conn?.db, tables, state.builder) : null;
  /** The builder's choices, and the SQL and parameter types they make. */
  function applyBuilder(builder: BuilderState) {
    const next = buildQuery(conn?.db, tables, builder);
    if (next.problem) {
      set({ builder });
      return;
    }
    const types = Object.fromEntries(Object.entries(next.parameters).map(([n, rule]) => [n, rule.type]));
    set({ builder, sql: next.sql, builtSql: next.sql, paramTypes: { ...state.paramTypes, ...types } });
  }
  function toBuild() {
    const keep = state.builder && tables.some((t) => tableLabel(t) === state.builder!.table);
    const builder = keep ? state.builder : tables[0] ? newBuilder(tables[0]) : null;
    const next = builder ? buildQuery(conn?.db, tables, builder) : null;
    const edited = state.sql.trim() !== '' && state.sql !== state.builtSql && state.sql !== next?.sql;
    if (edited && !window.confirm('Build writes its own SQL in place of what is in the editor. Replace it?'))
      return;
    set({ mode: 'build' });
    if (builder) applyBuilder(builder);
  }

  // ---- running ----
  const [result, setResult] = useState<ResultData | null>(null);
  const [running, setRunning] = useState<false | 'run' | 'explain'>(false);
  const [history, setHistory] = useState<HistoryEntry[]>(loadRunHistory);
  const [curl, setCurl] = useState<string | undefined>();
  const [lastExplain, setLastExplain] = useState(false);

  async function run(
    opts: {
      explain?: boolean;
      page?: number;
      pageSize?: number;
      sql?: string;
      connection?: string;
      format?: string;
    } = {},
  ) {
    const target = opts.connection ?? connection;
    const targetConn = byName[target];
    if (!target || !targetConn) {
      showError('Pick a connection first. Add one in Data, Connections.');
      return;
    }
    const mongo = targetConn.db === 'mongo';
    if (building && !opts.sql && built?.problem) {
      showError(built.problem);
      return;
    }
    const text = opts.sql ?? state.sql;
    const format = opts.format ?? state.format;
    if (opts.explain && mongo) {
      showError('EXPLAIN is not supported for Mongo connections yet.');
      return;
    }
    if (!text.trim()) {
      showError(mongo ? 'Write a query first.' : 'Write some SQL to run.', {
        errors: { sql: 'This field is required' },
      });
      return;
    }
    const params = parseParams(state.params);
    if (params === null) {
      showError('Bound parameters must be a JSON object.', {
        errors: { params: 'Not a JSON object' },
      });
      return;
    }
    // Build's optional parameters left empty are bound as NULL - filtering nothing, as the saved API does
    if (building && !opts.sql && built)
      for (const [name, rule] of Object.entries(built.parameters))
        if (rule.required === false && (params[name] === undefined || params[name] === ''))
          params[name] = null;
    const page = opts.page ?? 1;
    const pageSize = opts.pageSize ?? (state.pageSize || 10);
    const qs = `format=${encodeURIComponent(format)}&page=${page}&page_size=${pageSize}${state.timeout ? '&timeout=' + encodeURIComponent(state.timeout) : ''}`;
    let path: string;
    let body: Record<string, unknown>;
    if (mongo) {
      let doc: { collection?: string; filter?: object; projection?: object; sort?: object };
      try {
        doc = JSON.parse(text) as typeof doc;
      } catch (e) {
        showError('The query must be valid JSON: ' + (e as Error).message, {
          errors: { sql: (e as Error).message },
        });
        return;
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !doc.collection) {
        showError(
          'The query must be a JSON object with a "collection" field, e.g. {"collection": "users", "filter": {}}.',
          {
            errors: { sql: 'collection is required' },
          },
        );
        return;
      }
      path = `/execute_mongo?${qs}`;
      body = { collection: doc.collection, filter: doc.filter ?? {}, connection_name: target, params };
      if (doc.projection) body.projection = doc.projection;
      if (doc.sort) body.sort = doc.sort;
    } else {
      path = `/execute_sql?${qs}`;
      body = { sql: opts.explain ? 'EXPLAIN ' + text : text, connection_name: target, params };
      if (target === connection && databaseOverride) body.database = databaseOverride;
      const mask = maskPayload(state.mask, undefined);
      if (mask && !opts.explain) body.mask = mask;
    }
    setLastExplain(Boolean(opts.explain));
    set({ page, format });
    showError('');
    if (!opts.explain && page === 1 && opts.page === undefined) setHistory(recordRun(text, target, format));
    setRunning(opts.explain ? 'explain' : 'run');
    setCurl(
      [
        `curl -X POST ${shQuote(new URL(path, globalThis.location?.href ?? 'http://localhost').href)}`,
        "  -H 'Content-Type: application/json'",
        ...(getApiKey() ? ["  -H 'X-API-Key: YOUR_KEY_HERE'  # replace with your own key"] : []),
        `  -d ${shQuote(JSON.stringify(body))}`,
      ].join(' \\\n'),
    );
    try {
      const { response, elapsed } = await timedFetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await readResult(response, {
        page,
        size: pageSize,
        format,
        elapsed,
        filename: opts.explain ? 'explain' : 'query',
      });
      if (data.error) showError(data.error, { status: data.status });
      setResult(data);
      const rows = data.rows ? data.rows.length : null;
      if (!opts.explain) setHistory(recordResult(data.status, rows, elapsed));
    } catch (e) {
      showError('Network error: ' + (e as Error).message);
    } finally {
      setRunning(false);
    }
  }

  // A table previewed from a schema browser elsewhere (the drawer's Preview rows) lands here and runs at once.
  const navState = location.state as {
    preview?: { connection: string; table: string };
    select?: string;
  } | null;
  const preview = navState?.preview;
  // The Connections screen's "Query" button: select that connection, ready to type.
  const select = navState?.select;
  const handledSelect = useRef<unknown>(null);
  useEffect(() => {
    if (!select || handledSelect.current === location.key || !byName[select]) return;
    handledSelect.current = location.key;
    setState((s) => ({ ...s, connection: select, database: '' }));
    navigate(location.pathname, { replace: true, state: null });
  }, [select, location.key, location.pathname, byName, navigate]);
  const handledPreview = useRef<unknown>(null);
  useEffect(() => {
    if (!preview || handledPreview.current === location.key || !byName[preview.connection]) return;
    handledPreview.current = location.key;
    const c = byName[preview.connection]!;
    const sql =
      c.db === 'mongo'
        ? JSON.stringify({ collection: preview.table, filter: {} }, null, 2)
        : 'SELECT * FROM ' + preview.table;
    setState((s) => ({ ...s, connection: c.name, database: '', sql, page: 1, mode: 'sql' }));
    void run({ sql, connection: c.name });
    navigate(location.pathname, { replace: true, state: null });
  }, [preview, location.key, location.pathname, byName, run, navigate]);

  function selectFromHistory(entry: HistoryEntry) {
    set({
      sql: entry.sql,
      mode: 'sql',
      format: entry.format || state.format,
      ...(byName[entry.connection] ? { connection: entry.connection, database: '' } : {}),
    });
  }

  // ---- "Parameterize" (double-click a column or its literal) ----
  const [paramize, setParamize] = useState<{ x: number; y: number; candidate: Candidate } | null>(null);
  function onDoubleClick(event: MouseEvent) {
    const sel = editor.current?.selection();
    if (!sel || sel.from === sel.to) return;
    const candidate = candidateAt(sel.doc, sel.from, sel.to);
    if (candidate) setParamize({ x: event.clientX / pageZoom(), y: event.clientY / pageZoom(), candidate });
  }
  function applyParamize(c: Candidate) {
    setParamize(null);
    editor.current?.replaceRange(c.absStart, c.absEnd, ':' + c.name);
    const params = parseParams(state.params) ?? {};
    params[c.name] = literalToValue(c.valueText);
    set({ params: JSON.stringify(params, null, 2) });
  }

  const refs = isMongo ? mongoDocParams(state.sql) : sqlParams(state.sql);

  // Save as API: the New API screen, filled in from here - the query, its connection, its parameters typed as they
  // were run, and the preview's masking. A run on another database than the connection's is said there.
  function saveAsApi() {
    if (!connection) {
      showError('Pick a connection first. Add one in Data, Connections.');
      return;
    }
    if (built?.problem) {
      showError(built.problem);
      return;
    }
    if (!state.sql.trim()) {
      showError('Write a query first.', { errors: { sql: 'This field is required' } });
      return;
    }
    // built: each parameter as Build made it - required or optional, described; else typed as run
    const parameters: Record<string, ParamRule | { type: string }> = built
      ? built.parameters
      : parameterSpec(refs, parseParams(state.params) ?? {}, state.paramTypes);
    const starter: QueryStarter = {
      connection,
      sql: state.sql,
      parameters,
      mask: isMongo ? [] : state.mask.filter((m) => m.column.trim()),
      back: '/designer',
      ...(databaseOverride
        ? {
            note: `Tried on database ${databaseOverride}: the API runs on ${connection}’s own, ${conn?.database || 'its default'}.`,
          }
        : {}),
    };
    navigate('/queries/new/api', { state: { starter } });
  }

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <PageTitle tab>API Designer</PageTitle>
          <span className="sub">
            Try a query against any connection, then save it as an API. Running here saves nothing.
          </span>
        </div>
      </div>
      <form
        id="run-form"
        className="panel runner"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void run();
        }}
        style={{ ['--runner-side-w' as string]: undefined }}
        ref={(el) => {
          const saved = Number(readLocal(SIDE_W_KEY));
          if (el && saved && !el.style.getPropertyValue('--runner-side-w')) {
            el.style.setProperty('--runner-side-w', Math.max(MIN_SIDE_W, Math.min(MAX_SIDE_W, saved)) + 'px');
          }
        }}
      >
        <div className="runner-main">
          <div className="runner-bar">
            <ConnectionPicker
              connections={conns}
              value={connection}
              usage={usageText(conn?.usage)}
              onChange={(name) => set({ connection: name, database: '' })}
            />
            {switchable && (
              <select
                id="run-database"
                aria-label="Database"
                title="Another database on the same server"
                disabled={!databases.isSuccess}
                value={databases.isSuccess ? database : ''}
                onChange={(e) => set({ database: e.target.value })}
              >
                {databases.isPending ? (
                  <option value="">Loading…</option>
                ) : databases.isError ? (
                  <option value="">{conn?.database || 'Unavailable'}</option>
                ) : (
                  dbList.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))
                )}
              </select>
            )}
            <div className="seg run-mode" role="radiogroup" aria-label="How to write the query">
              <button
                type="button"
                role="radio"
                aria-checked={!building}
                className={!building ? 'on' : undefined}
                onClick={() => set({ mode: 'sql' })}
              >
                SQL
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={building}
                className={building ? 'on' : undefined}
                disabled={isMongo}
                title={
                  isMongo
                    ? 'Build writes SQL: a MongoDB query is written by hand'
                    : 'Put the query together from choices'
                }
                onClick={toBuild}
              >
                Build
              </button>
            </div>
            <span className="spacer" />
            <span className="hint hide-sm">
              <kbd>Ctrl</kbd> <kbd>Enter</kbd>
            </span>
            {!isMongo && (
              <button
                type="button"
                className="btn ghost md"
                id="run-explain-button"
                title="Run EXPLAIN on this query"
                disabled={Boolean(running)}
                onClick={() => void run({ explain: true })}
              >
                Explain
              </button>
            )}
            <button
              type="button"
              className="btn md"
              id="run-save-as-api-button"
              title="Open New API with this query, its connection and its parameters"
              onClick={saveAsApi}
            >
              Save as API
            </button>
            <button
              type="submit"
              className="btn primary md"
              id="run-button"
              style={{ padding: '0 16px' }}
              disabled={Boolean(running)}
            >
              Run
            </button>
          </div>
          {building ? (
            <div className="run-build">
              {schema.isPending ? (
                <Loading text="Reading its tables…" />
              ) : !tables.length ? (
                <p className="hint">This connection has no tables to build on.</p>
              ) : (
                <QueryBuilder
                  tables={tables}
                  dialect={conn?.db}
                  value={state.builder ?? newBuilder(tables[0]!)}
                  onChange={applyBuilder}
                />
              )}
              <div className="qb-sql">
                <div className="qb-sql-bar">
                  <span className="lbl">SQL</span>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="btn sm ghost"
                    title="Go on in the editor, with this SQL"
                    onClick={() => set({ mode: 'sql' })}
                  >
                    Edit as SQL
                  </button>
                </div>
                {built?.problem ? (
                  <p className="tp-problem" role="status">
                    {built.problem}
                  </p>
                ) : (
                  <pre className="tp-sql" aria-label="SQL">
                    {state.sql}
                  </pre>
                )}
              </div>
            </div>
          ) : (
            <div className="run-editor" ref={editorBox}>
              <SqlEditor
                handle={editor}
                id="run-sql"
                boxed={false}
                value={state.sql}
                onChange={(sql) => set({ sql })}
                dialect={conn?.db}
                schema={completion}
                label={isMongo ? 'Mongo find query (JSON)' : 'SQL'}
                placeholder={
                  isMongo
                    ? '{"collection": "orders", "filter": {"status": ":status"}}'
                    : 'SELECT * FROM t WHERE id = :id'
                }
                onRun={() => void run()}
                onDoubleClick={onDoubleClick}
              />
            </div>
          )}
          <ParamRow
            names={refs}
            json={state.params}
            picked={state.paramTypes}
            asJson={state.paramsAsJson}
            onRun={() => void run()}
            onChange={set}
          />
        </div>
        <Splitter />
        <div className="runner-side">
          <SideTabs
            recent={<RunHistory entries={history} onPick={selectFromHistory} />}
            settings={
              <>
                <div className="grid2">
                  <div className="field">
                    <label htmlFor="run-page">Page</label>
                    <input
                      id="run-page"
                      type="number"
                      min="1"
                      value={state.page}
                      onChange={(e) => set({ page: Number(e.target.value) || 1 })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="run-page-size">Page size</label>
                    <input
                      id="run-page-size"
                      type="number"
                      min="1"
                      value={state.pageSize}
                      onChange={(e) => set({ pageSize: Number(e.target.value) || 10 })}
                    />
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="run-timeout">
                    Timeout <span className="type">seconds, optional</span>
                  </label>
                  <input
                    id="run-timeout"
                    type="number"
                    min="0"
                    step="any"
                    placeholder="server default"
                    value={state.timeout}
                    onChange={(e) => set({ timeout: e.target.value })}
                  />
                </div>
                {!isMongo && (
                  <MaskRulesField
                    id="run-mask"
                    rules={state.mask}
                    onChange={(mask) => set({ mask })}
                    who="this preview"
                  />
                )}
              </>
            }
            schema={
              <div id="run-schema-slot">
                <SchemaField
                  connection={connection}
                  dialect={conn?.db}
                  database={databaseOverride}
                  editor={editor}
                  isMongo={isMongo}
                  onPreview={(table) => {
                    const sql = isMongo
                      ? JSON.stringify({ collection: table, filter: {} }, null, 2)
                      : 'SELECT * FROM ' + table;
                    set({ sql, page: 1 });
                    void run({ sql });
                  }}
                  showDdl
                  showUsage
                />
              </div>
            }
          />
        </div>
      </form>
      <Results
        result={result}
        running={Boolean(running)}
        filename={lastExplain ? 'explain' : 'query'}
        curl={curl}
        panelProps={{ id: 'run-results-panel', className: 'panel results' }}
        formats={{
          options: FORMATS,
          onChange: (format) => void run({ explain: lastExplain, page: 1, format }),
        }}
        onPage={(n) => void run({ explain: lastExplain, page: n })}
        onPageSize={(n) => {
          set({ pageSize: n });
          void run({ explain: lastExplain, page: 1, pageSize: n });
        }}
      />
      {paramize && (
        <ParamizePopover {...paramize} onApply={applyParamize} onClose={() => setParamize(null)} />
      )}
    </>
  );
}

/** Recent Queries / Settings / Schema, remembered per browser (ui.py side-tabs). */
function SideTabs({
  recent,
  settings,
  schema,
}: {
  recent: React.ReactNode;
  settings: React.ReactNode;
  schema: React.ReactNode;
}) {
  const [tab, setTab] = useState(() => {
    const saved = readLocal(SIDE_TAB_KEY);
    return saved === 'recent' || saved === 'settings' ? saved : 'schema';
  });
  const pick = (name: string) => {
    setTab(name);
    writeLocal(SIDE_TAB_KEY, name);
  };
  const tabButton = (name: string, label: string) => (
    <button
      type="button"
      className={tab === name ? 'side-tab active' : 'side-tab'}
      data-side-tab={name}
      role="tab"
      aria-selected={tab === name}
      onClick={() => pick(name)}
    >
      {label}
    </button>
  );
  return (
    <>
      <div className="side-tabs" role="tablist">
        {tabButton('recent', 'Recent Queries')}
        {tabButton('settings', 'Settings')}
        {tabButton('schema', 'Schema')}
      </div>
      <div className="side-panels">
        <div className="side-tab-panel" data-side-panel="recent" hidden={tab !== 'recent'}>
          <div id="run-history-slot">{recent}</div>
        </div>
        <div className="side-tab-panel" data-side-panel="settings" hidden={tab !== 'settings'}>
          {settings}
        </div>
        <div className="side-tab-panel" data-side-panel="schema" hidden={tab !== 'schema'}>
          {schema}
        </div>
      </div>
    </>
  );
}

/** The draggable divider between the editor and the sidebar, width remembered per browser (ui.py runner splitter). */
function Splitter() {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ startX: number; startW: number } | null>(null);
  const runner = () => ref.current?.closest<HTMLElement>('.runner') ?? null;
  const sideWidth = () =>
    (runner()?.querySelector('.runner-side')?.getBoundingClientRect().width ?? 280 * pageZoom()) / pageZoom();
  const setWidth = (px: number) => runner()?.style.setProperty('--runner-side-w', px + 'px');
  const persist = () => {
    const value = parseFloat(getComputedStyle(runner()!).getPropertyValue('--runner-side-w'));
    if (value) writeLocal(SIDE_W_KEY, String(value));
  };
  return (
    <div
      ref={ref}
      className="runner-splitter"
      id="run-splitter"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      tabIndex={0}
      onPointerDown={(e) => {
        drag.current = { startX: e.clientX, startW: sideWidth() };
        ref.current?.classList.add('dragging');
        ref.current?.setPointerCapture(e.pointerId);
        document.body.style.userSelect = 'none';
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        const proposed = drag.current.startW - (e.clientX - drag.current.startX) / pageZoom();
        const maxAllowed = Math.min(
          MAX_SIDE_W,
          (runner()?.getBoundingClientRect().width ?? 0) / pageZoom() - MIN_MAIN_W - 7,
        );
        setWidth(Math.max(MIN_SIDE_W, Math.min(maxAllowed, proposed)));
      }}
      onPointerUp={() => {
        if (!drag.current) return;
        drag.current = null;
        ref.current?.classList.remove('dragging');
        document.body.style.userSelect = '';
        persist();
      }}
      onPointerCancel={() => {
        drag.current = null;
        ref.current?.classList.remove('dragging');
        document.body.style.userSelect = '';
      }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 12;
        if (e.key === 'ArrowLeft') setWidth(Math.min(MAX_SIDE_W, sideWidth() + step));
        else if (e.key === 'ArrowRight') setWidth(Math.max(MIN_SIDE_W, sideWidth() - step));
        else return;
        e.preventDefault();
        persist();
      }}
    />
  );
}

function RunHistory({ entries, onPick }: { entries: HistoryEntry[]; onPick: (e: HistoryEntry) => void }) {
  if (!entries.length) return <div className="hint">Queries you run will show up here.</div>;
  return (
    <div className="history-list">
      {entries.map((entry) => {
        const meta: string[] = [];
        if (entry.status !== null && entry.status >= 400) meta.push(`failed (${entry.status})`);
        if (entry.rows !== null) meta.push(entry.rows + (entry.rows === 1 ? ' row' : ' rows'));
        if (entry.duration_ms !== null) meta.push(entry.duration_ms + ' ms');
        return (
          <button
            key={`${entry.connection}:${entry.sql}`}
            type="button"
            className="history-item"
            title={entry.sql}
            onClick={() => onPick(entry)}
          >
            <span className="history-sql">
              {entry.sql.length > 64 ? entry.sql.slice(0, 64) + '…' : entry.sql}
            </span>
            {meta.length > 0 && <span className="history-meta">{meta.join(' · ')}</span>}
          </button>
        );
      })}
    </div>
  );
}

function ParamizePopover({
  x,
  y,
  candidate,
  onApply,
  onClose,
}: {
  x: number;
  y: number;
  candidate: Candidate;
  onApply: (c: Candidate) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [left, setLeft] = useState(x);
  useEffect(() => {
    const width = ref.current?.offsetWidth ?? 260;
    setLeft(Math.max(8, Math.min(x, window.innerWidth / pageZoom() - width - 12)));
    const outside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const t = setTimeout(() => {
      document.addEventListener('mousedown', outside, true);
      document.addEventListener('keydown', esc, true);
    }, 0);
    return () => {
      clearTimeout(t);
      document.removeEventListener('mousedown', outside, true);
      document.removeEventListener('keydown', esc, true);
    };
  }, [x, onClose]);
  return (
    <div ref={ref} id="paramize-popover" className="paramize-popover" style={{ left, top: y + 12 }}>
      <div className="preview">
        {`${candidate.name} = ${candidate.valueText}  →  ${candidate.name} = `}
        <b>:{candidate.name}</b>
      </div>
      <button type="button" onClick={() => onApply(candidate)}>
        Parameterize
      </button>
    </div>
  );
}
