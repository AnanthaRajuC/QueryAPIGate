import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';

import { useCan, useConnections, useSettings } from '@/app/data';
import { Loading } from '@/app/feedback';
import { Section } from '@/features/access/newForm';
import type { QueryStarter } from '@/features/repository/forms';
import { PageTitle } from '@/components/PageTitle';
import { useSchema } from '@/components/SchemaBrowser';

import { MiniFlow } from './TemplatesPage';
import {
  MAX_JOINS,
  addJoin,
  initialChoices,
  isDate,
  isNumber,
  isWhole,
  joinCandidates,
  makeSource,
  manualJoin,
  primaryKey,
  rememberTemplate,
  removeJoin,
  tableLabel,
  templateById,
  type Ask,
  type Choices,
  type Join,
  type Need,
  type Source,
  type SourceColumn,
  type Table,
  type Template,
} from './templates';

// Use a template (/templates/<id>): where it reads, then the template's few choices; beside them, the SQL and
// parameters they make. Nothing is saved here: "Open in New API" fills in New API, which saves as usual.

/** Connections a template can build SQL for: every kind but MongoDB. */
const SQL_KINDS = (db: string | undefined) => db !== 'mongo';

export function UseTemplatePage() {
  const { id } = useParams();
  const template = templateById(id);
  const connections = useConnections();
  const [params, setParams] = useSearchParams();

  if (!template)
    return (
      <div className="empty">
        <strong>No template “{id}”</strong>
        <Link className="btn sm" to="/templates">
          All templates
        </Link>
      </div>
    );

  const usable = (connections.data ?? []).filter((c) => SQL_KINDS(c.db));
  const connection = params.get('connection') ?? usable.find((c) => c.active)?.name ?? usable[0]?.name ?? '';
  const choose = (next: Record<string, string>) =>
    setParams({ ...Object.fromEntries(params), ...next }, { replace: true });

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <Link to="/templates" className="sub">
            ← All templates
          </Link>
          <PageTitle>{template.name}</PageTitle>
          <span className="sub">{template.line}</span>
        </div>
      </div>
      {connections.isPending ? (
        <Loading />
      ) : usable.length ? (
        <Builder
          key={connection}
          template={template}
          connection={connection}
          connections={usable.map((c) => ({ name: c.name, db: c.db, active: c.active }))}
          table={params.get('table') ?? ''}
          choose={choose}
        />
      ) : (
        <div className="empty">
          <strong>No SQL connection yet</strong>
          <span>A template reads a table: connect a database first.</span>
          <Link className="btn primary" to="/integrations/data">
            Connect a data source
          </Link>
        </div>
      )}
    </>
  );
}

function Builder({
  template,
  connection,
  connections,
  table: asked,
  choose,
}: {
  template: Template;
  connection: string;
  connections: { name: string; db?: string; active?: boolean }[];
  table: string;
  choose: (next: Record<string, string>) => void;
}) {
  const schema = useSchema(connection || undefined);
  const dialect = connections.find((c) => c.name === connection)?.db;
  const tables = (schema.data?.tables ?? []) as Table[];
  const label = tableLabel;
  const table = tables.find((t) => label(t) === asked) ?? tables[0];

  const top = (
    <>
      <div className="grid2">
        <div className="field">
          <label htmlFor="tp-connection">Connection</label>
          <select
            id="tp-connection"
            value={connection}
            onChange={(e) => choose({ connection: e.target.value, table: '' })}
          >
            {connections.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
                {c.db ? ` · ${c.db}` : ''}
                {c.active === false ? ' (inactive)' : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="tp-table">Table</label>
          <select
            id="tp-table"
            value={table ? label(table) : ''}
            disabled={!tables.length}
            onChange={(e) => choose({ table: e.target.value })}
          >
            {tables.map((t) => (
              <option key={label(t)} value={label(t)}>
                {label(t)}
              </option>
            ))}
          </select>
        </div>
      </div>
      {schema.isPending ? (
        <Loading text="Reading its tables…" />
      ) : schema.isError ? (
        <p className="hint">Couldn’t read its tables: {(schema.error as Error).message}</p>
      ) : !tables.length ? (
        <p className="hint">This connection has no tables to read.</p>
      ) : null}
    </>
  );
  return table ? (
    <Choose
      key={`${connection}/${label(table)}`}
      template={template}
      connection={connection}
      dialect={dialect}
      table={table}
      tables={tables}
      top={top}
    />
  ) : (
    <div className="newkey tp-use">
      <div className="newkey-main">
        <WhereSection template={template}>{top}</WhereSection>
      </div>
    </div>
  );
}

function WhereSection({ template, children }: { template: Template; children: ReactNode }) {
  return (
    <Section
      title="1 · Where it reads"
      sub={
        template.joins
          ? 'The connection and table the API runs on, and the tables related to it.'
          : 'The connection and table the API runs on.'
      }
    >
      {children}
    </Section>
  );
}

const joinLabel = (j: Join) => `${j.from}.${j.on.from} = ${j.alias}.${j.on.to}`;

/** The tables joined to the source, and how to add one: those its foreign keys point to, or one picked by hand. */
function Joins({
  src,
  tables,
  onAdd,
  onRemove,
  onLeft,
}: {
  src: Source;
  tables: Table[];
  onAdd: (join: Join) => void;
  onRemove: (alias: string) => void;
  onLeft: (alias: string, left: boolean) => void;
}) {
  const [byHand, setByHand] = useState(false);
  const candidates = joinCandidates(src, tables);
  const full = src.joins.length >= MAX_JOINS;
  return (
    <div className="tp-joins">
      {src.joins.length > 0 && (
        <ul aria-label="Joined tables">
          {src.joins.map((j) => (
            <li key={j.alias}>
              <span className="mono">
                {j.left ? 'LEFT JOIN' : 'JOIN'} {tableLabel(j.table)}
                {j.alias !== j.table.name ? ` ${j.alias}` : ''}
              </span>
              <span className="dim mono">on {joinLabel(j)}</span>
              {!j.checked && <span className="tag">by hand</span>}
              <label className="switch">
                <input type="checkbox" checked={j.left} onChange={(e) => onLeft(j.alias, e.target.checked)} />
                Keep rows with no match
              </label>
              <button
                type="button"
                className="btn-text danger"
                aria-label={`Remove join: ${j.alias}`}
                onClick={() => onRemove(j.alias)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {full ? (
        <p className="hint">{MAX_JOINS + 1} tables at most: remove one to join another.</p>
      ) : (
        <div className="tp-addjoin">
          <select
            aria-label="Add a related table"
            value=""
            disabled={!candidates.length}
            onChange={(e) => {
              const join = candidates[Number(e.target.value)];
              if (join) onAdd(join);
            }}
          >
            <option value="">
              {candidates.length ? '+ Add a related table…' : 'No foreign keys to follow from here'}
            </option>
            {candidates.map((j, i) => (
              <option key={j.alias + joinLabel(j)} value={i}>
                {tableLabel(j.table)} · by {j.from}.{j.on.from}
              </option>
            ))}
          </select>
          {!byHand && (
            <button type="button" className="btn-text" onClick={() => setByHand(true)}>
              Join a table by hand…
            </button>
          )}
        </div>
      )}
      {byHand && !full && (
        <ManualJoin
          src={src}
          tables={tables}
          onAdd={(join) => {
            onAdd(join);
            setByHand(false);
          }}
          onCancel={() => setByHand(false)}
        />
      )}
      {src.joins.length > 0 && (
        <p className="hint">
          A related table adds its columns to each row: following a foreign key, each row has one match, so
          the row count stays the same.
        </p>
      )}
    </div>
  );
}

/** A join the database doesn't declare: a column of the source equals one of another table. */
function ManualJoin({
  src,
  tables,
  onAdd,
  onCancel,
}: {
  src: Source;
  tables: Table[];
  onAdd: (join: Join) => void;
  onCancel: () => void;
}) {
  const [tableName, setTableName] = useState(tableLabel(tables[0]!));
  const table = tables.find((t) => tableLabel(t) === tableName) ?? tables[0]!;
  const [fromId, setFromId] = useState(src.columns[0]?.id ?? '');
  const from = src.columns.find((c) => c.id === fromId);
  // what it most likely joins to: a column of the same name, else the table's primary key
  const guess = (t: Table) =>
    t.columns.find((c) => c.name === from?.name)?.name ?? primaryKey(t)[0] ?? t.columns[0]?.name ?? '';
  const [to, setTo] = useState<string | null>(null);
  const toColumn = to ?? guess(table);
  const [left, setLeft] = useState(false);
  return (
    <fieldset className="tp-manual" aria-label="Join by hand">
      <div className="tp-manual-row">
        <span>Join</span>
        <select
          aria-label="Table to join"
          value={tableName}
          onChange={(e) => {
            setTableName(e.target.value);
            setTo(null);
          }}
        >
          {tables.map((t) => (
            <option key={tableLabel(t)} value={tableLabel(t)}>
              {tableLabel(t)}
            </option>
          ))}
        </select>
        <span>where</span>
        <select
          aria-label="Column of this query"
          value={fromId}
          onChange={(e) => {
            setFromId(e.target.value);
            setTo(null);
          }}
        >
          {src.columns.map((c) => (
            <option key={c.id} value={c.id}>
              {c.alias}.{c.name}
            </option>
          ))}
        </select>
        <span>equals</span>
        <select
          aria-label="Column of the joined table"
          value={toColumn}
          onChange={(e) => setTo(e.target.value)}
        >
          {table.columns.map((c) => (
            <option key={c.name} value={c.name}>
              {table.name}.{c.name}
            </option>
          ))}
        </select>
      </div>
      <div className="tp-manual-row">
        <label className="switch">
          <input type="checkbox" checked={left} onChange={(e) => setLeft(e.target.checked)} />
          Keep rows with no match
        </label>
        <span className="spacer" />
        <button type="button" className="btn ghost sm" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="btn sm"
          disabled={!fromId || !toColumn}
          onClick={() => onAdd(manualJoin(src, table, fromId, toColumn, left))}
        >
          Add join
        </button>
      </div>
      <p className="hint">
        Not checked against a key: join on the other table’s primary key, or each match repeats the row.
      </p>
    </fieldset>
  );
}

const SUBS: Record<Ask, [string, string]> = {
  key: ['What a caller gives', 'The column a row is looked up by.'],
  filters: ['What a caller may filter on', 'Each is an optional parameter: left out, it filters nothing.'],
  columns: ['What it answers', 'The columns in its result.'],
  order: ['Order', 'How its rows are ordered, and paged with a cursor.'],
  measure: ['The number', 'What it counts or totals.'],
  date: ['Per day of', 'The date or timestamp the rows are counted by.'],
  since: [
    'Only what changed',
    'A column that says when a row last changed: each run can take only the newer ones.',
  ],
  mask: ['Masked for the partner', 'Shown as ***: personal data stays in the database.'],
  sequence: ['What grows with each event', 'A whole number each new event gets more of, such as its id.'],
  entity: ['Whose event it is', 'The column that says which thing an event is about: an order, a user.'],
  group: ['Of each kind', 'A total for each value of this column, or one for every event together.'],
  bucket: ['Per', 'The hour or the day each event is counted in.'],
  notify: ['Then a webhook', 'Once the API is saved, New webhook opens filled in.'],
};

function Choose({
  template,
  connection,
  dialect,
  table,
  tables,
  top,
}: {
  template: Template;
  connection: string;
  dialect: string | undefined;
  table: Table;
  tables: Table[];
  top: ReactNode;
}) {
  const navigate = useNavigate();
  const [c, setC] = useState<Choices>(() => initialChoices(template, table));
  const set = (next: Partial<Choices>) => setC((prev) => ({ ...prev, ...next }));
  const toggle = (list: string[], name: string) =>
    list.includes(name) ? list.filter((n) => n !== name) : [...list, name];
  const pk = primaryKey(table);
  const src = makeSource(dialect, table, c.joins);
  const joined = c.joins.length > 0;
  const problem =
    template.problem?.(table, c) ?? (c.columns.length ? undefined : 'Pick at least one column.');
  const built = problem ? null : template.build(dialect, table, c);
  const sub = (ask: Ask) => template.labels?.[ask] ?? SUBS[ask];

  /** A column as a select shows it: by its table when there are joins. */
  const named = (col: SourceColumn) => (joined ? `${col.alias}.${col.name}` : col.name);
  const columnBoxes = (
    name: string,
    picked: string[],
    onPick: (next: string[]) => void,
    from = src.columns,
  ) => {
    const box = (col: SourceColumn) => (
      <label key={col.id}>
        <input
          type="checkbox"
          aria-label={named(col)}
          checked={picked.includes(col.id)}
          onChange={() => onPick(toggle(picked, col.id))}
        />
        <span className="mono">{col.name}</span>
        <span className="dim">{col.type ?? ''}</span>
        {col.out !== col.name && <span className="dim mono">as {col.out}</span>}
        {col.primary_key && col.alias === src.baseAlias && <span className="tag">key</span>}
      </label>
    );
    if (!joined)
      return (
        <fieldset className="tp-columns" aria-label={name}>
          {from.map(box)}
        </fieldset>
      );
    const groups = [src.baseAlias, ...c.joins.map((j) => j.alias)]
      .map((alias) => ({ alias, cols: from.filter((col) => col.alias === alias) }))
      .filter((g) => g.cols.length);
    return (
      <fieldset className="tp-grouped" aria-label={name}>
        {groups.map((g) => (
          <div key={g.alias} className="tp-group">
            <div className="tp-group-head mono">
              {g.alias === src.baseAlias ? tableLabel(table) : `${g.alias} (joined)`}
            </div>
            <div className="tp-columns">{g.cols.map(box)}</div>
          </div>
        ))}
      </fieldset>
    );
  };

  const field = (ask: Ask): ReactNode => {
    switch (ask) {
      case 'columns':
        return columnBoxes('Columns', c.columns, (columns) => set({ columns }));
      case 'filters':
        return columnBoxes('Filters', c.filters, (filters) => set({ filters }));
      case 'mask':
        return columnBoxes(
          'Masked columns',
          c.masked,
          (masked) => set({ masked }),
          src.columns.filter((col) => c.columns.includes(col.id)),
        );
      case 'key':
        return (
          <select aria-label={sub(ask)[0]} value={c.key} onChange={(e) => set({ key: e.target.value })}>
            {src.columns.map((col) => (
              <option key={col.id} value={col.id}>
                {named(col)}
                {col.primary_key && col.alias === src.baseAlias ? ' (primary key)' : ''}
              </option>
            ))}
          </select>
        );
      case 'order':
        return (
          <div className="grid2">
            <select aria-label="Order by" value={c.order} onChange={(e) => set({ order: e.target.value })}>
              {pk.length > 0 && <option value="">{`Primary key (${pk.join(', ')})`}</option>}
              {src.columns
                .filter((col) => !(pk.length === 1 && col.primary_key && col.alias === src.baseAlias))
                .map((col) => (
                  <option key={col.id} value={col.id}>
                    {named(col)}
                  </option>
                ))}
            </select>
            <label className="switch">
              <input
                type="checkbox"
                checked={c.descending}
                disabled={!c.order}
                onChange={(e) => set({ descending: e.target.checked })}
              />
              Newest or largest first
            </label>
          </div>
        );
      case 'measure':
        return (
          <select aria-label="Measure" value={c.measure} onChange={(e) => set({ measure: e.target.value })}>
            <option value="">Count of rows</option>
            {src.columns.filter(isNumber).flatMap((col) => [
              <option key={'sum' + col.id} value={`sum:${col.id}`}>
                Total of {named(col)}
              </option>,
              <option key={'avg' + col.id} value={`avg:${col.id}`}>
                Average of {named(col)}
              </option>,
            ])}
          </select>
        );
      case 'date':
      case 'since':
        return (
          <select aria-label={sub(ask)[0]} value={c.date} onChange={(e) => set({ date: e.target.value })}>
            <option value="">{ask === 'since' ? 'Every row, every run' : 'Pick a column'}</option>
            {src.columns.filter(isDate).map((col) => (
              <option key={col.id} value={col.id}>
                {named(col)}
              </option>
            ))}
          </select>
        );
      case 'sequence':
        return (
          <select
            aria-label={sub(ask)[0]}
            value={c.sequence}
            onChange={(e) => set({ sequence: e.target.value })}
          >
            <option value="">Pick a column</option>
            {src.columns
              .filter((col) => col.alias === src.baseAlias && isWhole(col))
              .map((col) => (
                <option key={col.id} value={col.id}>
                  {named(col)}
                  {col.primary_key ? ' (primary key)' : ''}
                </option>
              ))}
          </select>
        );
      case 'entity':
        return (
          <select aria-label={sub(ask)[0]} value={c.entity} onChange={(e) => set({ entity: e.target.value })}>
            <option value="">Pick a column</option>
            {src.columns.map((col) => (
              <option key={col.id} value={col.id}>
                {named(col)}
              </option>
            ))}
          </select>
        );
      case 'group':
        return (
          <select aria-label={sub(ask)[0]} value={c.group} onChange={(e) => set({ group: e.target.value })}>
            <option value="">Every event together</option>
            {src.columns
              .filter((col) => !isDate(col) && col.id !== c.date)
              .map((col) => (
                <option key={col.id} value={col.id}>
                  {named(col)}
                </option>
              ))}
          </select>
        );
      case 'bucket':
        return (
          <div className="seg tp-bucket" role="radiogroup" aria-label={sub(ask)[0]}>
            {(['hour', 'day'] as const).map((b) => (
              <button
                key={b}
                type="button"
                role="radio"
                aria-checked={c.bucket === b}
                className={c.bucket === b ? 'on' : undefined}
                onClick={() => set({ bucket: b })}
              >
                {b === 'hour' ? 'Hour' : 'Day'}
              </button>
            ))}
          </div>
        );
      case 'notify':
        return (
          <label className="switch">
            <input type="checkbox" checked={c.notify} onChange={(e) => set({ notify: e.target.checked })} />
            Make a webhook once it’s saved
          </label>
        );
    }
  };

  const open = () => {
    if (!built) return;
    rememberTemplate(template.id);
    const starter: QueryStarter = {
      connection,
      sql: built.sql,
      parameters: built.parameters,
      mask: built.mask,
      name: built.name,
      description: built.description,
      tags: built.tags,
      keyset: built.keyset,
      collection: built.collection,
      extra: built.extra,
      webhook: built.webhook,
      notes: [`From the ${template.name} template.`, ...built.notes],
      back: `/templates/${template.id}`,
      backLabel: template.name,
    };
    navigate('/queries/new/api', { state: { starter } });
  };

  const params = Object.entries(built?.parameters ?? {});
  const needs = template.needs?.(c) ?? [];
  return (
    <div className="newkey tp-use">
      <div className="newkey-main">
        <WhereSection template={template}>
          {top}
          {template.joins && (
            <Joins
              src={src}
              tables={tables}
              onAdd={(join) => setC((prev) => addJoin(table, prev, join))}
              onRemove={(alias) => setC((prev) => removeJoin(table, prev, alias))}
              onLeft={(alias, left) =>
                setC((prev) => ({
                  ...prev,
                  joins: prev.joins.map((j) => (j.alias === alias ? { ...j, left } : j)),
                }))
              }
            />
          )}
        </WhereSection>
        {template.asks.map((ask, i) => (
          <Section key={ask} title={`${i + 2} · ${sub(ask)[0]}`} sub={sub(ask)[1]}>
            {field(ask)}
          </Section>
        ))}
      </div>
      <aside className="panel newkey-side tp-side" aria-label="What it makes">
        <div className="panel-bar">
          <h2>SQL</h2>
          {built && <span className="mono dim">{built.name}</span>}
        </div>
        <MiniFlow steps={template.flow} />
        {built ? (
          <>
            <pre className="tp-sql" aria-label="SQL">
              {built.sql}
            </pre>
            <p className="hint">
              Values stay <span className="mono">:name</span> parameters, bound by the database - never
              written into the SQL.
            </p>
            <h3>Parameters</h3>
            {params.length ? (
              <dl className="tp-params">
                {params.map(([name, rule]) => (
                  <div key={name}>
                    <dt className="mono">{name}</dt>
                    <dd>
                      {rule.type}
                      {rule.required === false ? ', optional' : ', required'}
                      {rule.pattern ? `, ${rule.pattern}` : ''}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="hint">None.</p>
            )}
            <dl className="tp-params">
              {built.keyset && (
                <div>
                  <dt>Cursor</dt>
                  <dd className="mono">{built.keyset.join(', ')}</dd>
                </div>
              )}
              {built.extra.cache_ttl ? (
                <div>
                  <dt>Cache</dt>
                  <dd>{built.extra.cache_ttl} s</dd>
                </div>
              ) : null}
              {built.extra.rate_limit && (
                <div>
                  <dt>Rate limit</dt>
                  <dd>{built.extra.rate_limit}</dd>
                </div>
              )}
              {built.mask?.length ? (
                <div>
                  <dt>Masked</dt>
                  <dd className="mono">{built.mask.map((m) => m.column).join(', ')}</dd>
                </div>
              ) : null}
              {c.joins.length > 0 && (
                <div>
                  <dt>Joins</dt>
                  <dd className="mono">{c.joins.map((j) => j.table.name).join(', ')}</dd>
                </div>
              )}
              {built.collection && (
                <div>
                  <dt>Collection</dt>
                  <dd className="mono">{built.collection}</dd>
                </div>
              )}
              {built.webhook && (
                <div>
                  <dt>Webhook</dt>
                  <dd className="mono">{built.webhook.types.join(', ')}</dd>
                </div>
              )}
            </dl>
            {needs.length > 0 && (
              <>
                <h3>Needs on the server</h3>
                <Needs needs={needs} />
              </>
            )}
            {built.notes.length > 0 && (
              <ul className="tp-notes">
                {built.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <p className="tp-problem" role="status">
            {problem}
          </p>
        )}
        <p className="hint">Nothing is saved yet: New API opens with this filled in.</p>
        <div className="newkey-actions">
          <Link to="/templates" className="btn ghost">
            Cancel
          </Link>
          <button type="button" className="btn primary" disabled={!built} onClick={open}>
            Open in New API →
          </button>
        </div>
      </aside>
    </div>
  );
}

/** The server settings a template's API needs on - each said to be off when this server's settings say so. */
function Needs({ needs }: { needs: Need[] }) {
  const can = useCan();
  const settings = useSettings();
  const rows = can('settings.read') ? (settings.data ?? []).flatMap((section) => section.rows) : [];
  return (
    <ul className="tp-needs">
      {needs.map((n) => {
        const off = rows.find((r) => r.env === n.env)?.value === 'off';
        return (
          <li key={n.env}>
            <span className="mono">{n.env}</span>{' '}
            <span className={off ? 'tp-off' : 'dim'}>
              {n.what}
              {off ? ': off on this server' : ''}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
