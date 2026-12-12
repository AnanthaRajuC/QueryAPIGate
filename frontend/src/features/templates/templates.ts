import type { QueryVersionInput } from '@/features/repository/api';
import type { MaskRule } from '@/features/access/maskRules';

// API templates: common shapes of a saved query, each built from a connection's table and a few choices, then opened
// in New API to review and save - nothing is saved here. All of them use what a saved query can do today: optional
// filters are `(:p IS NULL OR col = :p)`, as the example APIs write them (ADR 0039 would give each its own SQL).
// Most can join related tables too: those the chosen table's foreign keys point to, so each row gains its parent's
// columns and the row count never changes - or one picked by hand, said to be unchecked.
// The example scenarios (EXAMPLE_SCENARIOS) are whole setups on the sample database, loaded by the server.

export type Category = 'read' | 'agents' | 'delivery';

export const CATEGORIES: { id: Category; label: string }[] = [
  { id: 'read', label: 'Read' },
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
export type Ask = 'columns' | 'key' | 'filters' | 'order' | 'measure' | 'date' | 'since' | 'mask';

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
}

export interface Built {
  name: string;
  description: string;
  sql: string;
  parameters: Record<string, ParamRule>;
  tags: string[];
  keyset?: string[];
  mask?: MaskRule[];
  collection?: string;
  extra: Pick<QueryVersionInput, 'cache_ttl' | 'rate_limit' | 'columns'>;
  /** What to do after saving, or to check: shown beside Save. */
  notes: string[];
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
  /** Why these choices can't make an API yet, if they can't. */
  problem?: (table: Table, c: Choices) => string | undefined;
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
function fromLines(dialect: string | undefined, src: Source) {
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

function selectList(dialect: string | undefined, src: Source, ids: string[]) {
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

const lines = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join('\n');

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
  };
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
export function initialChoices(template: Template, table: Table): Choices {
  const pk = primaryKey(table);
  const others = table.columns.filter((c) => !c.primary_key);
  const firstDate = table.columns.find(isDate)?.name ?? '';
  return {
    joins: [],
    columns: table.columns.map((c) => c.name),
    key: pk[0] ?? table.columns[0]?.name ?? '',
    filters: template.id === 'search' ? others.slice(0, 2).map((c) => c.name) : [],
    order:
      template.id === 'search' && firstDate ? firstDate : pk.length ? '' : (table.columns[0]?.name ?? ''),
    descending: template.id === 'search' && Boolean(firstDate),
    measure: '',
    date: template.id === 'time-series' ? firstDate : '',
    masked: table.columns.filter(isPersonal).map((c) => c.name),
  };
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
