import type { QueryVersionInput } from '@/features/repository/api';
import type { QueryStep } from '@/features/repository/stepsModel';
import type { MaskRule } from '@/features/access/maskRules';

// API templates: common shapes of a saved query, each built from a connection's table and a few choices, then opened
// in New API to review and save - nothing is saved here. All of them use what a saved query can do today: optional
// filters are `(:p IS NULL OR col = :p)`, as the example APIs write them (ADR 0039 would give each its own SQL).
// Most can join related tables too: those the chosen table's foreign keys point to, so each row gains its parent's
// columns and the row count never changes - or one picked by hand, said to be unchecked.
// The Events ones read a table of events - a feed, a timeline, counts, each thing's latest - or set up the server's
// own: an async job or a live query, and a webhook New webhook opens filled in once the API is saved.
// The Insert ones write: a row and the id it was given, a record and its children in one transaction, many rows at
// once - each as steps (ADR 0040), which give a new row's id back however the database does.
// The example scenarios (EXAMPLE_SCENARIOS) are whole setups on the sample database, loaded by the server.

export type Category = 'read' | 'insert' | 'events' | 'agents' | 'delivery';

export const CATEGORIES: { id: Category; label: string }[] = [
  { id: 'read', label: 'Read' },
  { id: 'insert', label: 'Insert' },
  { id: 'events', label: 'Events' },
  { id: 'agents', label: 'For agents' },
  { id: 'delivery', label: 'Delivery' },
];

export interface Column {
  name: string;
  type?: string | null;
  nullable?: boolean;
  primary_key?: boolean;
  /** The table and column this one refers to, as the schema API reports it. */
  foreign_key?: { table?: unknown; column?: unknown } | null;
  description?: string;
}

export interface Table {
  name: string;
  schema?: string | null;
  description?: string;
  columns: Column[];
}

/** A table joined to the source: to `from` (the base's alias, or an earlier join's) on from.column = alias.column. */
export interface Join {
  alias: string;
  table: Table;
  from: string;
  on: { from: string; to: string };
  /** LEFT JOIN: keep rows with no match - a nullable key's. */
  left: boolean;
  /** Follows a foreign key; false when picked by hand. */
  checked: boolean;
}

/** A column of the source as the SQL uses it: `id` is what choices hold (the base's columns by name, a joined table's
 * as alias.name), `out` its name in the result, `expr` how the SQL reads it. */
export interface SourceColumn extends Column {
  id: string;
  out: string;
  expr: string;
  /** The column a masking rule names: the source table's, so it is traced through the join. */
  maskAs: string;
  alias: string;
  table: Table;
}

export interface Source {
  base: Table;
  baseAlias: string;
  joins: Join[];
  columns: SourceColumn[];
}

/** What the Use screen asks: each template asks some of these. */
export type Ask =
  | 'columns'
  | 'key'
  | 'filters'
  | 'order'
  | 'measure'
  | 'date'
  | 'since'
  | 'mask'
  | 'sequence'
  | 'entity'
  | 'group'
  | 'bucket'
  | 'notify'
  | 'child';

export interface Choices {
  /** Related tables, in the order they were added. */
  joins: Join[];
  /** Result columns, by id, in the source's order. */
  columns: string[];
  /** Lookup: the column a caller gives. */
  key: string;
  /** Columns a caller may filter on, each optional. */
  filters: string[];
  order: string;
  descending: boolean;
  /** '' counts rows; `sum:<id>` or `avg:<id>` totals a column. */
  measure: string;
  /** Time series: the column the rows are bucketed by; Nightly export: '' for every row, or the "changed since" one. */
  date: string;
  masked: string[];
  /** Event feed: the base's column that grows with each new event. */
  sequence: string;
  /** Timeline, latest per entity: the column that says whose event it is. */
  entity: string;
  /** Event counts, async report: '' for one total, or the column each total is for. */
  group: string;
  bucket: 'hour' | 'day';
  /** Async report, live status: make a webhook once it's saved. */
  notify: boolean;
  /** A record and its children: the table whose foreign key points to this one, and the columns each child gives. */
  child: ChildTable | null;
  childColumns: string[];
}

/** A table whose foreign key `column` points to `to` of the table a template writes. */
export interface ChildTable {
  table: Table;
  column: string;
  to: string;
}

/** A webhook to make once the API is saved: New webhook opens with these, only this query's events. */
export interface WebhookStarter {
  types: string[];
  /** After the query's name: `orders_report-finished`. */
  suffix: string;
  description: string;
}

export interface Built {
  name: string;
  description: string;
  /** One statement - or '' when the API is `steps`, run in one transaction (ADR 0040). */
  sql: string;
  steps?: QueryStep[];
  /** The step whose rows a call answers with, when not the last. */
  result?: string;
  parameters: Record<string, ParamRule | ListRule>;
  tags: string[];
  keyset?: string[];
  mask?: MaskRule[];
  collection?: string;
  extra: Pick<QueryVersionInput, 'cache_ttl' | 'rate_limit' | 'columns'>;
  /** What to do after saving, or to check: shown beside Save. */
  notes: string[];
  webhook?: WebhookStarter;
}

/** A server setting a template's API needs on, and what it turns on. */
export interface Need {
  env: string;
  what: string;
}

export interface ParamRule {
  type: 'int' | 'float' | 'str' | 'bool';
  required?: boolean;
  default?: unknown;
  min?: number;
  max?: number;
  pattern?: string;
  description?: string;
}

/** A list of objects (ADR 0040): each item's fields, checked before anything runs - what a for_each step runs for. */
export interface ListRule {
  type: 'list';
  items: Record<string, ParamRule>;
  min_items: number;
  max_items: number;
  required: boolean;
  description: string;
}

export interface Template {
  id: string;
  name: string;
  line: string;
  category: Category;
  chips: string[];
  /** The mini flow on the card: a caller, then what the call goes through. */
  flow: string[];
  asks: Ask[];
  /** Whether related tables may be joined in. */
  joins: boolean;
  /** What a choice is called, where the usual words don't fit this template. */
  labels?: Partial<Record<Ask, [string, string]>>;
  /** The server settings it needs on, for these choices. */
  needs?: (c: Choices) => Need[];
  /** Why these choices can't make an API yet, if they can't - on this connection's kind of database. */
  problem?: (table: Table, c: Choices, dialect?: string) => string | undefined;
  build: (dialect: string | undefined, table: Table, c: Choices) => Built;
}

/** Joined tables at most: four in all keeps a template's SQL readable. */
export const MAX_JOINS = 3;

// ---- SQL pieces ----

const PLAIN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_SCHEMAS = new Set(['public', 'main', 'dbo']);

/** An identifier as the dialect wants it: as it is when it needs no quoting. */
export function ident(dialect: string | undefined, name: string) {
  if (PLAIN.test(name)) return name;
  if (dialect === 'mysql' || dialect === 'clickhouse') return '`' + name.replace(/`/g, '``') + '`';
  return '"' + name.replace(/"/g, '""') + '"';
}

/** A table as a person reads it: with its schema, unless that is the default one. */
export const tableLabel = (table: Table) =>
  table.schema && !DEFAULT_SCHEMAS.has(table.schema) ? `${table.schema}.${table.name}` : table.name;

export function tableRef(dialect: string | undefined, table: Table) {
  const name = ident(dialect, table.name);
  return table.schema && !DEFAULT_SCHEMAS.has(table.schema)
    ? `${ident(dialect, table.schema)}.${name}`
    : name;
}

/** A parameter's name for a column: lowercase letters, digits and "_". */
export function paramName(column: string) {
  const name = column
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return /^[a-z_]/.test(name) ? name : `p_${name || 'value'}`;
}

/** A saved query's name from a table's: what New API's Filename takes. */
const queryName = (table: Table, suffix: string) => `${paramName(table.name)}_${suffix}`;

export function paramType(columnType: string | null | undefined): ParamRule['type'] {
  const t = (columnType ?? '').toLowerCase();
  if (/bool/.test(t)) return 'bool';
  if (/int|serial/.test(t)) return 'int';
  if (/real|float|double|numeric|decimal|money|number/.test(t)) return 'float';
  return 'str';
}

/** A date or timestamp column - by its type, or, where dates are text (SQLite), by a name like rental_date or
 * created_at. */
export function isDate(c: Column) {
  const type = (c.type ?? '').toLowerCase();
  if (/date|time/.test(type)) return !/^time(\s|$|\()/.test(type);
  return (
    (!type || /char|text|string/.test(type)) && /(^|_)(date|day|time|timestamp)$|_(at|on)$/i.test(c.name)
  );
}
export const isNumber = (c: Column) => ['int', 'float'].includes(paramType(c.type)) && !c.primary_key;
/** A whole-number column: what an event feed can count on to grow. */
export const isWhole = (c: Column) => paramType(c.type) === 'int';
const PERSONAL =
  /e-?mail|phone|mobile|first_?name|last_?name|full_?name|address|street|postcode|zip|birth|ssn|passport|iban|card|^ip$|ip_?address/i;
export const isPersonal = (c: Column) => PERSONAL.test(c.name);

export const primaryKey = (table: Table) => table.columns.filter((c) => c.primary_key).map((c) => c.name);

// ---- The source: a table and what is joined to it ----

/** A short name for a table in the SQL, not one already taken. */
function aliasFor(table: Table, taken: string[]) {
  const stem = PLAIN.test(table.name) ? table.name : paramName(table.name);
  let alias = stem;
  for (let n = 2; taken.includes(alias); n++) alias = `${stem}_${n}`;
  return alias;
}

export function makeSource(dialect: string | undefined, base: Table, joins: Join[] = []): Source {
  const baseAlias = aliasFor(
    base,
    joins.map((j) => j.alias),
  );
  const qualify = joins.length > 0;
  const tables = [
    { alias: baseAlias, table: base },
    ...joins.map((j) => ({ alias: j.alias, table: j.table })),
  ];
  const columns: SourceColumn[] = [];
  tables.forEach(({ alias, table }, i) => {
    table.columns.forEach((col) => {
      // a joined column keeps its name unless another table of the source has one like it
      const clash =
        i > 0 && tables.some((t, k) => k !== i && t.table.columns.some((other) => other.name === col.name));
      let out = clash ? `${paramName(alias)}_${col.name}` : col.name;
      while (columns.some((c) => c.out === out)) out = `${out}_${i}`;
      columns.push({
        ...col,
        id: i === 0 ? col.name : `${alias}.${col.name}`,
        out,
        expr: qualify ? `${ident(dialect, alias)}.${ident(dialect, col.name)}` : ident(dialect, col.name),
        maskAs: qualify ? `${table.name}.${col.name}` : col.name,
        alias,
        table,
      });
    });
  });
  return { base, baseAlias, joins, columns };
}

export const columnOf = (src: Source, id: string) => src.columns.find((c) => c.id === id);

/** FROM and each JOIN, a line each. */
export function fromLines(dialect: string | undefined, src: Source) {
  const aliased = (table: Table, alias: string) =>
    tableRef(dialect, table) + (!src.joins.length || alias === table.name ? '' : ` ${ident(dialect, alias)}`);
  return [
    `FROM ${aliased(src.base, src.baseAlias)}`,
    ...src.joins.map(
      (j) =>
        `${j.left ? 'LEFT JOIN' : 'JOIN'} ${aliased(j.table, j.alias)} ON ${ident(dialect, j.alias)}.${ident(dialect, j.on.to)} = ${ident(dialect, j.from)}.${ident(dialect, j.on.from)}`,
    ),
  ];
}

export function selectList(dialect: string | undefined, src: Source, ids: string[]) {
  const picked = src.columns.filter((c) => ids.includes(c.id));
  if (!src.joins.length && picked.length === src.base.columns.length) return '*';
  return picked.map((c) => (c.out === c.name ? c.expr : `${c.expr} AS ${ident(dialect, c.out)}`)).join(', ');
}

/** The keyset that pages a query, as result columns: the chosen order, then the base's primary key to make it
 * unique - a many-to-one join keeps it unique. */
function keysetFor(src: Source, c: Choices) {
  const pk = primaryKey(src.base);
  if (!c.order) return pk.length && pk.length <= 4 ? pk : undefined;
  const order = columnOf(src, c.order);
  if (!order) return undefined;
  const keys = [order.out + (c.descending ? ' desc' : '')];
  pk.filter((k) => k !== order.out).forEach((k) => keys.push(k));
  return keys.length <= 4 ? keys : undefined;
}

/** The result columns, with what the keyset needs added: its columns must be in the result. */
function withKeyset(src: Source, ids: string[], keyset: string[] | undefined) {
  const needed = (keyset ?? []).map((k) => k.replace(/ desc$/, ''));
  return src.columns.filter((c) => ids.includes(c.id) || needed.includes(c.out)).map((c) => c.id);
}

function optionalFilters(src: Source, ids: string[]) {
  const params: Record<string, ParamRule> = {};
  const where = src.columns
    .filter((col) => ids.includes(col.id))
    .map((col) => {
      const p = paramName(col.out);
      params[p] = {
        type: paramType(col.type),
        required: false,
        description: `Only rows whose ${col.out} is this (leave out for all)`,
      };
      return `(:${p} IS NULL OR ${col.expr} = :${p})`;
    });
  return { where, params };
}

function measureSql(src: Source, measure: string) {
  const [fn, id] = measure.split(':');
  const col = id ? columnOf(src, id) : undefined;
  if (!col) return { expr: 'COUNT(*)', label: 'how many rows' };
  const what = fn === 'avg' ? 'AVG' : 'SUM';
  return {
    expr: `${what}(${col.expr})`,
    label: `the ${fn === 'avg' ? 'average' : 'total'} ${col.out}`,
  };
}

/** A day, as the parameter's pattern - matched whole by the server. */
const DAY = String.raw`\d{4}-\d{2}-\d{2}`;
const dateParam = (description: string, required = true): ParamRule => ({
  type: 'str',
  required,
  pattern: DAY,
  description,
});

/** The day a timestamp falls on: SQLite keeps dates as text, the others cast. */
const dayOf = (dialect: string | undefined, column: string) =>
  dialect === 'sqlite' ? `date(${column})` : `CAST(${column} AS DATE)`;

/** The hour a timestamp falls in, as each dialect truncates one. */
const hourOf = (dialect: string | undefined, column: string) => {
  if (dialect === 'sqlite') return `strftime('%Y-%m-%d %H:00', ${column})`;
  if (dialect === 'mysql') return `DATE_ADD(DATE(${column}), INTERVAL HOUR(${column}) HOUR)`;
  if (dialect === 'clickhouse') return `toStartOfHour(${column})`;
  return `date_trunc('hour', ${column})`;
};

export const lines = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join('\n');

/** ", with film and customer" - what a description says of the joins. */
const withJoins = (src: Source) =>
  src.joins.length ? `, with ${src.joins.map((j) => j.table.name).join(' and ')}` : '';

/** Whether a join matches at most one row: it reaches the joined table's single-column primary key. */
const toOneRow = (j: Join) => {
  const pk = primaryKey(j.table);
  return pk.length === 1 && pk[0] === j.on.to;
};

/** What to say of joins picked by hand that may match more than one row. */
function joinNotes(src: Source) {
  return src.joins
    .filter((j) => !j.checked && !toOneRow(j))
    .map(
      (j) =>
        `${j.table.name} is joined by hand on ${j.on.to}, which isn't its primary key: if more than one of its rows matches, rows repeat.`,
    );
}

// ---- Joining related tables ----

/** The tables the source's foreign keys point to, each as the join it would be - those not joined that way yet. */
export function joinCandidates(src: Source, tables: Table[]): Join[] {
  const taken = [src.baseAlias, ...src.joins.map((j) => j.alias)];
  const parts = [{ alias: src.baseAlias, table: src.base }, ...src.joins];
  const found: Join[] = [];
  parts.forEach(({ alias, table }) =>
    table.columns.forEach((col) => {
      const fk = col.foreign_key;
      const target = typeof fk?.table === 'string' ? fk.table : '';
      if (!target) return;
      const to =
        tables.find((t) => t.name === target && (t.schema ?? null) === (table.schema ?? null)) ??
        tables.find((t) => t.name === target);
      if (!to) return;
      const toColumn = typeof fk?.column === 'string' && fk.column ? fk.column : primaryKey(to)[0];
      if (!toColumn) return;
      if (src.joins.some((j) => j.from === alias && j.on.from === col.name)) return;
      found.push({
        alias: aliasFor(to, [...taken, ...found.map((f) => f.alias)]),
        table: to,
        from: alias,
        on: { from: col.name, to: toColumn },
        left: col.nullable !== false,
        checked: true,
      });
    }),
  );
  return found;
}

/** A join picked by hand: `fromId` (a column of the source) = `toColumn` of `table`. */
export function manualJoin(src: Source, table: Table, fromId: string, toColumn: string, left: boolean): Join {
  const from = columnOf(src, fromId)!;
  return {
    alias: aliasFor(table, [src.baseAlias, ...src.joins.map((j) => j.alias)]),
    table,
    from: from.alias,
    on: { from: from.name, to: toColumn },
    left,
    checked: false,
  };
}

/** The choices with `join` added: its columns in the result (but the key it joins on, which the row has already),
 * and its personal ones masked. */
export function addJoin(base: Table, c: Choices, join: Join): Choices {
  const joins = [...c.joins, join];
  const added = makeSource(undefined, base, joins).columns.filter((col) => col.alias === join.alias);
  return {
    ...c,
    joins,
    columns: [...c.columns, ...added.filter((col) => col.name !== join.on.to).map((col) => col.id)],
    masked: [...c.masked, ...added.filter(isPersonal).map((col) => col.id)],
  };
}

/** The choices without the join `alias`, and without what was joined through it. */
export function removeJoin(base: Table, c: Choices, alias: string): Choices {
  const gone = new Set([alias]);
  c.joins.forEach((j) => {
    if (gone.has(j.from)) gone.add(j.alias);
  });
  // a joined column's id is alias.name; the base's are bare names
  const keep = (id: string) => !id.includes('.') || !gone.has(id.slice(0, id.indexOf('.')));
  const measureId = c.measure.split(':')[1];
  return {
    ...c,
    joins: c.joins.filter((j) => !gone.has(j.alias)),
    columns: c.columns.filter(keep),
    filters: c.filters.filter(keep),
    masked: c.masked.filter(keep),
    key: keep(c.key) ? c.key : (primaryKey(base)[0] ?? base.columns[0]?.name ?? ''),
    order: keep(c.order) ? c.order : '',
    date: keep(c.date) ? c.date : '',
    measure: measureId && !keep(measureId) ? '' : c.measure,
    entity: keep(c.entity) ? c.entity : '',
    group: keep(c.group) ? c.group : '',
  };
}

// ---- Inserting rows (ADR 0040 steps) ----

/** The kinds of connection steps run on (steps.DIALECTS); MariaDB connections are 'mysql'. */
const STEPS_DIALECTS = new Set(['postgres', 'mysql', 'sqlite', 'duckdb', 'h2', 'jdbc']);
const NO_STEPS =
  'Inserts run as steps, on PostgreSQL, MySQL, MariaDB, SQLite, DuckDB, H2 and JDBC connections - not on this one.';
/** Those that give an inserted row's columns back with RETURNING. SQLite does from 3.35 only (RHEL 9 has 3.34), and a
 * saved API may move to a server with an older one, so its rows are read back by last_insert_rowid() on any version. */
const RETURNING = new Set(['postgres', 'duckdb']);
/** Writes are off on a server until this is on - and a key needs write access too. */
const WRITES: Need[] = [{ env: 'QUERYAPIGATE_ALLOW_WRITES', what: 'Writes' }];
/** Items a list of rows takes at most in one call. */
const MAX_ROWS = 1000;

/** The key the database makes for a new row, as far as the schema says: a single whole-number primary key. */
export function generatedKey(table: Table) {
  const pk = table.columns.filter((c) => c.primary_key);
  return pk.length === 1 && isWhole(pk[0]!) ? pk[0]!.name : undefined;
}

/** The columns an insert gives by default: all but the key the database makes. */
export const writable = (table: Table) =>
  table.columns.filter((c) => c.name !== generatedKey(table)).map((c) => c.name);

/** The tables whose foreign key points to `base` (not `base` itself): the children a record can be inserted with. */
export function childTables(base: Table, tables: Table[]): ChildTable[] {
  const found: ChildTable[] = [];
  tables.forEach((table) => {
    if (table === base || (table.name === base.name && (table.schema ?? null) === (base.schema ?? null)))
      return;
    table.columns.forEach((col) => {
      const fk = col.foreign_key;
      if (typeof fk?.table !== 'string' || fk.table !== base.name) return;
      const to = typeof fk.column === 'string' && fk.column ? fk.column : primaryKey(base)[0];
      if (to && base.columns.some((c) => c.name === to)) found.push({ table, column: col.name, to });
    });
  });
  return found;
}

/** A child's columns an item gives by default: all but its generated key and the one that points to the parent. */
export const childWritable = (child: ChildTable) =>
  writable(child.table).filter((name) => name !== child.column);

/** A value's rule: typed as its column, required when the column takes no NULL. */
const valueRule = (col: Column, description: string): ParamRule => ({
  type: paramType(col.type),
  ...(col.nullable === false ? { required: true } : { required: false }),
  description,
});

const insertSql = (dialect: string | undefined, table: Table, columns: string[], values: string[]) =>
  lines(
    `INSERT INTO ${tableRef(dialect, table)} (${columns.map((n) => ident(dialect, n)).join(', ')})`,
    `VALUES (${values.join(', ')})`,
  );

/** Whether the caller gives the whole key, so the new row can be found by it. SQLite makes a key left null (`id INTEGER
 * PRIMARY KEY` takes one), so there it must be NOT NULL too - as it always is in a table WITHOUT ROWID. */
function keyGiven(dialect: string | undefined, table: Table, columns: string[]) {
  const pk = table.columns.filter((c) => c.primary_key);
  return (
    pk.length > 0 &&
    pk.every((c) => columns.includes(c.name) && (dialect !== 'sqlite' || c.nullable === false))
  );
}

/** Steps that insert one row and give back its `back` columns, the way the database does - RETURNING, FINAL TABLE,
 * or LAST_INSERT_ID() / last_insert_rowid() and a read in the same transaction - as one row of the step `name`.
 * `back` is null when this connection can't give them back: no key to find the row by, or a JDBC database the template
 * can't tell. */
function insertOne(
  dialect: string | undefined,
  table: Table,
  columns: string[],
  values: string[],
  name: string,
  back: string[],
): { steps: QueryStep[]; back: string[] | null } {
  const insert = insertSql(dialect, table, columns, values);
  const list = back.map((n) => ident(dialect, n)).join(', ');
  if (!back.length) return { steps: [{ name, sql: insert, returns: 'none' }], back: [] };
  if (RETURNING.has(dialect ?? ''))
    return { steps: [{ name, sql: `${insert}\nRETURNING ${list}`, returns: 'one' }], back };
  if (dialect === 'h2') {
    const inner = insert.replace(/\n/g, '\n  ');
    return {
      steps: [{ name, sql: `SELECT ${list}\nFROM FINAL TABLE (\n  ${inner}\n)`, returns: 'one' }],
      back,
    };
  }
  // the key the row is found by: the one it was given, or the one the database made
  const pk = primaryKey(table);
  const gen = generatedKey(table);
  const where = keyGiven(dialect, table, columns)
    ? pk.map((k) => `${ident(dialect, k)} = ${values[columns.indexOf(k)]}`).join(' AND ')
    : dialect === 'sqlite'
      ? 'rowid = last_insert_rowid()'
      : dialect === 'mysql' && gen
        ? `${ident(dialect, gen)} = LAST_INSERT_ID()`
        : '';
  if (!where) return { steps: [{ name, sql: insert, returns: 'none' }], back: null };
  return {
    steps: [
      { name: `insert_${name}`, sql: insert, returns: 'none' },
      { name, sql: `SELECT ${list}\nFROM ${tableRef(dialect, table)}\nWHERE ${where}`, returns: 'one' },
    ],
    back,
  };
}

/** Whether an insert of these columns can give the new row's columns back on this connection (insertOne). */
function canGiveBack(dialect: string | undefined, table: Table, columns: string[]) {
  if (RETURNING.has(dialect ?? '') || dialect === 'h2' || dialect === 'sqlite') return true;
  if (keyGiven(dialect, table, columns)) return true;
  return dialect === 'mysql' && Boolean(generatedKey(table));
}

/** Why a JDBC connection's insert can't give a new key back, and how to write one that does. */
const jdbcKeyNote = (table: Table, key: string) =>
  `On a JDBC connection the template can't tell how your database gives ${table.name}'s new ${key} back - ` +
  'write that step yourself: OUTPUT INSERTED.' +
  key +
  ' on SQL Server, SELECT ' +
  key +
  ' FROM FINAL TABLE (INSERT ...) on DB2, a sequence step on Oracle.';

/** A parameter name for each column, none taken twice. */
function namesFor(columns: string[], taken: string[] = []) {
  const used = new Set(taken);
  return columns.map((col) => {
    let name = paramName(col);
    while (used.has(name)) name = `${name}_2`;
    used.add(name);
    return name;
  });
}

// ---- The templates ----

const NO_KEY = 'Pick a column to order by: this table has no primary key to page on.';

export const TEMPLATES: Template[] = [
  {
    id: 'paginated-list',
    name: 'Paginated list',
    line: 'Every row of a table, a page at a time. A keyset cursor keeps page 500 as fast as page 1.',
    category: 'read',
    chips: ['keyset cursor', 'page size', 'joins'],
    flow: ['Key', 'API', 'Database'],
    asks: ['columns', 'order'],
    joins: true,
    problem: (table, c) => (keysetFor(makeSource(undefined, table, c.joins), c) ? undefined : NO_KEY),
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const keyset = keysetFor(src, c);
      const notes = primaryKey(table).length
        ? []
        : [
            `Cursor on ${keyset?.[0] ?? c.order}: it must be unique and never null, or rows are skipped between pages.`,
          ];
      return {
        name: queryName(table, 'list'),
        description: `Every row of ${table.name}${withJoins(src)}, a page at a time`,
        sql: lines(
          `SELECT ${selectList(dialect, src, withKeyset(src, c.columns, keyset))}`,
          ...fromLines(dialect, src),
        ),
        parameters: {},
        tags: ['list'],
        keyset,
        extra: {},
        notes: [...notes, ...joinNotes(src)],
      };
    },
  },
  {
    id: 'lookup',
    name: 'Lookup by id',
    line: 'One row by its key: the id a caller gives, required and typed.',
    category: 'read',
    chips: ['primary key', 'required parameter', 'joins'],
    flow: ['Key', 'API', 'Database'],
    asks: ['key', 'columns'],
    joins: true,
    problem: (_table, c) => (c.key ? undefined : 'Pick the column a caller looks a row up by.'),
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const col = columnOf(src, c.key)!;
      const p = paramName(col.out);
      const unique =
        col.alias === src.baseAlias && Boolean(col.primary_key) && primaryKey(table).length === 1;
      return {
        name: queryName(table, 'by_' + p),
        description: `One ${table.name} row by its ${col.out}${withJoins(src)}`,
        sql: lines(
          `SELECT ${selectList(dialect, src, c.columns)}`,
          ...fromLines(dialect, src),
          `WHERE ${col.expr} = :${p}`,
        ),
        parameters: {
          [p]: { type: paramType(col.type), required: true, description: `The ${col.out} to look up` },
        },
        tags: ['lookup'],
        extra: {},
        notes: [
          ...(unique ? [] : [`${col.out} is not the primary key: a call may answer more than one row.`]),
          ...joinNotes(src),
        ],
      };
    },
  },
  {
    id: 'search',
    name: 'Search with optional filters',
    line: 'Filters a caller may leave out, each a typed parameter - on the table or one joined to it.',
    category: 'read',
    chips: ['optional filters', 'typed parameters', 'joins'],
    flow: ['Key', 'API', 'Database'],
    asks: ['filters', 'columns', 'order'],
    joins: true,
    problem: (_table, c) =>
      c.filters.length ? undefined : 'Pick at least one column a caller may filter on.',
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const { where, params } = optionalFilters(src, c.filters);
      const keyset = keysetFor(src, c);
      const order = columnOf(src, c.order);
      return {
        name: queryName(table, 'search'),
        description: `${table.name} rows${withJoins(src)}, filtered by ${Object.keys(params).join(', ')}`,
        sql: lines(
          `SELECT ${selectList(dialect, src, withKeyset(src, c.columns, keyset))}`,
          ...fromLines(dialect, src),
          `WHERE ${where.join('\n  AND ')}`,
          !keyset && order && `ORDER BY ${order.expr}${c.descending ? ' DESC' : ''}`,
        ),
        parameters: params,
        tags: ['search'],
        keyset,
        extra: {},
        notes: [
          ...(c.filters.length > 3
            ? ['Each optional filter is in every run: with many, check the plan against your indexes.']
            : []),
          ...joinNotes(src),
        ],
      };
    },
  },
  {
    id: 'kpi',
    name: 'KPI tile',
    line: 'One number for a dashboard, cached for a minute: a wall of screens costs one query a minute.',
    category: 'read',
    chips: ['cache 60 s', 'one row'],
    flow: ['Key', 'API', 'Cache', 'Database'],
    asks: ['measure'],
    joins: false,
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const m = measureSql(src, c.measure);
      const [fn, column] = c.measure.split(':');
      return {
        name: queryName(table, column ? `${fn}_${paramName(column)}` : 'count'),
        description: `${m.label[0]!.toUpperCase()}${m.label.slice(1)} in ${table.name}`,
        sql: lines(`SELECT ${m.expr} AS value`, ...fromLines(dialect, src)),
        parameters: {},
        tags: ['kpi', 'dashboard'],
        extra: { cache_ttl: 60 },
        notes: [],
      };
    },
  },
  {
    id: 'time-series',
    name: 'Time series',
    line: 'Totals per day between two dates, shaped for a chart, cached for five minutes.',
    category: 'read',
    chips: ['date range', 'cache 5 min'],
    flow: ['Key', 'API', 'Cache', 'Database'],
    asks: ['date', 'measure'],
    joins: false,
    problem: (table, c) =>
      c.date
        ? undefined
        : table.columns.some(isDate)
          ? 'Pick the date column to count by.'
          : 'This table has no date or timestamp column to count by.',
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const m = measureSql(src, c.measure);
      const date = columnOf(src, c.date)!;
      const day = dayOf(dialect, date.expr);
      return {
        name: queryName(table, 'per_day'),
        description: `${m.label[0]!.toUpperCase()}${m.label.slice(1)} in ${table.name} per day, by ${date.out}`,
        sql: lines(
          `SELECT ${day} AS day, ${m.expr} AS value`,
          ...fromLines(dialect, src),
          `WHERE ${date.expr} >= :date_from AND ${date.expr} < :date_to`,
          `GROUP BY ${day}`,
          'ORDER BY day',
        ),
        parameters: {
          date_from: dateParam('First day, YYYY-MM-DD'),
          date_to: dateParam('Day after the last, YYYY-MM-DD'),
        },
        tags: ['time series', 'dashboard'],
        extra: { cache_ttl: 300 },
        notes: [],
      };
    },
  },
  {
    id: 'partner-feed',
    name: 'Partner feed',
    line: 'What a partner may see: personal columns masked, 60 runs a minute, in a collection of its own.',
    category: 'read',
    chips: ['masking', 'rate limit', 'collection'],
    flow: ['Partner', 'Role', 'API', 'Database'],
    asks: ['columns', 'mask', 'order'],
    joins: true,
    problem: (table, c) => (keysetFor(makeSource(undefined, table, c.joins), c) ? undefined : NO_KEY),
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const keyset = keysetFor(src, c);
      const ids = withKeyset(src, c.columns, keyset);
      return {
        name: queryName(table, 'partner_feed'),
        description: `${table.name}${withJoins(src)} for partners, personal columns masked`,
        sql: lines(`SELECT ${selectList(dialect, src, ids)}`, ...fromLines(dialect, src)),
        parameters: {},
        tags: ['partner'],
        keyset,
        mask: src.columns
          .filter((col) => c.masked.includes(col.id) && ids.includes(col.id))
          .map((col) => ({ column: col.maskAs, action: 'mask' as const })),
        collection: 'partner',
        extra: { rate_limit: '60/minute' },
        notes: [
          'Then, in Access, make a role granted the “partner” collection, and a key from it to hand over.',
          ...joinNotes(src),
        ],
      };
    },
  },
  {
    id: 'insert-row',
    name: 'Insert a row',
    line: 'Adds one row from the values a caller gives, and answers with the key the database gave it.',
    category: 'insert',
    chips: ['insert', 'new id', 'steps'],
    flow: ['Key', 'API', 'Database'],
    asks: ['columns'],
    joins: false,
    labels: {
      columns: ['What a caller gives', 'A value for each of these columns; the rest take their default.'],
    },
    needs: () => WRITES,
    problem: (_table, _c, dialect) => (dialect && !STEPS_DIALECTS.has(dialect) ? NO_STEPS : undefined),
    build(dialect, table, c) {
      const columns = table.columns.filter((col) => c.columns.includes(col.name));
      const names = namesFor(columns.map((col) => col.name));
      const row = paramName(table.name);
      const pk = primaryKey(table);
      const made = insertOne(
        dialect,
        table,
        columns.map((col) => col.name),
        names.map((n) => `:${n}`),
        row,
        pk,
      );
      const parameters = Object.fromEntries(
        columns.map((col, i) => [names[i]!, valueRule(col, `The new row's ${col.name}`)]),
      );
      const gives = made.back?.length ? made.back.join(', ') : '';
      return {
        name: queryName(table, 'create'),
        description: gives
          ? `Adds a row to ${table.name} and gives back its ${gives}`
          : `Adds a row to ${table.name}`,
        sql: '',
        steps: made.steps,
        parameters,
        tags: ['insert'],
        extra: {},
        notes: [
          ...(!pk.length ? [`${table.name} has no primary key: a call answers with no rows.`] : []),
          ...(made.back === null ? [jdbcKeyNote(table, pk.join(', '))] : []),
          'It writes: give it to keys with write access only, and set a rate limit before callers find it.',
        ],
      };
    },
  },
  {
    id: 'parent-children',
    name: 'A record and its children',
    line: 'An order and its lines, a customer and addresses: the record, then each child with its new id, in one transaction.',
    category: 'insert',
    chips: ['insert', 'for each', 'one transaction'],
    flow: ['Key', 'API', 'Steps', 'Database'],
    asks: ['columns', 'child'],
    joins: false,
    labels: {
      columns: ['What the record gives', 'A value for each of these columns; the rest take their default.'],
    },
    needs: () => WRITES,
    problem(table, c, dialect) {
      if (dialect && !STEPS_DIALECTS.has(dialect)) return NO_STEPS;
      if (!c.child)
        return `No table refers to ${table.name} with a foreign key: there are no children to insert.`;
      if (!c.childColumns.length) return `Pick at least one column each ${c.child.table.name} gives.`;
      const to = c.child.to;
      if (c.columns.includes(to) || canGiveBack(dialect, table, c.columns)) return undefined;
      return dialect === 'jdbc'
        ? `On a JDBC connection the template can't tell how the database gives ${table.name}'s new ${to} back: ` +
            `pick ${to} in What the record gives, for the caller to give it - or write that step yourself in New API.`
        : `This connection can't give a new ${table.name}'s ${to} back here: pick ${to} in What the record gives, ` +
            'for the caller to give it.';
    },
    build(dialect, table, c) {
      const child = c.child!;
      const columns = table.columns.filter((col) => c.columns.includes(col.name));
      const names = namesFor(columns.map((col) => col.name));
      const parent = paramName(table.name);
      const givenTo = columns.findIndex((col) => col.name === child.to);
      const made = insertOne(
        dialect,
        table,
        columns.map((col) => col.name),
        names.map((n) => `:${n}`),
        parent,
        givenTo >= 0 ? primaryKey(table) : [...new Set([...primaryKey(table), child.to])],
      );
      // the children's list: named for their table, unless a value or a step already is
      const steps = made.steps.map((s) => s.name);
      let list = paramName(child.table.name);
      if ([...names, ...steps].includes(list)) list = `${list}_items`;
      const item = [...steps, list].includes('item') ? 'each' : 'item';
      const childCols = child.table.columns.filter((col) => c.childColumns.includes(col.name));
      const fields = namesFor(childCols.map((col) => col.name));
      const linkTo = givenTo >= 0 ? `:${names[givenTo]}` : `:${parent}.${child.to}`;
      const insertChildren: QueryStep = {
        name: `${paramName(child.table.name)}_rows`,
        sql: insertSql(
          dialect,
          child.table,
          [child.column, ...childCols.map((col) => col.name)],
          [linkTo, ...fields.map((f) => `:${item}.${f}`)],
        ),
        returns: 'none',
        for_each: list,
        as: item,
      };
      const parameters: Record<string, ParamRule | ListRule> = {
        ...Object.fromEntries(
          columns.map((col, i) => [names[i]!, valueRule(col, `The new row's ${col.name}`)]),
        ),
        [list]: {
          type: 'list',
          items: Object.fromEntries(childCols.map((col, i) => [fields[i]!, valueRule(col, col.name)])),
          min_items: 0,
          max_items: MAX_ROWS,
          required: false,
          description: `The ${child.table.name} rows to add with it`,
        },
      };
      const answers = made.steps[made.steps.length - 1]!;
      const back = made.back?.length ? made.back.join(', ') : '';
      return {
        name: queryName(table, `with_${paramName(child.table.name)}`),
        description: `Adds a row to ${table.name} and its ${child.table.name} rows in one transaction${back ? `, giving back its ${back}` : ''}`,
        sql: '',
        steps: [...made.steps, insertChildren],
        result: answers.returns === 'one' ? answers.name : undefined,
        parameters,
        tags: ['insert'],
        extra: {},
        notes: [
          `Each ${child.table.name} row is one item of ${list}, with its ${child.column} set to the new ${table.name}'s ${child.to}: all of them are written, or none.`,
          ...(dialect === 'jdbc'
            ? []
            : [`The ${child.table.name} rows go in as one batched INSERT, not one a row.`]),
          'It writes: give it to keys with write access only, and set a rate limit before callers find it.',
        ],
      };
    },
  },
  {
    id: 'bulk-insert',
    name: 'Bulk insert',
    line: 'Many rows in one call, as one batched INSERT in one transaction: all of them are written, or none.',
    category: 'insert',
    chips: ['insert', 'batch', 'one transaction'],
    flow: ['Key', 'API', 'Steps', 'Database'],
    asks: ['columns'],
    joins: false,
    labels: {
      columns: [
        'What each row gives',
        'A field of each row for each of these columns; the rest take their default.',
      ],
    },
    needs: () => WRITES,
    problem: (_table, _c, dialect) => (dialect && !STEPS_DIALECTS.has(dialect) ? NO_STEPS : undefined),
    build(dialect, table, c) {
      const columns = table.columns.filter((col) => c.columns.includes(col.name));
      const fields = namesFor(columns.map((col) => col.name));
      return {
        name: queryName(table, 'bulk_insert'),
        description: `Adds many rows to ${table.name} in one transaction`,
        sql: '',
        steps: [
          {
            name: 'insert_rows',
            sql: insertSql(
              dialect,
              table,
              columns.map((col) => col.name),
              fields.map((f) => `:row.${f}`),
            ),
            returns: 'none',
            for_each: 'rows',
            as: 'row',
          },
        ],
        parameters: {
          rows: {
            type: 'list',
            items: Object.fromEntries(columns.map((col, i) => [fields[i]!, valueRule(col, col.name)])),
            min_items: 1,
            max_items: MAX_ROWS,
            required: true,
            description: `The ${table.name} rows to add, at most ${MAX_ROWS.toLocaleString('en')} a call`,
          },
        },
        tags: ['insert'],
        extra: {},
        notes: [
          'A call answers with no rows: it worked when it answers 200.',
          dialect === 'jdbc'
            ? 'On a JDBC connection each row is its own INSERT, still in one transaction.'
            : 'The rows go in as one batched INSERT per call.',
          'It writes: give it to keys with write access only, and set a rate limit before callers find it.',
        ],
      };
    },
  },
  {
    id: 'event-feed',
    name: 'Event feed',
    line: 'New events after the last one a caller saw, oldest first: a poller sends the largest id it has and misses none.',
    category: 'events',
    chips: ['after an id', 'polling', 'joins'],
    flow: ['Poller', 'API', 'Database'],
    asks: ['sequence', 'filters', 'columns'],
    joins: true,
    labels: {
      filters: ['Only some events', 'Each is an optional parameter: a poller of one kind of event sends it.'],
    },
    problem: (table, c) =>
      c.sequence
        ? undefined
        : table.columns.some(isWhole)
          ? 'Pick the column that grows with each new event.'
          : 'This table has no whole-number column that grows with each new event, such as an id.',
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const seq = columnOf(src, c.sequence)!;
      const { where, params } = optionalFilters(src, c.filters);
      const ids = src.columns
        .filter((col) => c.columns.includes(col.id) || col.id === seq.id)
        .map((col) => col.id);
      return {
        name: queryName(table, 'feed'),
        description: `New ${table.name} rows${withJoins(src)} after a ${seq.out}, oldest first`,
        sql: lines(
          `SELECT ${selectList(dialect, src, ids)}`,
          ...fromLines(dialect, src),
          `WHERE ${[`${seq.expr} > :after`, ...where].join('\n  AND ')}`,
          `ORDER BY ${seq.expr}`,
        ),
        parameters: {
          after: {
            type: paramType(seq.type),
            required: false,
            default: 0,
            description: `Only events after this ${seq.out}: the largest one seen (leave out for the first)`,
          },
          ...params,
        },
        tags: ['events', 'feed'],
        extra: {},
        notes: [
          `A poller calls it with ?after= the largest ${seq.out} it has and a page_size: a page shorter than that means it has caught up.`,
          `A ${seq.out} given out by a transaction that commits late can land behind one already read: poll a little behind, or read the last few again.`,
          ...joinNotes(src),
        ],
      };
    },
  },
  {
    id: 'event-timeline',
    name: 'Entity timeline',
    line: "One thing's events, newest first and paged with a cursor: an order's history, a user's activity.",
    category: 'events',
    chips: ['required parameter', 'keyset cursor', 'joins'],
    flow: ['Key', 'API', 'Database'],
    asks: ['entity', 'order', 'columns'],
    joins: true,
    labels: { order: ['Order', 'Newest first by when it happened, paged with a cursor.'] },
    problem: (table, c) =>
      !c.entity
        ? 'Pick the column that says whose event it is.'
        : keysetFor(makeSource(undefined, table, c.joins), c)
          ? undefined
          : NO_KEY,
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const entity = columnOf(src, c.entity)!;
      const p = paramName(entity.out);
      const keyset = keysetFor(src, c);
      return {
        name: queryName(table, 'timeline'),
        description: `The ${table.name} rows${withJoins(src)} of one ${entity.out}, ${c.descending ? 'newest' : 'oldest'} first`,
        sql: lines(
          `SELECT ${selectList(dialect, src, withKeyset(src, c.columns, keyset))}`,
          ...fromLines(dialect, src),
          `WHERE ${entity.expr} = :${p}`,
        ),
        parameters: {
          [p]: {
            type: paramType(entity.type),
            required: true,
            description: `The ${entity.out} whose events these are`,
          },
        },
        tags: ['events', 'timeline'],
        keyset,
        extra: {},
        notes: [
          `Each call reads one ${entity.out}'s events: an index on ${entity.out} keeps it quick.`,
          ...joinNotes(src),
        ],
      };
    },
  },
  {
    id: 'event-counts',
    name: 'Event counts',
    line: 'How many events of each kind per hour or day between two dates, shaped for a chart and cached for a minute.',
    category: 'events',
    chips: ['per hour or day', 'by kind', 'cache 60 s'],
    flow: ['Key', 'API', 'Cache', 'Database'],
    asks: ['date', 'bucket', 'group'],
    joins: false,
    labels: { date: ['Counted by', 'The date or timestamp each event is counted by.'] },
    problem: (table, c) =>
      c.date
        ? undefined
        : table.columns.some(isDate)
          ? 'Pick the date column to count by.'
          : 'This table has no date or timestamp column to count by.',
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const date = columnOf(src, c.date)!;
      const group = c.group ? columnOf(src, c.group) : undefined;
      const period = (c.bucket === 'hour' ? hourOf : dayOf)(dialect, date.expr);
      return {
        name: queryName(table, `per_${c.bucket}`),
        description: `${table.name} rows per ${c.bucket}${group ? ` and ${group.out}` : ''}, by ${date.out}`,
        sql: lines(
          `SELECT ${period} AS ${c.bucket}${group ? `, ${group.expr}` : ''}, COUNT(*) AS events`,
          ...fromLines(dialect, src),
          `WHERE ${date.expr} >= :date_from AND ${date.expr} < :date_to`,
          `GROUP BY ${period}${group ? `, ${group.expr}` : ''}`,
          `ORDER BY ${c.bucket}${group ? `, ${group.expr}` : ''}`,
        ),
        parameters: {
          date_from: dateParam('First day, YYYY-MM-DD'),
          date_to: dateParam('Day after the last, YYYY-MM-DD'),
        },
        tags: ['events', 'time series', 'dashboard'],
        extra: { cache_ttl: 60 },
        notes:
          c.bucket === 'hour' ? ['A long range per hour is many rows: a chart may want a week at most.'] : [],
      };
    },
  },
  {
    id: 'latest-per-entity',
    name: 'Latest per entity',
    line: "Each thing's newest event - where every order stands now - read from the events themselves.",
    category: 'events',
    chips: ['latest state', 'optional filter', 'cache 60 s'],
    flow: ['Key', 'API', 'Cache', 'Database'],
    asks: ['entity', 'date', 'columns'],
    joins: false,
    labels: { date: ['Newest by', 'The date or timestamp that says which event came last.'] },
    problem: (table, c) =>
      !c.entity
        ? 'Pick the column that says whose event it is.'
        : c.date
          ? undefined
          : table.columns.some(isDate)
            ? 'Pick the date column that says which event came last.'
            : 'This table has no date or timestamp column to tell which event came last.',
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const entity = columnOf(src, c.entity)!;
      const date = columnOf(src, c.date)!;
      const p = paramName(entity.out);
      const picked = src.columns
        .filter((col) => c.columns.includes(col.id) || col.id === entity.id)
        .map((col) => col.expr)
        .join(', ');
      const tiebreak = primaryKey(table)
        .filter((k) => k !== date.name)
        .map((k) => `, ${ident(dialect, k)} DESC`)
        .join('');
      return {
        name: queryName(table, 'latest'),
        description: `The newest ${table.name} row of each ${entity.out}, by ${date.out}`,
        sql: lines(
          `SELECT ${picked}`,
          'FROM (',
          `  SELECT ${picked},`,
          `    ROW_NUMBER() OVER (PARTITION BY ${entity.expr} ORDER BY ${date.expr} DESC${tiebreak}) AS latest_rank`,
          `  ${fromLines(dialect, src)[0]}`,
          `  WHERE (:${p} IS NULL OR ${entity.expr} = :${p})`,
          ') latest',
          'WHERE latest_rank = 1',
          `ORDER BY ${entity.expr}`,
        ),
        parameters: {
          [p]: {
            type: paramType(entity.type),
            required: false,
            description: `Only this ${entity.out}'s latest (leave out for every one)`,
          },
        },
        tags: ['events', 'latest'],
        extra: { cache_ttl: 60 },
        notes: [
          `Each run ranks every event: an index on (${entity.out}, ${date.out}) keeps it quick, and the cache shares one run a minute.`,
        ],
      };
    },
  },
  {
    id: 'async-report',
    name: 'Async report',
    line: 'A slow total over a date range, run as a background job - and its end POSTed to your system by a webhook.',
    category: 'events',
    chips: ['async job', 'webhook', 'experimental'],
    flow: ['App', 'API', 'Job', 'Webhook'],
    asks: ['date', 'group', 'measure', 'notify'],
    joins: false,
    labels: {
      date: ['Over the dates of', 'The date or timestamp a call picks its range by.'],
      notify: [
        'Tell your system',
        'A webhook POSTs job.finished - and where the result is - when a job ends.',
      ],
    },
    needs: (c) => [
      { env: 'QUERYAPIGATE_JOBS', what: 'Async jobs' },
      ...(c.notify ? [{ env: 'QUERYAPIGATE_WEBHOOKS', what: 'Webhooks' }] : []),
    ],
    problem: (table, c) =>
      c.date
        ? undefined
        : table.columns.some(isDate)
          ? 'Pick the date column a call picks its range by.'
          : 'This table has no date or timestamp column to pick a range by.',
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const m = measureSql(src, c.measure);
      const date = columnOf(src, c.date)!;
      const group = c.group ? columnOf(src, c.group) : undefined;
      const name = queryName(table, 'report');
      return {
        name,
        description: `${m.label[0]!.toUpperCase()}${m.label.slice(1)} in ${table.name}${group ? ` per ${group.out}` : ''}, between two days`,
        sql: lines(
          `SELECT ${group ? `${group.expr}, ` : ''}${m.expr} AS value`,
          ...fromLines(dialect, src),
          `WHERE ${date.expr} >= :date_from AND ${date.expr} < :date_to`,
          group && `GROUP BY ${group.expr}`,
          group && 'ORDER BY value DESC',
        ),
        parameters: {
          date_from: dateParam('First day, YYYY-MM-DD'),
          date_to: dateParam('Day after the last, YYYY-MM-DD'),
        },
        tags: ['events', 'report', 'async'],
        extra: {},
        notes: [
          'Call it with the header Prefer: respond-async: the answer is 202 and a job (Delivery, Jobs) whose result is the whole report, as CSV, JSON or Parquet.',
          c.notify
            ? 'After saving, New webhook opens filled in: job.finished for this API - give it your URL.'
            : "Without a webhook, a caller polls the job's Location until it ends.",
        ],
        webhook: c.notify
          ? {
              types: ['job.finished'],
              suffix: 'finished',
              description: `When a ${name} job ends: its status, rows and result_url`,
            }
          : undefined,
      };
    },
  },
  {
    id: 'live-status',
    name: 'Live status',
    line: "One row by its key, pushed to an app again whenever it changes: an order's status on screen, no polling.",
    category: 'events',
    chips: ['live query', 'webhook', 'experimental'],
    flow: ['App', 'Live', 'API', 'Database'],
    asks: ['key', 'columns', 'notify'],
    joins: true,
    labels: {
      key: ['What an app subscribes to', 'The column a row is picked by: one stream per value.'],
      notify: [
        'Tell a backend too',
        'A webhook POSTs live.changed - which query, never its rows - each time a result is pushed.',
      ],
    },
    needs: (c) => [
      { env: 'QUERYAPIGATE_LIVE_QUERIES', what: 'Live queries' },
      ...(c.notify ? [{ env: 'QUERYAPIGATE_WEBHOOKS', what: 'Webhooks' }] : []),
    ],
    problem: (_table, c) => (c.key ? undefined : 'Pick the column an app subscribes to a row by.'),
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const col = columnOf(src, c.key)!;
      const p = paramName(col.out);
      const name = queryName(table, 'live');
      return {
        name,
        description: `One ${table.name} row by its ${col.out}${withJoins(src)}, kept current`,
        sql: lines(
          `SELECT ${selectList(dialect, src, c.columns)}`,
          ...fromLines(dialect, src),
          `WHERE ${col.expr} = :${p}`,
        ),
        parameters: {
          [p]: { type: paramType(col.type), required: true, description: `The ${col.out} to follow` },
        },
        tags: ['events', 'live'],
        extra: {},
        notes: [
          `An app subscribes at GET /live/${name}?${p}=… on queryapigate events (port 5002) with its key: the row first, then again each time it changes.`,
          'Writes through QueryAPIGate say a table changed; for changes made straight in the database, add a CDC source (Data, CDC sources).',
          ...(c.notify
            ? ['After saving, New webhook opens filled in: live.changed for this API - give it your URL.']
            : []),
          ...joinNotes(src),
        ],
        webhook: c.notify
          ? {
              types: ['live.changed'],
              suffix: 'changed',
              description: `When ${name}'s result changes for a subscriber: fetch it again`,
            }
          : undefined,
      };
    },
  },
  {
    id: 'agent-tool',
    name: 'Agent tool',
    line: 'A described query an AI agent calls over MCP, with what each column means.',
    category: 'agents',
    chips: ['MCP tool', 'descriptions', 'joins'],
    flow: ['Agent', 'MCP', 'API', 'Database'],
    asks: ['columns', 'filters'],
    joins: true,
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const { where, params } = optionalFilters(src, c.filters);
      const picked = src.columns.filter((col) => c.columns.includes(col.id));
      const described = Object.fromEntries(
        picked.filter((col) => col.description).map((col) => [col.out, col.description!]),
      );
      const missing = picked.filter((col) => !col.description).map((col) => col.out);
      const filtered = c.filters.length ? `, optionally filtered by ${Object.keys(params).join(', ')}` : '';
      return {
        name: queryName(table, 'lookup_tool'),
        description: table.description
          ? table.description + withJoins(src)
          : `Rows of ${table.name}${withJoins(src)}${filtered}`,
        sql: lines(
          `SELECT ${selectList(dialect, src, c.columns)}`,
          ...fromLines(dialect, src),
          where.length > 0 && `WHERE ${where.join('\n  AND ')}`,
        ),
        parameters: params,
        tags: ['agent'],
        extra: Object.keys(described).length ? { columns: described } : {},
        notes: [
          'An agent reads the description to decide when to call it: say what the rows are and when they help.',
          ...(missing.length
            ? [`No description yet for ${missing.join(', ')}: add them on the API's Columns after saving.`]
            : []),
          ...joinNotes(src),
        ],
      };
    },
  },
  {
    id: 'nightly-export',
    name: 'Nightly export',
    line: 'A query to export on a schedule, as CSV or Parquet, to S3 or a folder - optionally only what changed.',
    category: 'delivery',
    chips: ['export', 'schedule', 'joins'],
    flow: ['Schedule', 'API', 'Database', 'S3'],
    asks: ['columns', 'since'],
    joins: true,
    build(dialect, table, c) {
      const src = makeSource(dialect, table, c.joins);
      const since = c.date ? columnOf(src, c.date) : undefined;
      return {
        name: queryName(table, 'export'),
        description: `${table.name}${withJoins(src)} for export${since ? ', changed since a day' : ''}`,
        sql: lines(
          `SELECT ${selectList(dialect, src, c.columns)}`,
          ...fromLines(dialect, src),
          since && `WHERE (:since IS NULL OR ${since.expr} >= :since)`,
        ),
        parameters: (since
          ? { since: dateParam('Only rows changed since this day, YYYY-MM-DD', false) }
          : {}) as Record<string, ParamRule>,
        tags: ['export'],
        extra: {},
        notes: [
          'Then schedule it in Delivery, Exports: where it goes, the format, and when.',
          ...joinNotes(src),
        ],
      };
    },
  },
];

export const templateById = (id: string | undefined) => TEMPLATES.find((t) => t.id === id);

/** A template's choices before anyone changes them, for this table. */
export function initialChoices(template: Template, table: Table, tables: Table[] = []): Choices {
  const pk = primaryKey(table);
  const child = template.id === 'parent-children' ? (childTables(table, tables)[0] ?? null) : null;
  const others = table.columns.filter((c) => !c.primary_key);
  const firstDate = table.columns.find(isDate)?.name ?? '';
  return {
    joins: [],
    columns: template.category === 'insert' ? writable(table) : table.columns.map((c) => c.name),
    key: pk[0] ?? table.columns[0]?.name ?? '',
    filters: template.id === 'search' ? others.slice(0, 2).map((c) => c.name) : [],
    order:
      template.id === 'search' && firstDate ? firstDate : pk.length ? '' : (table.columns[0]?.name ?? ''),
    descending: template.id === 'search' && Boolean(firstDate),
    measure: '',
    date: ['time-series', 'event-counts', 'latest-per-entity', 'async-report'].includes(template.id)
      ? firstDate
      : '',
    masked: table.columns.filter(isPersonal).map((c) => c.name),
    sequence:
      (pk.length === 1 && table.columns.find((c) => c.name === pk[0] && isWhole(c))?.name) ||
      (table.columns.find(isWhole)?.name ?? ''),
    entity: entityColumn(table),
    group: table.columns.find((c) => !c.primary_key && KIND.test(c.name))?.name ?? '',
    bucket: 'day',
    notify: template.id === 'async-report',
    child,
    childColumns: child ? childWritable(child) : [],
    ...(template.id === 'event-timeline' && { order: firstDate, descending: Boolean(firstDate) }),
  };
}

/** A column that says what kind of event a row is. */
const KIND = /(^|_)(type|kind|event|action|status|category)$/i;

/** The column that says whose event a row is: one that refers to another table, or one named like an id. */
function entityColumn(table: Table) {
  const others = table.columns.filter((c) => !c.primary_key);
  return (
    others.find((c) => typeof c.foreign_key?.table === 'string')?.name ??
    others.find((c) => /(^|_)id$/i.test(c.name))?.name ??
    ''
  );
}

// ---- Example scenarios (queryapigate/examples.py, loaded with POST /api/v1/examples {scenarios}) ----

/** The server's scenario names (examples.scenario_names()): the API's types refuse any other. */
export type ScenarioId =
  | 'examples-reporting'
  | 'examples-dashboard'
  | 'examples-export'
  | 'examples-partner'
  | 'example-executive'
  | 'example-stores';

export interface Scenario {
  id: ScenarioId;
  name: string;
  line: string;
  chips: string[];
}

export const EXAMPLE_SCENARIOS: Scenario[] = [
  {
    id: 'examples-reporting',
    name: 'Reporting API',
    line: 'Revenue by month and category, and top films, for a reporting tool: a role at 200 runs an hour.',
    chips: ['3 queries', 'role', 'key'],
  },
  {
    id: 'examples-dashboard',
    name: 'Dashboard data API',
    line: 'Small cached queries for a live dashboard: rentals today, active, overdue, the latest.',
    chips: ['4 queries', 'cache', 'role'],
  },
  {
    id: 'examples-export',
    name: 'Data export API',
    line: 'Large reads for exports and syncs, behind a slow, low rate limit.',
    chips: ['2 queries', 'role', 'key'],
  },
  {
    id: 'examples-partner',
    name: 'Partner API',
    line: 'What an outside partner may read: a film lookup and search, at 60 runs a minute.',
    chips: ['2 queries', 'rate limit', 'key'],
  },
  {
    id: 'example-executive',
    name: 'Executive role',
    line: 'One role spanning two collections, reporting and dashboard: loads both.',
    chips: ['role', '2 collections'],
  },
  {
    id: 'example-stores',
    name: 'A team workspace',
    line: 'A store operations team in a workspace of its own: three members, their own API and keys.',
    chips: ['workspace', '3 members', '2 queries'],
  },
];

// ---- Recently used, on this browser ----

const RECENT_KEY = 'queryapigate-ui-recent-templates';

export function recentTemplates(): Template[] {
  try {
    const ids = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as unknown;
    return Array.isArray(ids)
      ? ids.map((id) => templateById(String(id))).filter((t): t is Template => !!t)
      : [];
  } catch {
    return [];
  }
}

export function rememberTemplate(id: string) {
  try {
    const ids = [
      id,
      ...recentTemplates()
        .map((t) => t.id)
        .filter((x) => x !== id),
    ].slice(0, 6);
    localStorage.setItem(RECENT_KEY, JSON.stringify(ids));
  } catch {
    // private mode, or full: recents are a convenience
  }
}
