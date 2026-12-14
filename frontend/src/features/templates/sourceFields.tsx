import { useState } from 'react';

import {
  MAX_JOINS,
  joinCandidates,
  manualJoin,
  primaryKey,
  tableLabel,
  type Join,
  type Source,
  type SourceColumn,
  type Table,
} from './templates';

// What a query reads, picked rather than written - shared by the API templates (UseTemplatePage) and the API
// Designer's Build: the tables joined to the source, by a foreign key or by hand, and its columns as checkboxes,
// grouped by table once there are joins.

/** Columns to tick, by table once there are joins: `from` (the source's, unless said) - ids in `picked`. */
export function ColumnBoxes({
  name,
  src,
  picked,
  onPick,
  from = src.columns,
}: {
  name: string;
  src: Source;
  picked: string[];
  onPick: (next: string[]) => void;
  from?: SourceColumn[];
}) {
  const joined = src.joins.length > 0;
  const named = (col: SourceColumn) => (joined ? `${col.alias}.${col.name}` : col.name);
  const toggle = (id: string) =>
    onPick(picked.includes(id) ? picked.filter((n) => n !== id) : [...picked, id]);
  const box = (col: SourceColumn) => (
    <label key={col.id}>
      <input
        type="checkbox"
        aria-label={named(col)}
        checked={picked.includes(col.id)}
        onChange={() => toggle(col.id)}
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
  const groups = [src.baseAlias, ...src.joins.map((j) => j.alias)]
    .map((alias) => ({ alias, cols: from.filter((col) => col.alias === alias) }))
    .filter((g) => g.cols.length);
  return (
    <fieldset className="tp-grouped" aria-label={name}>
      {groups.map((g) => (
        <div key={g.alias} className="tp-group">
          <div className="tp-group-head mono">
            {g.alias === src.baseAlias ? tableLabel(src.base) : `${g.alias} (joined)`}
          </div>
          <div className="tp-columns">{g.cols.map(box)}</div>
        </div>
      ))}
    </fieldset>
  );
}

const joinLabel = (j: Join) => `${j.from}.${j.on.from} = ${j.alias}.${j.on.to}`;

/** The tables joined to the source, and how to add one: those its foreign keys point to, or one picked by hand. */
export function Joins({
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
