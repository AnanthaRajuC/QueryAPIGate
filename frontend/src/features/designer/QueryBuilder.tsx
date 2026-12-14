import type { ReactNode } from 'react';

import { ColumnBoxes, Joins } from '@/features/templates/sourceFields';
import {
  makeSource,
  paramType,
  tableLabel,
  type SourceColumn,
  type Table,
} from '@/features/templates/templates';

import {
  FNS,
  OPS,
  newBuilder,
  newFilter,
  needsValue,
  totalNames,
  withJoin,
  withoutJoin,
  type BuilderState,
  type Filter,
  type Fn,
  type Op,
  type Sort,
  type Total,
  type ValueFrom,
} from './builder';

// The API Designer's Build (builder.ts): a query from choices, a row each - where it reads, what it answers, which
// rows, in what order, how many. The SQL it makes is shown under it, and run as any other.

const FROM_LABELS: [ValueFrom, string][] = [
  ['required', 'the caller gives'],
  ['optional', 'the caller may give'],
  ['fixed', 'a fixed value'],
];

function Row({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="qb-row" role="group" aria-label={title}>
      <div className="qb-title">{title}</div>
      <div className="qb-body">{children}</div>
    </div>
  );
}

export function QueryBuilder({
  tables,
  dialect,
  value: b,
  onChange,
}: {
  tables: Table[];
  dialect: string | undefined;
  value: BuilderState;
  onChange: (next: BuilderState) => void;
}) {
  const table = tables.find((t) => tableLabel(t) === b.table);
  const set = (patch: Partial<BuilderState>) => onChange({ ...b, ...patch });
  const tablePicker = (
    <select
      aria-label="Table"
      value={table ? b.table : ''}
      onChange={(e) => {
        const next = tables.find((t) => tableLabel(t) === e.target.value);
        if (next) onChange(newBuilder(next));
      }}
    >
      {!table && <option value="">Pick a table</option>}
      {tables.map((t) => (
        <option key={tableLabel(t)} value={tableLabel(t)}>
          {tableLabel(t)}
        </option>
      ))}
    </select>
  );
  if (!table)
    return (
      <div className="qb" role="group" aria-label="Build the query">
        <Row title="From">{tablePicker}</Row>
      </div>
    );

  const src = makeSource(dialect, table, b.joins);
  const joined = b.joins.length > 0;
  const named = (col: SourceColumn) => (joined ? `${col.alias}.${col.name}` : col.name);
  const columnOptions = (cols: SourceColumn[]) =>
    cols.map((col) => (
      <option key={col.id} value={col.id}>
        {named(col)}
      </option>
    ));
  const replace = <T,>(list: T[], i: number, item: T) => list.map((x, k) => (k === i ? item : x));
  const drop = <T,>(list: T[], i: number) => list.filter((_, k) => k !== i);
  const names = totalNames(src, b.totals);
  const isNumeric = (col: SourceColumn) => ['int', 'float'].includes(paramType(col.type));
  /** The column a sum or an average most likely means: a number that isn't a key or an id. */
  const measure = () =>
    src.columns.find((c) => isNumeric(c) && !c.primary_key && !/(^|_)id$/i.test(c.name)) ??
    src.columns.find((c) => isNumeric(c) && !c.primary_key) ??
    src.columns.find(isNumeric);

  const sortable: { id: string; label: string }[] = b.summarize
    ? [
        ...src.columns.filter((c) => b.group.includes(c.id)).map((c) => ({ id: c.id, label: named(c) })),
        ...names.map((name, i) => ({ id: `total:${i}`, label: name })),
      ]
    : src.columns.map((c) => ({ id: c.id, label: named(c) }));

  const filterRow = (f: Filter, i: number) => {
    const put = (patch: Partial<Filter>) => set({ filters: replace(b.filters, i, { ...f, ...patch }) });
    return (
      <li key={i} className="qb-item">
        <select
          aria-label={`Filter ${i + 1}: column`}
          value={f.column}
          onChange={(e) => put({ column: e.target.value })}
        >
          {columnOptions(src.columns)}
        </select>
        <select
          aria-label={`Filter ${i + 1}: comparison`}
          value={f.op}
          onChange={(e) => put({ op: e.target.value as Op })}
        >
          {OPS.map((o) => (
            <option key={o.op} value={o.op}>
              {o.label}
            </option>
          ))}
        </select>
        {needsValue(f.op) && (
          <select
            aria-label={`Filter ${i + 1}: value`}
            value={f.from}
            onChange={(e) => put({ from: e.target.value as ValueFrom })}
          >
            {FROM_LABELS.map(([from, label]) => (
              <option key={from} value={from}>
                {label}
              </option>
            ))}
          </select>
        )}
        {needsValue(f.op) && f.from === 'fixed' && (
          <input
            aria-label={`Filter ${i + 1}: fixed value`}
            value={f.value}
            placeholder="value"
            onChange={(e) => put({ value: e.target.value })}
          />
        )}
        <button
          type="button"
          className="btn-text danger"
          aria-label={`Remove filter ${i + 1}`}
          onClick={() => set({ filters: drop(b.filters, i) })}
        >
          Remove
        </button>
      </li>
    );
  };

  const totalRow = (t: Total, i: number) => {
    const put = (patch: Partial<Total>) => set({ totals: replace(b.totals, i, { ...t, ...patch }) });
    const numeric = t.fn === 'sum' || t.fn === 'avg';
    return (
      <li key={i} className="qb-item">
        <select
          aria-label={`Total ${i + 1}: what`}
          value={t.fn}
          onChange={(e) => {
            const fn = e.target.value as Fn;
            const col = src.columns.find((c) => c.id === t.column);
            // a sum or an average takes a number; a count of rows needs no column
            const column =
              (fn === 'sum' || fn === 'avg') && !(col && isNumeric(col))
                ? (measure()?.id ?? '')
                : fn !== 'count' && !t.column
                  ? (src.columns[0]?.id ?? '')
                  : t.column;
            put({ fn, column });
          }}
        >
          {FNS.map((x) => (
            <option key={x.fn} value={x.fn}>
              {x.label}
            </option>
          ))}
        </select>
        <span className="dim">of</span>
        <select
          aria-label={`Total ${i + 1}: column`}
          value={t.column}
          onChange={(e) => put({ column: e.target.value })}
        >
          {t.fn === 'count' && <option value="">rows</option>}
          {columnOptions(numeric ? src.columns.filter(isNumeric) : src.columns)}
        </select>
        <span className="dim mono">as {names[i]}</span>
        <button
          type="button"
          className="btn-text danger"
          aria-label={`Remove total ${i + 1}`}
          onClick={() => {
            // a sort on a later total moves up with it; one on this total goes
            const order = b.order
              .filter((s) => s.column !== `total:${i}`)
              .map((s) => {
                const n = s.column.startsWith('total:') ? Number(s.column.slice(6)) : -1;
                return n > i ? { ...s, column: `total:${n - 1}` } : s;
              });
            set({ totals: drop(b.totals, i), order });
          }}
        >
          Remove
        </button>
      </li>
    );
  };

  const sortRow = (s: Sort, i: number) => {
    const put = (patch: Partial<Sort>) => set({ order: replace(b.order, i, { ...s, ...patch }) });
    return (
      <li key={i} className="qb-item">
        <select
          aria-label={`Sort ${i + 1}: by`}
          value={s.column}
          onChange={(e) => put({ column: e.target.value })}
        >
          {!sortable.some((x) => x.id === s.column) && <option value={s.column}>(not in the result)</option>}
          {sortable.map((x) => (
            <option key={x.id} value={x.id}>
              {x.label}
            </option>
          ))}
        </select>
        <select
          aria-label={`Sort ${i + 1}: direction`}
          value={s.descending ? 'desc' : 'asc'}
          onChange={(e) => put({ descending: e.target.value === 'desc' })}
        >
          <option value="asc">smallest first</option>
          <option value="desc">largest first</option>
        </select>
        <button
          type="button"
          className="btn-text danger"
          aria-label={`Remove sort ${i + 1}`}
          onClick={() => set({ order: drop(b.order, i) })}
        >
          Remove
        </button>
      </li>
    );
  };

  return (
    <div className="qb" role="group" aria-label="Build the query">
      <Row title="From">
        {tablePicker}
        <Joins
          src={src}
          tables={tables}
          onAdd={(join) => onChange(withJoin(table, b, join))}
          onRemove={(alias) => onChange(withoutJoin(b, alias))}
          onLeft={(alias, left) =>
            set({ joins: b.joins.map((j) => (j.alias === alias ? { ...j, left } : j)) })
          }
        />
      </Row>
      <Row title="Show">
        <div className="seg qb-seg" role="radiogroup" aria-label="Rows or totals">
          {[
            [false, 'Rows'],
            [true, 'Totals'],
          ].map(([summarize, label]) => (
            <button
              key={String(label)}
              type="button"
              role="radio"
              aria-checked={b.summarize === summarize}
              className={b.summarize === summarize ? 'on' : undefined}
              onClick={() => set({ summarize: summarize as boolean, order: [] })}
            >
              {label}
            </button>
          ))}
        </div>
        {b.summarize ? (
          <>
            <div className="hint">Grouped by - a total for each value, or one for every row:</div>
            <ColumnBoxes name="Group by" src={src} picked={b.group} onPick={(group) => set({ group })} />
            <ul className="qb-list" aria-label="Totals">
              {b.totals.map(totalRow)}
            </ul>
            <button
              type="button"
              className="btn-text"
              onClick={() => set({ totals: [...b.totals, { fn: 'count', column: '' }] })}
            >
              + Add a total
            </button>
          </>
        ) : (
          <ColumnBoxes name="Columns" src={src} picked={b.columns} onPick={(columns) => set({ columns })} />
        )}
      </Row>
      <Row title="Filters">
        {b.filters.length > 0 && (
          <ul className="qb-list" aria-label="Filters in use">
            {b.filters.map(filterRow)}
          </ul>
        )}
        <select
          aria-label="Add a filter"
          value=""
          onChange={(e) => {
            const col = src.columns.find((c) => c.id === e.target.value);
            if (col) set({ filters: [...b.filters, newFilter(col)] });
          }}
        >
          <option value="">+ Filter on a column…</option>
          {columnOptions(src.columns)}
        </select>
        {b.filters.some((f) => needsValue(f.op) && f.from !== 'fixed') && (
          <div className="hint">
            What a caller gives is a <span className="mono">:name</span> parameter, bound by the database -
            never written into the SQL. One they may leave out filters nothing.
          </div>
        )}
      </Row>
      <Row title="Order">
        {b.order.length > 0 && (
          <ul className="qb-list" aria-label="Sort order">
            {b.order.map(sortRow)}
          </ul>
        )}
        <select
          aria-label="Add a sort"
          value=""
          disabled={!sortable.length}
          onChange={(e) => {
            if (e.target.value) set({ order: [...b.order, { column: e.target.value, descending: false }] });
          }}
        >
          <option value="">{sortable.length ? '+ Sort by…' : 'Nothing to sort by yet'}</option>
          {sortable.map((x) => (
            <option key={x.id} value={x.id}>
              {x.label}
            </option>
          ))}
        </select>
      </Row>
      <Row title="Limit">
        <input
          aria-label="Rows at most"
          className="qb-limit"
          inputMode="numeric"
          placeholder="No limit"
          value={b.limit}
          onChange={(e) => set({ limit: e.target.value })}
        />
        <span className="hint">rows at most - a run here and a saved API still page what it answers.</span>
      </Row>
    </div>
  );
}
