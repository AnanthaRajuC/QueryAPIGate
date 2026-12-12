import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';

import { useConnections } from '@/app/data';
import { Loading } from '@/app/feedback';
import { Section } from '@/features/access/newForm';
import type { QueryStarter } from '@/features/repository/forms';
import { PageTitle } from '@/components/PageTitle';
import { useSchema } from '@/components/SchemaBrowser';

import { MiniFlow } from './TemplatesPage';
import {
  initialChoices,
  isDate,
  isNumber,
  primaryKey,
  rememberTemplate,
  tableLabel,
  templateById,
  type Ask,
  type Choices,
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

  const where = (
    <Section title="1 · Where it reads" sub="The connection and table the API runs on.">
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
    </Section>
  );
  return table ? (
    <Choose
      key={`${connection}/${label(table)}`}
      template={template}
      connection={connection}
      dialect={dialect}
      table={table}
      where={where}
    />
  ) : (
    <div className="newkey tp-use">
      <div className="newkey-main">{where}</div>
    </div>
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
};

function Choose({
  template,
  connection,
  dialect,
  table,
  where,
}: {
  template: Template;
  connection: string;
  dialect: string | undefined;
  table: Table;
  where: ReactNode;
}) {
  const navigate = useNavigate();
  const [c, setC] = useState<Choices>(() => initialChoices(template, table));
  const set = (next: Partial<Choices>) => setC((prev) => ({ ...prev, ...next }));
  const toggle = (list: string[], name: string) =>
    list.includes(name) ? list.filter((n) => n !== name) : [...list, name];
  const pk = primaryKey(table);
  const problem =
    template.problem?.(table, c) ?? (c.columns.length ? undefined : 'Pick at least one column.');
  const built = problem ? null : template.build(dialect, table, c);

  const columnBoxes = (
    name: string,
    picked: string[],
    onPick: (next: string[]) => void,
    from = table.columns,
  ) => (
    <fieldset className="tp-columns" aria-label={name}>
      {from.map((col) => (
        <label key={col.name}>
          <input
            type="checkbox"
            checked={picked.includes(col.name)}
            onChange={() => onPick(toggle(picked, col.name))}
          />
          <span className="mono">{col.name}</span>
          <span className="dim">{col.type ?? ''}</span>
          {col.primary_key && <span className="tag">key</span>}
        </label>
      ))}
    </fieldset>
  );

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
          table.columns.filter((col) => c.columns.includes(col.name)),
        );
      case 'key':
        return (
          <select aria-label="Key column" value={c.key} onChange={(e) => set({ key: e.target.value })}>
            {table.columns.map((col) => (
              <option key={col.name} value={col.name}>
                {col.name}
                {col.primary_key ? ' (primary key)' : ''}
              </option>
            ))}
          </select>
        );
      case 'order':
        return (
          <div className="grid2">
            <select aria-label="Order by" value={c.order} onChange={(e) => set({ order: e.target.value })}>
              {pk.length > 0 && <option value="">{`Primary key (${pk.join(', ')})`}</option>}
              {table.columns
                .filter((col) => !(pk.length === 1 && col.primary_key))
                .map((col) => (
                  <option key={col.name} value={col.name}>
                    {col.name}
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
            {table.columns.filter(isNumber).flatMap((col) => [
              <option key={'sum' + col.name} value={`sum:${col.name}`}>
                Total of {col.name}
              </option>,
              <option key={'avg' + col.name} value={`avg:${col.name}`}>
                Average of {col.name}
              </option>,
            ])}
          </select>
        );
      case 'date':
      case 'since':
        return (
          <select aria-label={SUBS[ask][0]} value={c.date} onChange={(e) => set({ date: e.target.value })}>
            <option value="">{ask === 'since' ? 'Every row, every run' : 'Pick a column'}</option>
            {table.columns.filter(isDate).map((col) => (
              <option key={col.name} value={col.name}>
                {col.name}
              </option>
            ))}
          </select>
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
      notes: [`From the ${template.name} template.`, ...built.notes],
      back: `/templates/${template.id}`,
      backLabel: template.name,
    };
    navigate('/queries/new/api', { state: { starter } });
  };

  const params = Object.entries(built?.parameters ?? {});
  return (
    <div className="newkey tp-use">
      <div className="newkey-main">
        {where}
        {template.asks.map((ask, i) => (
          <Section key={ask} title={`${i + 2} · ${SUBS[ask][0]}`} sub={SUBS[ask][1]}>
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
              {built.collection && (
                <div>
                  <dt>Collection</dt>
                  <dd className="mono">{built.collection}</dd>
                </div>
              )}
            </dl>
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
