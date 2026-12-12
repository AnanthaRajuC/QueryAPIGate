import { useQuery } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { Link } from 'react-router';

import { api, unwrap, type Schemas } from '@/api/client';
import { useAllQueries, useCollections } from '@/app/data';
import { Loading } from '@/app/feedback';
import { EyeIcon } from '@/components/icons';
import { PageTitle } from '@/components/PageTitle';
import { PopoverButton } from '@/components/Popover';
import { NoMatches, SortHeader, TableFilter } from '@/components/TableControls';
import { Time } from '@/components/Time';
import { useTableControls, type Column } from '@/components/useTableControls';
import { FlowPopup } from '@/features/repository/FlowPopup';

// API Catalog (the API area's third tab): every saved query - every API - as one row of a wide table, the way an API
// catalog lists them: its status, what it says about itself, where it is filed and who is granted it, its ages, whether
// agents can call it over MCP, and a few checks (described, tagged, filed). Search, sortable columns, a column chooser
// (kept in this browser), a CSV or JSON of what is shown, and under each column a summary of it. From what the Console already
// reads - saved queries, collections and the MCP tools list. Details, by the identifier, opens an API's Flow tab in a
// popup (FlowPopup).

type Query = Schemas['QuerySummary'];
type Grants = { roles: string[]; keys: string[] };

type Row = Query & {
  status: 'Published' | 'Draft pending' | 'Draft';
  grants: Grants | null;
  mcp: 'Tool' | 'Off MCP' | null;
  checks: { described: boolean; tagged: boolean; filed: boolean; published: boolean };
};

type CatalogColumn = Column<Row> & {
  /** Shown until hidden in Columns. */
  shown: boolean;
  cell: (row: Row) => ReactNode;
  /** The column in the CSV; a column without one (Details, a button) isn't in the downloads. */
  csv?: (row: Row) => string;
  /** The column in the JSON: its field's name, and its value as it is - a list, a number, true or false, or null. */
  json?: [string, (row: Row) => unknown];
  /** Under the column: a summary of what it shows. */
  foot?: (rows: Row[]) => ReactNode;
};

const passed = (ok: boolean) => (
  <span className={ok ? 'cat-check ok' : 'cat-check bad'}>{ok ? 'Passed' : 'Failed'}</span>
);
const percent = (rows: Row[], test: (r: Row) => boolean) =>
  rows.length ? `${Math.round((100 * rows.filter(test).length) / rows.length)}%` : '—';
const checksPassed = (r: Row) => Object.values(r.checks).filter(Boolean).length;
const CHECK_COUNT = 4;

/** How a column's values split: a thin bar of segments, the counts on hover and for a screen reader. */
function Split({ label, parts }: { label: string; parts: { name: string; n: number; tone: string }[] }) {
  const shown = parts.filter((p) => p.n);
  const total = shown.reduce((n, p) => n + p.n, 0);
  if (!total) return null;
  const text = shown.map((p) => `${p.name} ${p.n}`).join(' · ');
  return (
    <span className="cat-split" role="img" aria-label={`${label}: ${text}`} title={text}>
      {shown.map((p) => (
        <span key={p.name} className={'cat-seg ' + p.tone} style={{ flexGrow: p.n }} />
      ))}
    </span>
  );
}

/** Opens a row's flow in the popup - the page's, given to the Details cells. */
const ShowFlow = createContext<(name: string) => void>(() => {});

function DetailsButton({ name }: { name: string }) {
  const show = useContext(ShowFlow);
  return (
    <button
      type="button"
      className="btn ghost icon cat-details"
      aria-label={`Details of ${name}`}
      title="Its flow: who calls it, what applies, and the tables it reads"
      onClick={() => show(name)}
    >
      <EyeIcon />
    </button>
  );
}

const COLUMNS: CatalogColumn[] = [
  {
    key: 'name',
    label: 'Identifier',
    shown: true,
    sort: (r) => r.name,
    cell: (r) => (
      <Link className="run-query" to={`/queries/${encodeURIComponent(r.name)}`}>
        {r.name}
      </Link>
    ),
    csv: (r) => r.name,
    json: ['name', (r) => r.name],
  },
  {
    key: 'details',
    label: 'Details',
    title: "The API's flow, in a popup",
    className: 'cat-details-col',
    shown: true,
    cell: (r) => <DetailsButton name={r.name} />,
  },
  {
    key: 'status',
    label: 'Status',
    shown: true,
    sort: (r) => r.status,
    cell: (r) => (
      <span
        className={
          'cat-status ' + (r.status === 'Published' ? 'ok' : r.status === 'Draft' ? 'draft' : 'pending')
        }
        title={
          r.status === 'Published'
            ? `v${r.published_version} is served at ${r.endpoint}`
            : r.status === 'Draft'
              ? 'Never published: not served yet'
              : `v${r.published_version} is served; v${r.latest_version} is a draft`
        }
      >
        {r.status}
      </span>
    ),
    csv: (r) => r.status,
    json: ['status', (r) => r.status],
    foot: (rows) => (
      <Split
        label="Status"
        parts={[
          { name: 'Published', n: rows.filter((r) => r.status === 'Published').length, tone: 'ok' },
          {
            name: 'Draft pending',
            n: rows.filter((r) => r.status === 'Draft pending').length,
            tone: 'pending',
          },
          { name: 'Draft', n: rows.filter((r) => r.status === 'Draft').length, tone: 'draft' },
        ]}
      />
    ),
  },
  {
    key: 'description',
    label: 'Description',
    shown: true,
    sort: (r) => r.description,
    cell: (r) => <span className="cat-desc">{r.description || <span className="dim">—</span>}</span>,
    csv: (r) => r.description,
    json: ['description', (r) => r.description || null],
  },
  {
    key: 'tags',
    label: 'Tags',
    shown: true,
    sort: (r) => r.tags.join(', ') || null,
    cell: (r) =>
      r.tags.length ? (
        <span className="tags">
          {r.tags.map((t) => (
            <span key={t} className="tag">
              {t}
            </span>
          ))}
        </span>
      ) : (
        <span className="dim">—</span>
      ),
    csv: (r) => r.tags.join('; '),
    json: ['tags', (r) => r.tags],
  },
  {
    key: 'collection',
    label: 'Collection',
    shown: true,
    sort: (r) => r.collection,
    cell: (r) => r.collection ?? <span className="dim">—</span>,
    csv: (r) => r.collection ?? '',
    json: ['collection', (r) => r.collection ?? null],
  },
  {
    key: 'grants',
    label: 'Granted to',
    title: "The roles and keys granted the query's collection",
    shown: true,
    sort: (r) => (r.grants ? r.grants.roles.join(', ') || `${r.grants.keys.length} keys` : null),
    cell: (r) =>
      !r.grants || (!r.grants.roles.length && !r.grants.keys.length) ? (
        <span className="dim">—</span>
      ) : (
        <span className="tags">
          {r.grants.roles.map((role) => (
            <span key={role} className="tag">
              {role}
            </span>
          ))}
          {r.grants.keys.length > 0 && (
            <span className="dim" title={r.grants.keys.join(', ')}>
              {r.grants.roles.length ? '+ ' : ''}
              {r.grants.keys.length} {r.grants.keys.length === 1 ? 'key' : 'keys'}
            </span>
          )}
        </span>
      ),
    csv: (r) => (r.grants ? [...r.grants.roles, ...r.grants.keys.map((k) => `key:${k}`)].join('; ') : ''),
    json: ['granted_to', (r) => r.grants],
  },
  {
    key: 'connection',
    label: 'Connection',
    shown: true,
    sort: (r) => r.connection_name,
    cell: (r) => <span className="mono dim">{r.connection_name ?? '—'}</span>,
    csv: (r) => r.connection_name ?? '',
    json: ['connection', (r) => r.connection_name ?? null],
  },
  {
    key: 'type',
    label: 'Type',
    shown: true,
    sort: (r) => r.query_type,
    cell: (r) => <span className="tag">{r.query_type === 'mongo' ? 'MongoDB' : 'SQL'}</span>,
    csv: (r) => (r.query_type === 'mongo' ? 'MongoDB' : 'SQL'),
    json: ['type', (r) => (r.query_type === 'mongo' ? 'MongoDB' : 'SQL')],
    foot: (rows) => (
      <Split
        label="Type"
        parts={[
          { name: 'SQL', n: rows.filter((r) => r.query_type === 'sql').length, tone: 'ok' },
          { name: 'MongoDB', n: rows.filter((r) => r.query_type === 'mongo').length, tone: 'draft' },
        ]}
      />
    ),
  },
  {
    key: 'endpoint',
    label: 'Endpoint',
    shown: false,
    sort: (r) => r.endpoint,
    cell: (r) => <span className="mono">{r.endpoint}</span>,
    csv: (r) => r.endpoint,
    json: ['endpoint', (r) => r.endpoint],
  },
  {
    key: 'updated',
    label: 'Last update',
    shown: true,
    sort: (r) => r.updated_at,
    cell: (r) => <Time value={r.updated_at} relative />,
    csv: (r) => r.updated_at ?? '',
    json: ['updated_at', (r) => r.updated_at ?? null],
  },
  {
    key: 'created',
    label: 'Created',
    shown: true,
    sort: (r) => r.created_at,
    cell: (r) => <Time value={r.created_at} relative />,
    csv: (r) => r.created_at ?? '',
    json: ['created_at', (r) => r.created_at ?? null],
  },
  {
    key: 'used',
    label: 'Last used',
    shown: true,
    sort: (r) => r.last_used_at,
    cell: (r) => <Time value={r.last_used_at} relative fallback={<span className="dim">never</span>} />,
    csv: (r) => r.last_used_at ?? '',
    json: ['last_used_at', (r) => r.last_used_at ?? null],
  },
  {
    key: 'versions',
    label: 'Versions',
    className: 'num',
    shown: false,
    sort: (r) => r.version_count,
    cell: (r) => <span className="mono">{r.version_count}</span>,
    csv: (r) => String(r.version_count),
    json: ['versions', (r) => r.version_count],
  },
  {
    key: 'cache',
    label: 'Cache',
    shown: false,
    sort: (r) => r.cache_ttl,
    cell: (r) =>
      r.cache_ttl ? <span className="mono">{r.cache_ttl} s</span> : <span className="dim">off</span>,
    csv: (r) => (r.cache_ttl ? String(r.cache_ttl) : ''),
    json: ['cache_ttl_seconds', (r) => r.cache_ttl || null],
  },
  {
    key: 'mcp',
    label: 'MCP',
    title: 'Whether an AI agent can call it over MCP',
    shown: true,
    sort: (r) => r.mcp,
    cell: (r) =>
      r.mcp === null ? (
        <span className="dim" title="Not published: no endpoint, and no tool">
          —
        </span>
      ) : (
        <span className={r.mcp === 'Tool' ? 'cat-status ok' : 'cat-status pending'}>{r.mcp}</span>
      ),
    csv: (r) => r.mcp ?? '',
    json: ['mcp', (r) => r.mcp],
    foot: (rows) => (
      <Split
        label="MCP"
        parts={[
          { name: 'Tool', n: rows.filter((r) => r.mcp === 'Tool').length, tone: 'ok' },
          { name: 'Off MCP', n: rows.filter((r) => r.mcp === 'Off MCP').length, tone: 'pending' },
        ]}
      />
    ),
  },
  {
    key: 'example',
    label: 'Example',
    shown: false,
    sort: (r) => r.example,
    cell: (r) => (r.example ? <span className="tag example">example</span> : <span className="dim">—</span>),
    csv: (r) => (r.example ? 'yes' : ''),
    json: ['example', (r) => Boolean(r.example)],
  },
  {
    key: 'described',
    label: 'Has description',
    shown: true,
    sort: (r) => r.checks.described,
    cell: (r) => passed(r.checks.described),
    csv: (r) => (r.checks.described ? 'passed' : 'failed'),
    json: ['has_description', (r) => r.checks.described],
    foot: (rows) => <span className="cat-pct">{percent(rows, (r) => r.checks.described)}</span>,
  },
  {
    key: 'tagged',
    label: 'Has tags',
    shown: true,
    sort: (r) => r.checks.tagged,
    cell: (r) => passed(r.checks.tagged),
    csv: (r) => (r.checks.tagged ? 'passed' : 'failed'),
    json: ['has_tags', (r) => r.checks.tagged],
    foot: (rows) => <span className="cat-pct">{percent(rows, (r) => r.checks.tagged)}</span>,
  },
  {
    key: 'filed',
    label: 'In a collection',
    shown: false,
    sort: (r) => r.checks.filed,
    cell: (r) => passed(r.checks.filed),
    csv: (r) => (r.checks.filed ? 'passed' : 'failed'),
    json: ['in_collection', (r) => r.checks.filed],
    foot: (rows) => <span className="cat-pct">{percent(rows, (r) => r.checks.filed)}</span>,
  },
  {
    key: 'checks',
    label: 'Checks passed',
    title: 'Of four: published, described, tagged, in a collection',
    className: 'num',
    shown: true,
    sort: (r) => checksPassed(r),
    cell: (r) => (
      <span
        className="mono"
        title={`${checksPassed(r)} of ${CHECK_COUNT}: published, described, tagged, filed`}
      >
        {Math.round((100 * checksPassed(r)) / CHECK_COUNT)}%
      </span>
    ),
    csv: (r) => `${Math.round((100 * checksPassed(r)) / CHECK_COUNT)}%`,
    json: ['checks_passed_percent', (r) => Math.round((100 * checksPassed(r)) / CHECK_COUNT)],
    foot: (rows) => (
      <span className="cat-pct">
        {rows.length
          ? `${Math.round((100 * rows.reduce((n, r) => n + checksPassed(r), 0)) / (rows.length * CHECK_COUNT))}%`
          : '—'}
      </span>
    ),
  },
];

const STORAGE_KEY = 'queryapigate-ui-catalog-columns';

/** The columns this browser hides - or, never chosen, the ones hidden by default. */
function initialHidden(): Set<string> {
  try {
    const kept = localStorage.getItem(STORAGE_KEY);
    if (kept) return new Set(JSON.parse(kept) as string[]);
  } catch {
    // storage unavailable or unreadable: the defaults
  }
  return new Set(COLUMNS.filter((c) => !c.shown).map((c) => c.key));
}

const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

function save(text: string, type: string, filename: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 0);
}

/** The columns a download holds: those shown that have a value to write. */
const downloaded = (columns: CatalogColumn[]) =>
  columns.filter((c): c is CatalogColumn & Required<Pick<CatalogColumn, 'csv' | 'json'>> =>
    Boolean(c.csv && c.json),
  );

function downloadCsv(shown: CatalogColumn[], rows: Row[]) {
  const columns = downloaded(shown);
  const lines = [
    columns.map((c) => csvCell(String(c.label))),
    ...rows.map((r) => columns.map((c) => csvCell(c.csv(r)))),
  ];
  save(lines.map((l) => l.join(',')).join('\n') + '\n', 'text/csv', 'queryapigate-apis.csv');
}

/** The same rows and columns as the CSV: an array, an object per API, each value as it is. */
function downloadJson(shown: CatalogColumn[], rows: Row[]) {
  const columns = downloaded(shown);
  const items = rows.map((r) => Object.fromEntries(columns.map((c) => [c.json[0], c.json[1](r)])));
  save(JSON.stringify(items, null, 2) + '\n', 'application/json', 'queryapigate-apis.json');
}

export function CatalogPage() {
  const queries = useAllQueries();
  const collections = useCollections();
  const tools = useQuery({
    queryKey: ['mcp', 'tools'],
    queryFn: async () => unwrap(await api.GET('/api/v1/mcp/tools')).items,
    retry: false,
  });
  const [hidden, setHidden] = useState(initialHidden);
  const [flowOf, setFlowOf] = useState<string | null>(null);
  const closeFlow = useCallback(() => setFlowOf(null), []);
  const toggleColumn = (key: string) =>
    setHidden((h) => {
      const next = new Set(h);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
      } catch {
        // kept for this visit only
      }
      return next;
    });

  const info = collections.data;
  const toolNames = tools.data
    ? new Set(tools.data.filter((t) => t.kind === 'saved query').map((t) => t.name))
    : null;
  const rows: Row[] = (queries.data ?? []).map((q) => {
    const published = q.published_version !== null;
    const c = q.collection && info ? info.collections[q.collection] : undefined;
    return {
      ...q,
      status: !published ? 'Draft' : q.has_draft ? 'Draft pending' : 'Published',
      grants: c ? { roles: c.roles, keys: c.keys } : null,
      mcp: !published || !toolNames ? null : toolNames.has(q.name) ? 'Tool' : 'Off MCP',
      checks: {
        described: Boolean(q.description?.trim()),
        tagged: q.tags.length > 0,
        filed: Boolean(q.collection),
        published,
      },
    };
  });
  const columns = COLUMNS.filter((c) => !hidden.has(c.key));
  const table = useTableControls(rows, {
    columns,
    text: (r) => [r.name, r.description, r.collection, r.connection_name, r.status, r.mcp, ...r.tags],
  });

  let body: ReactNode;
  if (queries.isPending) body = <Loading text="Loading APIs…" />;
  else if (queries.isError) body = <div className="hint">{queries.error.message}</div>;
  else if (!rows.length)
    body = (
      <div className="empty">
        <strong>No APIs yet</strong>
        <span>Save a query in API Designer, and it is listed here.</span>
      </div>
    );
  else
    body = (
      <>
        <div className="cat-scroll">
          <table className="grid cat-table">
            <thead>
              <tr>
                {columns.map((c) => (
                  <SortHeader key={c.key} controls={table} column={c} />
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((r) => (
                <tr key={r.name}>
                  {columns.map((c) => (
                    <td key={c.key} className={c.className}>
                      {c.cell(r)}
                    </td>
                  ))}
                </tr>
              ))}
              {!table.rows.length && <NoMatches controls={table} span={columns.length} />}
            </tbody>
            {table.rows.length > 0 && (
              <tfoot>
                <tr>
                  {columns.map((c) => (
                    <td key={c.key} className={c.className}>
                      {c.foot?.(table.rows)}
                    </td>
                  ))}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
        <p className="cat-count">
          {table.rows.length === rows.length
            ? `${rows.length} ${rows.length === 1 ? 'API' : 'APIs'}`
            : `${table.rows.length} of ${rows.length} APIs`}
        </p>
      </>
    );

  return (
    <>
      <PageTitle tab>API Catalog</PageTitle>
      <div className="cat-toolbar">
        <TableFilter controls={table} id="catalog-filter" placeholder="Search APIs…" label="Search APIs" />
        <span className="spacer" />
        <PopoverButton
          label="Columns"
          className="btn"
          button={
            <>
              Columns <span className="dim">{columns.length}</span>
            </>
          }
        >
          <fieldset className="cat-columns">
            <legend>Columns shown</legend>
            {COLUMNS.map((c) => (
              <label key={c.key}>
                <input
                  type="checkbox"
                  checked={!hidden.has(c.key)}
                  disabled={c.key === 'name'}
                  onChange={() => toggleColumn(c.key)}
                />
                {c.label}
              </label>
            ))}
          </fieldset>
        </PopoverButton>
        <button
          type="button"
          className="btn"
          disabled={!table.rows.length}
          onClick={() => downloadCsv(columns, table.rows)}
          title="The APIs shown, with the columns shown"
        >
          Download CSV
        </button>
        <button
          type="button"
          className="btn"
          disabled={!table.rows.length}
          onClick={() => downloadJson(columns, table.rows)}
          title="The APIs shown, with the columns shown - lists, numbers and true/false as they are"
        >
          Download JSON
        </button>
      </div>
      <ShowFlow.Provider value={setFlowOf}>{body}</ShowFlow.Provider>
      {flowOf !== null && <FlowPopup name={flowOf} onClose={closeFlow} />}
    </>
  );
}
