import { useCan } from '@/app/data';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';

import { ApiError, api, unwrap, unwrapEmpty, unwrapWithEtag, type Schemas } from '@/api/client';
import { Empty, Field, FormActions, Loading, useFeedback } from '@/app/feedback';
import { PencilIcon, TrashIcon } from '@/components/icons';
import { Time } from '@/components/Time';
import { ManagedTag } from '@/components/Managed';
import { SortHeader } from '@/components/TableControls';
import { useTableControls, type Column } from '@/components/useTableControls';
import { ActivitySpark } from '@/features/access/KeyActivity';
import { useConnectionActivity } from '@/features/access/activity';
import { Cautions, Section, SummaryFacts } from '@/features/access/newForm';
import { PageTitle } from '@/components/PageTitle';
import type { ConnectionPreset } from '@/features/integrations/catalog';

import { GenerateQueriesForm } from './GenerateQueries';
import { JDBC_VENDORS, JdbcFields, vendorOf } from './JdbcFields';

/** The connection types queries are generated from (querygen.DIALECTS). */
const GENERATES_FROM = ['postgres', 'mysql', 'sqlite'];

// The classic Connections screen (ui.py #tab-connections, renderConnections, openConnectionForm,
// openDeleteConnectionForm): All / Active / Inactive / Deleted, a filter, the table with each connection's live
// usage, and the New / Edit / Delete drawers - on /api/v1/connections.

type Connection = Schemas['Connection'];
type ConnectionInput = Schemas['ConnectionInput'];

const DB_TYPES = ['mysql', 'postgres', 'clickhouse', 'sqlite', 'h2', 'duckdb', 'mongo', 'trino', 'jdbc'];
// Outside the compatibility promise (queryapigate/experimental.py) - labelled where an admin picks one.
/** The Console's name for a DuckDB connection made only of files (database ':memory:', auto_views on). */
const FILES = 'files';
const EXPERIMENTAL_DB_TYPES = ['h2', 'jdbc', 'trino'];
const DB_SWITCHABLE_TYPES = ['mysql', 'postgres', 'clickhouse', 'mongo', 'trino'];

type Filter = 'all' | 'active' | 'inactive' | 'deleted';

function usageText(usage: Connection['usage']) {
  if (!usage || !usage.queries) return null;
  const parts = [usage.queries + (usage.queries === 1 ? ' query' : ' queries')];
  if (usage.errors) parts.push(usage.errors + ' failed');
  if (usage.avg_duration_ms !== null && usage.avg_duration_ms !== undefined)
    parts.push(usage.avg_duration_ms + 'ms avg');
  return parts.join(' · ');
}

const CONNECTION_COLUMNS: Column<Connection>[] = [
  { key: 'name', label: 'Name', sort: (c) => c.name },
  { key: 'type', label: 'Type', sort: (c) => c.db },
  { key: 'host', label: 'Host', sort: (c) => endpoint(c) || null },
  { key: 'database', label: 'Database', sort: (c) => c.database || null },
  { key: 'user', label: 'User', sort: (c) => c.user || null },
  { key: 'status', label: 'Status', sort: (c) => c.active },
  { key: 'usage', label: 'Usage', sort: (c) => c.usage.queries || null },
  { key: 'activity', label: 'Activity (30d)' },
  { key: 'created', label: 'Created', sort: (c) => c.created_at },
  { key: 'updated', label: 'Last modified', sort: (c) => c.updated_at },
  { key: 'actions', label: '' },
];

/** The connections table keeps its own filter (the segments and #conn-filter); the controls here only sort. */
const noText = () => [];

function endpoint(c: { host?: string | null; port?: number | string | null }) {
  return c.host ? c.host + (c.port ? ':' + c.port : '') : '';
}

function useConnectionList() {
  return useQuery({
    queryKey: ['connections'],
    queryFn: async () => unwrap(await api.GET('/api/v1/connections')).items,
    retry: false,
  });
}

function useDeleted(enabled: boolean) {
  return useQuery({
    queryKey: ['connections', 'deleted'],
    queryFn: async () => unwrap(await api.GET('/api/v1/connections/deleted')).items,
    enabled,
    retry: false,
  });
}

export function ConnectionsPage() {
  const can = useCan();
  const navigate = useNavigate();
  const { openDrawer } = useFeedback();
  const list = useConnectionList();
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const deleted = useDeleted(true);
  const activity = useConnectionActivity();
  const all = list.data ?? [];
  const activeCount = all.filter((c) => c.active).length;
  const deletedItems = deleted.data ?? [];
  const needle = q.trim().toLowerCase();
  const live = all.filter((c) => {
    if (filter === 'active' && !c.active) return false;
    if (filter === 'inactive' && c.active) return false;
    return !needle || [c.name, c.db, c.host, c.database, c.user].join(' ').toLowerCase().includes(needle);
  });
  const table = useTableControls(live, { columns: CONNECTION_COLUMNS, text: noText });
  const newConnection = () => navigate('/connections/new');

  let body: React.ReactNode;
  let foot: React.ReactNode = null;
  if (filter === 'deleted') {
    const shown = deletedItems.filter(
      (e) =>
        !needle || [e.name, e.deleted_by, e.reason, e.db, e.host].join(' ').toLowerCase().includes(needle),
    );
    if (!deletedItems.length) {
      body = (
        <Empty title="No deleted connections">
          Every connection deletion is recorded here, with who did it, when, and why.
        </Empty>
      );
    } else {
      foot = (
        <span>{`Showing ${shown.length} of ${deletedItems.length}${deletedItems.length === 1 ? ' deleted connection' : ' deleted connections'}`}</span>
      );
      body = !shown.length ? (
        <Empty>{`No deleted connections match “${needle}”.`}</Empty>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="grid">
            <thead>
              <tr>
                {['Name', 'Type', 'Host', 'Database', 'Deleted at', 'Deleted by', 'Reason'].map((t) => (
                  <th key={t}>{t}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((e, i) => (
                <tr key={`${e.name}-${i}`}>
                  <td>
                    <span className="name">{e.name}</span>
                  </td>
                  <td>
                    <span className="tag">{e.db || '?'}</span>
                  </td>
                  <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                    {endpoint(e) || <span className="dim">—</span>}
                  </td>
                  <td className="mono">{e.database || ''}</td>
                  <td className="mono dim" style={{ whiteSpace: 'nowrap' }}>
                    <Time value={e.deleted_at} />
                  </td>
                  <td className="mono">{e.deleted_by || '—'}</td>
                  <td>{e.reason || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
  } else if (list.isPending) {
    body = <Loading text="Loading connections…" />;
  } else if (list.isError) {
    body = (
      <Empty title="Couldn’t load connections">
        <button type="button" className="btn sm" onClick={() => list.refetch()}>
          Retry
        </button>
      </Empty>
    );
  } else if (!all.length) {
    body = (
      <div className="empty">
        <strong>No connections yet</strong>
        <span>Add a MySQL, PostgreSQL, ClickHouse, SQLite or H2 database to start running SQL.</span>
        <button
          hidden={!can('connections.write')}
          type="button"
          className="btn primary"
          onClick={newConnection}
        >
          New connection
        </button>
      </div>
    );
  } else {
    const shown = table.rows;
    foot = (
      <span>{`Showing ${shown.length} of ${all.length}${all.length === 1 ? ' connection' : ' connections'}`}</span>
    );
    body = !shown.length ? (
      <Empty>{needle ? `No connections match “${needle}”.` : `No ${filter} connections.`}</Empty>
    ) : (
      <div style={{ overflowX: 'auto' }}>
        <table className="grid">
          <thead>
            <tr>
              {table.columns.map((c) => (
                <SortHeader key={c.key} controls={table} column={c} />
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((c) => {
              const usage = usageText(c.usage);
              return (
                <tr key={c.name} data-name={c.name}>
                  <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="name">{c.name}</span>
                      <ManagedTag kind="connections" name={c.name} />
                      {c.example && (
                        <span
                          className="tag example"
                          title="Installed by the example APIs — removing the examples removes it"
                        >
                          example
                        </span>
                      )}
                    </div>
                  </td>
                  <td>
                    <span className="tag">{c.db || '?'}</span>
                  </td>
                  <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                    {endpoint(c) || <span className="dim">—</span>}
                  </td>
                  <td className="mono">{c.database || ''}</td>
                  <td className="mono dim">{c.user || '—'}</td>
                  <td>
                    <span className={`pill ${c.active ? 'ok' : 'off'}`}>
                      <i />
                      {c.active ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  {usage ? (
                    <td
                      title={`${c.usage.rows}${c.usage.rows === 1 ? ' row' : ' rows'} returned in total · since this process started`}
                      style={{ whiteSpace: 'nowrap' }}
                    >
                      {usage}
                    </td>
                  ) : (
                    <td className="dim" style={{ whiteSpace: 'nowrap' }}>
                      No activity yet
                    </td>
                  )}
                  <td className="spark-cell">
                    <ActivitySpark
                      label={c.name}
                      items={activity.by[c.name]}
                      isPending={activity.isPending}
                      isError={activity.isError}
                    />
                  </td>
                  <td className="mono dim" style={{ whiteSpace: 'nowrap' }}>
                    <Time value={c.created_at} />
                  </td>
                  <td className="mono dim" style={{ whiteSpace: 'nowrap' }}>
                    <Time value={c.updated_at} />
                  </td>
                  <td>
                    <div className="actions">
                      <button
                        hidden={!can('data')}
                        type="button"
                        className="btn sm outlined"
                        disabled={!c.active}
                        title="Open in API Designer"
                        onClick={() => navigate('/designer', { state: { select: c.name } })}
                      >
                        Query
                      </button>
                      <button
                        hidden={!can('queries.write') || !GENERATES_FROM.includes(c.db)}
                        type="button"
                        className="btn sm ghost"
                        disabled={!c.active}
                        title={`Generate read queries from ${c.name}'s tables`}
                        onClick={() =>
                          openDrawer({
                            title: 'Generate queries',
                            kicker: c.name,
                            content: <GenerateQueriesForm name={c.name} />,
                          })
                        }
                      >
                        Generate
                      </button>
                      <button
                        hidden={!can('connections.write')}
                        type="button"
                        className="btn ghost sm icon"
                        title={`Edit ${c.name}`}
                        aria-label="Edit"
                        onClick={() =>
                          openDrawer({
                            title: 'Edit connection',
                            kicker: c.name,
                            content: <ConnectionForm name={c.name} />,
                          })
                        }
                      >
                        <PencilIcon />
                      </button>
                      <button
                        hidden={!can('connections.write')}
                        type="button"
                        className="btn ghost sm icon danger"
                        title={`Delete ${c.name}`}
                        aria-label="Delete"
                        onClick={() =>
                          openDrawer({
                            title: 'Delete connection',
                            kicker: c.name,
                            content: <DeleteConnectionForm name={c.name} />,
                          })
                        }
                      >
                        <TrashIcon />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  const segments: [Filter, string, number][] = [
    ['all', 'All', all.length],
    ['active', 'Active', activeCount],
    ['inactive', 'Inactive', all.length - activeCount],
    ['deleted', 'Deleted', deletedItems.length],
  ];
  return (
    <>
      <div className="page-head">
        <div className="titles">
          <PageTitle tab>Connections</PageTitle>
          <span className="sub">Databases this gateway can run saved queries against.</span>
        </div>
        <span className="spacer" />
        <button
          id="new-connection"
          type="button"
          className="btn primary"
          hidden={filter === 'deleted' || !can('connections.write')}
          onClick={newConnection}
        >
          New connection
        </button>
      </div>
      <div className="panel" style={{ overflow: 'hidden' }}>
        <div className="panel-bar">
          <div className="seg" id="conn-tabs" role="group" aria-label="Connection status">
            {segments.map(([id, label, n]) => (
              <button
                key={id}
                type="button"
                className={filter === id ? 'on' : ''}
                onClick={() => setFilter(id)}
              >
                {label}
                <span className="n">{n}</span>
              </button>
            ))}
          </div>
          <span className="spacer" />
          <input
            id="conn-filter"
            className="search"
            type="search"
            placeholder={
              filter === 'deleted' ? 'Filter by name, actor, reason…' : 'Filter by name, type, host…'
            }
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <div id="connections-table">{body}</div>
        <div className="panel-foot" id="connections-foot">
          {foot}
        </div>
      </div>
    </>
  );
}

function reportError(showError: ReturnType<typeof useFeedback>['showError'], error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === 'precondition_failed') {
      showError('This connection changed since you opened the form - close it, check it and try again.', {
        status: 412,
      });
    } else {
      showError(error.message, { status: error.status });
    }
  } else {
    showError((error as Error).message);
  }
}

/** New / Edit connection (ui.py openConnectionForm): same fields, Load databases…, Test connection. A new one may start
 * from a `preset` (the Integrations screen). `page`: laid out for its own screen (NewConnectionPage) instead of the
 * drawer. */
export function ConnectionForm({
  name,
  preset,
  page = false,
}: {
  name?: string;
  preset?: ConnectionPreset;
  page?: boolean;
}) {
  const isEdit = Boolean(name);
  const client = useQueryClient();
  const navigate = useNavigate();
  const { closeDrawer, showError, toast } = useFeedback();
  const existing = useQuery({
    queryKey: ['connections', 'detail', name],
    queryFn: async () =>
      unwrapWithEtag(await api.GET('/api/v1/connections/{name}', { params: { path: { name: name! } } })),
    enabled: isEdit,
    retry: false,
  });
  if (isEdit && existing.isPending) return <Loading />;
  if (isEdit && existing.isError) return <div className="hint">{existing.error.message}</div>;
  return (
    <ConnectionFormFields
      name={name}
      preset={preset}
      existing={existing.data?.data}
      etag={existing.data?.etag ?? null}
      page={page}
      onSaved={(saved) => {
        showError('');
        closeDrawer();
        toast((isEdit ? 'Saved ' : 'Created ') + saved);
        void client.invalidateQueries({ queryKey: ['connections'] });
        if (page) navigate('/connections');
      }}
    />
  );
}

function ConnectionFormFields({
  name,
  preset,
  existing,
  etag,
  onSaved,
  page,
}: {
  name?: string;
  preset?: ConnectionPreset;
  existing?: Schemas['ConnectionDetail'];
  etag: string | null;
  onSaved: (name: string) => void;
  page: boolean;
}) {
  const isEdit = Boolean(name);
  const { closeDrawer, showError } = useFeedback();
  const [connName, setConnName] = useState(name ?? '');
  // "Files" is DuckDB with no database of its own - only the files it may read, each one a view (auto_views).
  const [kind, setKind] = useState(
    existing?.db === 'duckdb' && existing.database === ':memory:'
      ? FILES
      : (existing?.db ?? preset?.kind ?? 'mysql'),
  );
  const isFiles = kind === FILES;
  const db = isFiles ? 'duckdb' : kind;
  const [host, setHost] = useState(existing?.host ?? '');
  const [port, setPort] = useState(existing?.port != null ? String(existing.port) : (preset?.port ?? ''));
  const [user, setUser] = useState(existing?.user ?? '');
  const [password, setPassword] = useState(isEdit ? (existing?.password ?? '') : '');
  const [showPassword, setShowPassword] = useState(false);
  const [database, setDatabase] = useState(existing?.database ?? '');
  const [active, setActive] = useState(existing ? existing.active : true);
  const [maxConnections, setMaxConnections] = useState(
    existing?.max_connections != null ? String(existing.max_connections) : '',
  );
  const [databases, setDatabases] = useState<string[] | null>(null);
  const [dbResult, setDbResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [autoLoaded, setAutoLoaded] = useState(false);
  // DuckDB's file access (BACKLOG #75): which files and URLs it may read, object-storage settings, views over files.
  const opts = (existing?.options ?? {}) as Record<string, unknown>;
  const [paths, setPaths] = useState(((opts.allowed_paths as string[] | undefined) ?? []).join('\n'));
  const [storage, setStorage] = useState((opts.storage as string | undefined) ?? preset?.storage ?? 's3');
  const [accountId, setAccountId] = useState((opts.account_id as string | undefined) ?? '');
  const [region, setRegion] = useState((opts.region as string | undefined) ?? '');
  const [endpoint, setEndpoint] = useState((opts.endpoint as string | undefined) ?? '');
  const [urlStyle, setUrlStyle] = useState((opts.url_style as string | undefined) ?? '');
  const [useSsl, setUseSsl] = useState(opts.use_ssl !== false);
  const [views, setViews] = useState(opts.views ? JSON.stringify(opts.views, null, 2) : '');
  // Unless chosen, a new connection gets automatic views when it's Files, not when it's a DuckDB database file.
  const [autoViewsChoice, setAutoViews] = useState<boolean | null>(
    existing ? opts.auto_views === true : null,
  );
  const autoViews = autoViewsChoice ?? isFiles;
  const isDuck = db === 'duckdb';
  // A JDBC connection is a driver's jar and class and the URL it takes, in place of a host, port and database.
  const isJdbc = db === 'jdbc';
  const [jdbc, setJdbc] = useState({
    vendor: existing?.db === 'jdbc' ? vendorOf(opts.driver_class) : JDBC_VENDORS[0]!.id,
    jar: (opts.jar as string | undefined) ?? '',
    driverClass: (opts.driver_class as string | undefined) ?? JDBC_VENDORS[0]!.driverClass,
    url: (opts.jdbc_url as string | undefined) ?? '',
  });

  /** The type's own fields, driver options under `options`; an emptied one as `empty` (undefined to leave out, null to
   * remove on edit). */
  const optionFields = (empty: null | undefined) => {
    if (isJdbc)
      return {
        options: {
          jar: jdbc.jar.trim() || empty,
          driver_class: jdbc.driverClass.trim() || empty,
          jdbc_url: jdbc.url.trim() || empty,
        },
      };
    if (!isDuck)
      return existing?.db === 'jdbc' ? { options: { jar: empty, driver_class: empty, jdbc_url: empty } } : {};
    const list = paths
      .split('\n')
      .map((p) => p.trim())
      .filter(Boolean);
    let parsedViews: unknown = empty;
    if (views.trim()) {
      try {
        parsedViews = JSON.parse(views);
      } catch {
        throw new Error('Views must be a JSON object of {"name": "SELECT ..."}.');
      }
    }
    return {
      options: {
        allowed_paths: list.length ? list : empty,
        storage: storage === 's3' ? empty : storage,
        account_id: (storage === 'r2' && accountId.trim()) || empty,
        region: region.trim() || empty,
        endpoint: endpoint.trim() || empty,
        url_style: urlStyle || empty,
        use_ssl: useSsl ? empty : false,
        auto_views: autoViews ? true : empty,
        views: parsedViews,
      },
    };
  };

  const details = (): ConnectionInput => ({
    db,
    host: (!isJdbc && host) || undefined,
    port: !isJdbc && port ? Number(port) : undefined,
    user: user || undefined,
    password,
    database: isFiles ? ':memory:' : (!isJdbc && database) || undefined,
    max_connections: maxConnections.trim() ? Number(maxConnections) : undefined,
    ...(isEdit ? { name } : {}),
    ...optionFields(undefined),
  });

  const probe = useMutation({
    mutationFn: async (kind: 'test' | 'databases') => {
      const path = kind === 'test' ? '/api/v1/connections/test' : '/api/v1/connections/databases';
      const result = await api.POST(path, { body: details() });
      return { kind, data: unwrap(result as { data?: unknown; error?: unknown; response: Response }) };
    },
  });
  const probeError = (error: unknown) =>
    '✗ ' +
    (error instanceof ApiError ? error.message + (error.detail ? ': ' + error.detail : '') : 'Network error');
  const loadDatabases = () => {
    setDbResult(null);
    probe.mutate('databases', {
      onSuccess: ({ data }) => {
        const list = (data as { databases: string[] }).databases;
        setDatabases(list);
        setDbResult({ ok: true, text: `✓ ${list.length}${list.length === 1 ? ' database' : ' databases'}` });
      },
      onError: (e) => setDbResult({ ok: false, text: probeError(e) }),
    });
  };
  const test = () => {
    setTestResult(null);
    probe.mutate('test', {
      onSuccess: ({ data }) => {
        const ms = (data as { elapsed_ms?: number }).elapsed_ms;
        setTestResult({ ok: true, text: '✓ Connected' + (ms !== undefined ? ` (${ms} ms)` : '') });
      },
      onError: (e) => setTestResult({ ok: false, text: probeError(e) }),
    });
  };
  const switchable = DB_SWITCHABLE_TYPES.includes(db);
  // Editing a saved connection has real credentials already, so its databases load once, on their own.
  if (isEdit && switchable && !autoLoaded) {
    setAutoLoaded(true);
    setTimeout(loadDatabases, 0);
  }

  const save = useMutation({
    mutationFn: async () => {
      if (isEdit) {
        // Every form field is sent: an emptied one as null, so it is removed rather than kept.
        const body: ConnectionInput = {
          db,
          active,
          host: (!isJdbc && host) || null,
          port: !isJdbc && port ? Number(port) : null,
          user: user || null,
          password,
          database: isFiles ? ':memory:' : (!isJdbc && database) || null,
          max_connections: maxConnections.trim() ? Number(maxConnections) : null,
          ...optionFields(null),
        };
        unwrap(
          await api.PATCH('/api/v1/connections/{name}', {
            params: { path: { name: name! }, header: etag ? { 'If-Match': etag } : undefined },
            body,
          }),
        );
        return name!;
      }
      const body: ConnectionInput = { ...details(), name: connName.trim(), active };
      return unwrap(await api.POST('/api/v1/connections', { body })).name;
    },
    onSuccess: onSaved,
    onError: (e) => (e instanceof ApiError ? reportError(showError, e) : showError((e as Error).message)),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!isEdit && !connName.trim()) {
      showError('A connection name is required.', { errors: { name: 'This field is required' } });
      return;
    }
    if (isJdbc && !(jdbc.jar.trim() && jdbc.driverClass.trim() && jdbc.url.trim())) {
      showError('A JDBC connection needs the driver’s jar, its class and a URL.');
      return;
    }
    save.mutate();
  };

  const nameField = (
    <>
      <Field
        id="c-name"
        label="Name"
        hint={
          isEdit
            ? 'Renaming isn’t supported — create a new connection instead.'
            : 'Referenced as connection_name by queries and the API.'
        }
      >
        <input
          id="c-name"
          placeholder="reporting-db"
          autoComplete="off"
          spellCheck={false}
          disabled={isEdit}
          autoFocus={!isEdit}
          value={connName}
          onChange={(e) => setConnName(e.target.value)}
        />
      </Field>
    </>
  );
  const typeField = (
    <>
      <Field id="c-db" label="Database type">
        <select id="c-db" value={kind} onChange={(e) => setKind(e.target.value)}>
          {DB_TYPES.map((t) => (
            <option key={t} value={t}>
              {EXPERIMENTAL_DB_TYPES.includes(t) ? `${t} (experimental)` : t}
            </option>
          ))}
          <option value={FILES}>Files (Parquet, CSV, JSON)</option>
        </select>
      </Field>
    </>
  );
  const jdbcFields = (
    <>
      {isJdbc && <JdbcFields value={jdbc} onChange={setJdbc} saved={opts.jdbc_url as string | undefined} />}
    </>
  );
  const hostFields = (
    <>
      <div className="grid-host" hidden={isDuck || isJdbc}>
        <Field id="c-host" label="Host">
          <input
            id="c-host"
            placeholder="localhost"
            autoComplete="off"
            spellCheck={false}
            autoFocus={isEdit}
            value={host}
            onChange={(e) => setHost(e.target.value)}
          />
        </Field>
        <Field id="c-port" label="Port">
          <input
            id="c-port"
            type="number"
            autoComplete="off"
            value={port}
            onChange={(e) => setPort(e.target.value)}
          />
        </Field>
      </div>
    </>
  );
  const credentialFields = (
    <>
      <div className="grid2">
        <Field
          id="c-user"
          label={isDuck ? 'Access key ID' : 'User'}
          hint={isDuck ? 'For object storage; leave empty for public files.' : undefined}
        >
          <input
            id="c-user"
            autoComplete="off"
            spellCheck={false}
            value={user}
            onChange={(e) => setUser(e.target.value)}
          />
        </Field>
        <Field
          id="c-password"
          label={isDuck ? 'Secret access key' : 'Password'}
          hint={
            isEdit
              ? 'Leave the mask to keep the stored password.'
              : '${ENV_VAR} references are resolved on the server.'
          }
        >
          <div className="password-field">
            <input
              id="c-password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="off"
              spellCheck={false}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button
              type="button"
              className="btn ghost sm"
              aria-label={(showPassword ? 'Hide' : 'Show') + ' password'}
              onClick={() => setShowPassword((s) => !s)}
            >
              {showPassword ? 'Hide' : 'Show'}
            </button>
          </div>
        </Field>
      </div>
    </>
  );
  const databaseField = (
    <>
      <div hidden={isFiles || isJdbc}>
        <Field
          id="c-database"
          label="Default database"
          hint={
            isDuck
              ? 'A .duckdb file that already exists, or :memory: for a source made only of files.'
              : 'SQLite, DuckDB and H2 take a file path here instead.'
          }
        >
          <div>
            {databases ? (
              <select
                id="c-database"
                value={databases.includes(database) ? database : (databases[0] ?? '')}
                onChange={(e) => setDatabase(e.target.value)}
              >
                {databases.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id="c-database"
                placeholder="SQLite, DuckDB and H2 take a file path"
                autoComplete="off"
                spellCheck={false}
                value={database}
                onChange={(e) => setDatabase(e.target.value)}
              />
            )}
          </div>
        </Field>
      </div>
      <div className="test-row">
        <button
          type="button"
          className="btn sm ghost"
          hidden={!switchable}
          disabled={probe.isPending}
          onClick={loadDatabases}
        >
          {probe.isPending && probe.variables === 'databases' ? 'Loading…' : 'Load databases…'}
        </button>
        <span className="test-result">
          {dbResult && <span className={dbResult.ok ? 'test-ok' : 'test-fail'}>{dbResult.text}</span>}
        </span>
      </div>
    </>
  );
  const fileFields = (
    <>
      {isDuck && (
        <fieldset className="duck-files">
          <legend>Files it may read</legend>
          <Field
            id="c-paths"
            label="Allowed paths"
            hint="One per line. Folders and buckets end in / (s3://sales/2026/, /data/files/); a web address must name one file. Nothing else is readable - an empty list means no files at all."
          >
            <textarea
              id="c-paths"
              rows={3}
              spellCheck={false}
              placeholder={'s3://sales/2026/\nhttps://data.example.com/prices.parquet'}
              value={paths}
              onChange={(e) => setPaths(e.target.value)}
            />
          </Field>
          <div className="grid2">
            <Field id="c-storage" label="Object storage">
              <select id="c-storage" value={storage} onChange={(e) => setStorage(e.target.value)}>
                <option value="s3">S3 or S3-compatible</option>
                <option value="gcs">Google Cloud Storage</option>
                <option value="r2">Cloudflare R2</option>
              </select>
            </Field>
            <Field id="c-region" label="Region">
              <input
                id="c-region"
                placeholder="us-east-1"
                spellCheck={false}
                value={region}
                onChange={(e) => setRegion(e.target.value)}
              />
            </Field>
          </div>
          {storage === 'r2' && (
            <Field id="c-account" label="Account ID" hint="In the Cloudflare dashboard, under R2.">
              <input
                id="c-account"
                autoComplete="off"
                spellCheck={false}
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
              />
            </Field>
          )}
          <div className="grid2">
            <Field
              id="c-endpoint"
              label="Endpoint"
              hint="Only for an S3-compatible service, e.g. minio.internal:9000."
            >
              <input
                id="c-endpoint"
                spellCheck={false}
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
              />
            </Field>
            <Field id="c-url-style" label="URL style">
              <select id="c-url-style" value={urlStyle} onChange={(e) => setUrlStyle(e.target.value)}>
                <option value="">Default</option>
                <option value="vhost">Virtual-hosted (bucket.host)</option>
                <option value="path">Path (host/bucket)</option>
              </select>
            </Field>
          </div>
          <label className="switch">
            <input
              id="c-auto-views"
              type="checkbox"
              checked={autoViews}
              onChange={(e) => setAutoViews(e.target.checked)}
            />
            A view for each file and folder
            <span className="hint">
              — orders.parquet becomes orders; a folder of files, one view over all of them
            </span>
          </label>
          <label className="switch">
            <input
              id="c-ssl"
              type="checkbox"
              checked={useSsl}
              onChange={(e) => setUseSsl(e.target.checked)}
            />
            Use HTTPS for object storage
          </label>
          <Field
            id="c-views"
            label="Views"
            hint={`Optional JSON: {"orders": "SELECT * FROM read_parquet('s3://sales/2026/*.parquet')"}. They appear in the schema browser and can be granted with allowed_tables.`}
          >
            <textarea
              id="c-views"
              rows={3}
              spellCheck={false}
              value={views}
              onChange={(e) => setViews(e.target.value)}
            />
          </Field>
        </fieldset>
      )}
    </>
  );
  const activeField = (
    <>
      <label className="switch">
        <input id="c-active" type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
        Active
        <span className="hint">— inactive connections refuse queries</span>
      </label>
      <Field
        id="c-max-connections"
        label="Max concurrent connections"
        hint="Optional — how many queries may use this connection at once. Over the limit, a query gets 503 pool_exhausted rather than opening another socket to the database. Blank for no limit."
      >
        <input
          id="c-max-connections"
          type="number"
          min={1}
          max={100000}
          value={maxConnections}
          placeholder="No limit"
          onChange={(e) => setMaxConnections(e.target.value)}
        />
      </Field>
    </>
  );
  const testRow = (
    <>
      <div className="test-row">
        <button type="button" className="btn" disabled={probe.isPending} onClick={test}>
          {probe.isPending && probe.variables === 'test' ? 'Testing…' : 'Test connection'}
        </button>
        <span className="test-result">
          {testResult && <span className={testResult.ok ? 'test-ok' : 'test-fail'}>{testResult.text}</span>}
        </span>
      </div>
    </>
  );
  const createdNote = (
    <>
      {isEdit && existing?.created_at && (
        <div className="hint">
          {'Created ' +
            existing.created_at +
            (existing.updated_at && existing.updated_at !== existing.created_at
              ? ' · last edited ' + existing.updated_at
              : '')}
        </div>
      )}
    </>
  );
  const submitButton = (
    <button type="submit" className="btn primary" disabled={save.isPending}>
      {isEdit ? 'Save' : 'Create'}
    </button>
  );

  if (!page) {
    return (
      <form className="form" noValidate onSubmit={submit}>
        {nameField}
        {typeField}
        {jdbcFields}
        {hostFields}
        {credentialFields}
        {databaseField}
        {fileFields}
        {activeField}
        {testRow}
        {createdNote}
        <FormActions onCancel={closeDrawer}>{submitButton}</FormActions>
      </form>
    );
  }

  // its own screen: the same fields in sections, beside what the connection will be
  const pathList = paths
    .split('\n')
    .map((p) => p.trim())
    .filter(Boolean);
  const envRef = /^\$\{\w+\}$/.test(password.trim());
  const address = isJdbc
    ? jdbc.url.trim() || '—'
    : isFiles
      ? 'Files only'
      : db === 'sqlite' || db === 'h2' || isDuck
        ? database.trim() || '—'
        : host.trim()
          ? host.trim() + (port ? ':' + port : '')
          : '—';
  const facts: [string, ReactNode][] = [
    ['Name', connName.trim() ? <span className="mono">{connName.trim()}</span> : '—'],
    ['Type', isFiles ? 'Files (DuckDB)' : db],
    ['Address', <span className="mono">{address}</span>],
  ];
  if (!isFiles && !isJdbc && !(db === 'sqlite' || db === 'h2' || isDuck))
    facts.push(['Database', database.trim() || 'The server’s default']);
  facts.push([isDuck ? 'Access key' : 'User', user.trim() || 'None']);
  facts.push([
    isDuck ? 'Secret' : 'Password',
    !password ? 'None' : envRef ? `From ${password.trim()} on the server` : 'Set',
  ]);
  if (isDuck) facts.push(['Files', pathList.length ? pathList.join(', ') : 'None']);
  facts.push(['Status', active ? 'Active' : 'Inactive - refuses queries']);
  const cautions: string[] = [];
  if (!testResult?.ok)
    cautions.push('Not tested yet: Test connection checks it can be reached with these details.');
  if (isDuck && !pathList.length && isFiles) cautions.push('No allowed paths: it can read no files.');
  return (
    <form className="newkey" noValidate onSubmit={submit} aria-label="New connection">
      <div className="newkey-main">
        <Section title="Connection" sub="Its name is what saved queries and the API refer to it by.">
          {nameField}
          {typeField}
          {activeField}
        </Section>
        <Section title="Where it is" sub={isJdbc ? 'The JDBC driver and the URL it takes.' : undefined}>
          {jdbcFields}
          {hostFields}
          {databaseField}
          {isFiles && (
            <span className="hint">A Files source has no database of its own - only the files below.</span>
          )}
        </Section>
        <Section title="Sign-in" sub={isDuck ? 'For object storage.' : undefined}>
          {credentialFields}
        </Section>
        {isDuck && (
          <Section title="Files it may read" sub="Nothing outside these paths is readable.">
            {fileFields}
          </Section>
        )}
      </div>
      <aside className="panel newkey-side" aria-label="Summary">
        <div className="panel-bar">
          <h2>Summary</h2>
        </div>
        <dl className="newkey-facts" id="newconnection-summary">
          <SummaryFacts lines={facts} />
        </dl>
        <Cautions cautions={cautions} />
        <div className="newconn-test">{testRow}</div>
        <div className="newkey-actions">
          <Link to="/connections" className="btn ghost">
            Cancel
          </Link>
          {submitButton}
        </div>
      </aside>
    </form>
  );
}

/** Type the connection's name back, and say why, before Delete enables (ui.py openDeleteConnectionForm). */
function DeleteConnectionForm({ name }: { name: string }) {
  const client = useQueryClient();
  const { closeDrawer, showError, toast } = useFeedback();
  const [reason, setReason] = useState('');
  const [confirm, setConfirm] = useState('');
  const remove = useMutation({
    mutationFn: async () =>
      unwrapEmpty(
        await api.DELETE('/api/v1/connections/{name}', {
          params: { path: { name } },
          body: { reason: reason.trim() },
        }),
      ),
    onSuccess: () => {
      closeDrawer();
      toast('Deleted ' + name);
      void client.invalidateQueries({ queryKey: ['connections'] });
    },
    onError: (e) => reportError(showError, e),
  });
  const ready = Boolean(reason.trim()) && confirm === name;
  return (
    <form
      className="form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) remove.mutate();
      }}
    >
      <p className="d-desc">
        This deletes <span className="name">{name}</span> permanently. Every saved query that uses it will
        stop working. It moves to the Deleted tab, with the reason and who deleted it.
      </p>
      <Field id="del-reason" label="Reason" hint="Recorded in the audit log - required.">
        <textarea
          id="del-reason"
          placeholder="Why is this connection being deleted?"
          autoFocus
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
      <Field id="del-confirm" label={`Type "${name}" to confirm`}>
        <input
          id="del-confirm"
          type="text"
          autoComplete="off"
          spellCheck={false}
          placeholder={name}
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
      </Field>
      <FormActions onCancel={closeDrawer}>
        <button type="submit" className="btn danger" disabled={!ready || remove.isPending}>
          Delete
        </button>
      </FormActions>
    </form>
  );
}
