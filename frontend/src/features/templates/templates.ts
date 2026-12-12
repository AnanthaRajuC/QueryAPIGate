import type { QueryVersionInput } from '@/features/repository/api';
import type { MaskRule } from '@/features/access/maskRules';

// API templates: common shapes of a saved query, each built from a connection's table and a few choices, then opened
// in New API to review and save - nothing is saved here. All of them use what a saved query can do today: optional
// filters are `(:p IS NULL OR col = :p)`, as the example APIs write them (ADR 0039 would give each its own SQL).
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
  description?: string;
}

export interface Table {
  name: string;
  schema?: string | null;
  description?: string;
  columns: Column[];
}

/** What the Use screen asks: each template asks some of these. */
export type Ask = 'columns' | 'key' | 'filters' | 'order' | 'measure' | 'date' | 'since' | 'mask';

export interface Choices {
  /** Result columns, in the table's order. */
  columns: string[];
  /** Lookup: the column a caller gives. */
  key: string;
  /** Columns a caller may filter on, each optional. */
  filters: string[];
  order: string;
  descending: boolean;
  /** '' counts rows; `sum:<col>` or `avg:<col>` totals a column. */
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
  /** Why these choices can't make an API yet, if they can't. */
  problem?: (table: Table, c: Choices) => string | undefined;
  build: (dialect: string | undefined, table: Table, c: Choices) => Built;
}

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

export const primaryKey = (table: Table) => table.columns.filter((c) => c.primary_key).map((c) => c.name);

function selectList(dialect: string | undefined, table: Table, columns: string[]) {
  const picked = table.columns.filter((c) => columns.includes(c.name));
  return picked.length === table.columns.length ? '*' : picked.map((c) => ident(dialect, c.name)).join(', ');
}

/** The keyset that pages a query: the chosen order, then the primary key to make it unique. */
function keysetFor(table: Table, c: Choices) {
  const pk = primaryKey(table);
  if (!c.order) return pk.length && pk.length <= 4 ? pk : undefined;
  const keys = [c.order + (c.descending ? ' desc' : '')];
  pk.filter((k) => k !== c.order).forEach((k) => keys.push(k));
  return keys.length <= 4 ? keys : undefined;
}

/** The result columns, with what the keyset needs added: its columns must be in the result. */
function withKeyset(table: Table, columns: string[], keyset: string[] | undefined) {
  const needed = (keyset ?? []).map((k) => k.replace(/ desc$/, ''));
  return table.columns.map((c) => c.name).filter((n) => columns.includes(n) || needed.includes(n));
}

function optionalFilters(dialect: string | undefined, table: Table, filters: string[]) {
  const params: Record<string, ParamRule> = {};
  const where = table.columns
    .filter((col) => filters.includes(col.name))
    .map((col) => {
      const p = paramName(col.name);
      params[p] = {
        type: paramType(col.type),
        required: false,
        description: `Only rows whose ${col.name} is this (leave out for all)`,
      };
      return `(:${p} IS NULL OR ${ident(dialect, col.name)} = :${p})`;
    });
  return { where, params };
}

function measureSql(dialect: string | undefined, measure: string) {
  const [fn, column] = measure.split(':');
  if (!column) return { expr: 'COUNT(*)', label: 'how many rows' };
  const what = fn === 'avg' ? 'AVG' : 'SUM';
  return {
    expr: `${what}(${ident(dialect, column)})`,
    label: `the ${fn === 'avg' ? 'average' : 'total'} ${column}`,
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

// ---- The templates ----

export const TEMPLATES: Template[] = [
  {
    id: 'paginated-list',
    name: 'Paginated list',
    line: 'Every row of a table, a page at a time. A keyset cursor keeps page 500 as fast as page 1.',
    category: 'read',
    chips: ['keyset cursor', 'page size'],
    flow: ['Key', 'API', 'Database'],
    asks: ['columns', 'order'],
    problem: (table, c) =>
      keysetFor(table, c)
        ? undefined
        : 'Pick a column to order by: this table has no primary key to page on.',
    build(dialect, table, c) {
      const keyset = keysetFor(table, c);
      const notes = primaryKey(table).length
        ? []
        : [`Cursor on ${c.order}: it must be unique and never null, or rows are skipped between pages.`];
      return {
        name: queryName(table, 'list'),
        description: `Every row of ${table.name}, a page at a time`,
        sql: lines(
          `SELECT ${selectList(dialect, table, withKeyset(table, c.columns, keyset))}`,
          `FROM ${tableRef(dialect, table)}`,
        ),
        parameters: {},
        tags: ['list'],
        keyset,
        extra: {},
        notes,
      };
    },
  },
  {
    id: 'lookup',
    name: 'Lookup by id',
    line: 'One row by its key: the id a caller gives, required and typed.',
    category: 'read',
    chips: ['primary key', 'required parameter'],
    flow: ['Key', 'API', 'Database'],
    asks: ['key', 'columns'],
    problem: (_table, c) => (c.key ? undefined : 'Pick the column a caller looks a row up by.'),
    build(dialect, table, c) {
      const col = table.columns.find((x) => x.name === c.key);
      const p = paramName(c.key);
      const unique = Boolean(col?.primary_key) && primaryKey(table).length === 1;
      return {
        name: queryName(table, 'by_' + p),
        description: `One ${table.name} row by its ${c.key}`,
        sql: lines(
          `SELECT ${selectList(dialect, table, c.columns)}`,
          `FROM ${tableRef(dialect, table)}`,
          `WHERE ${ident(dialect, c.key)} = :${p}`,
        ),
        parameters: {
          [p]: { type: paramType(col?.type), required: true, description: `The ${c.key} to look up` },
        },
        tags: ['lookup'],
        extra: {},
        notes: unique ? [] : [`${c.key} is not the primary key: a call may answer more than one row.`],
      };
    },
  },
  {
    id: 'search',
    name: 'Search with optional filters',
    line: 'Filters a caller may leave out, each a typed parameter, in an order you pick.',
    category: 'read',
    chips: ['optional filters', 'typed parameters'],
    flow: ['Key', 'API', 'Database'],
    asks: ['filters', 'columns', 'order'],
    problem: (_table, c) =>
      c.filters.length ? undefined : 'Pick at least one column a caller may filter on.',
    build(dialect, table, c) {
      const { where, params } = optionalFilters(dialect, table, c.filters);
      const keyset = keysetFor(table, c);
      return {
        name: queryName(table, 'search'),
        description: `${table.name} rows, filtered by ${c.filters.join(', ')}`,
        sql: lines(
          `SELECT ${selectList(dialect, table, withKeyset(table, c.columns, keyset))}`,
          `FROM ${tableRef(dialect, table)}`,
          `WHERE ${where.join('\n  AND ')}`,
          !keyset && c.order && `ORDER BY ${ident(dialect, c.order)}${c.descending ? ' DESC' : ''}`,
        ),
        parameters: params,
        tags: ['search'],
        keyset,
        extra: {},
        notes:
          c.filters.length > 3
            ? ['Each optional filter is in every run: with many, check the plan against your indexes.']
            : [],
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
    build(dialect, table, c) {
      const m = measureSql(dialect, c.measure);
      const [, column] = c.measure.split(':');
      return {
        name: queryName(table, column ? `${c.measure.split(':')[0]}_${paramName(column)}` : 'count'),
        description: `${m.label[0]!.toUpperCase()}${m.label.slice(1)} in ${table.name}`,
        sql: lines(`SELECT ${m.expr} AS value`, `FROM ${tableRef(dialect, table)}`),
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
    problem: (table, c) =>
      c.date
        ? undefined
        : table.columns.some(isDate)
          ? 'Pick the date column to count by.'
          : 'This table has no date or timestamp column to count by.',
    build(dialect, table, c) {
      const m = measureSql(dialect, c.measure);
      const day = dayOf(dialect, ident(dialect, c.date));
      return {
        name: queryName(table, 'per_day'),
        description: `${m.label[0]!.toUpperCase()}${m.label.slice(1)} in ${table.name} per day, by ${c.date}`,
        sql: lines(
          `SELECT ${day} AS day, ${m.expr} AS value`,
          `FROM ${tableRef(dialect, table)}`,
          `WHERE ${ident(dialect, c.date)} >= :date_from AND ${ident(dialect, c.date)} < :date_to`,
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
    problem: (table, c) =>
      keysetFor(table, c)
        ? undefined
        : 'Pick a column to order by: this table has no primary key to page on.',
    build(dialect, table, c) {
      const keyset = keysetFor(table, c);
      const columns = withKeyset(table, c.columns, keyset);
      return {
        name: queryName(table, 'partner_feed'),
        description: `${table.name} for partners, personal columns masked`,
        sql: lines(`SELECT ${selectList(dialect, table, columns)}`, `FROM ${tableRef(dialect, table)}`),
        parameters: {},
        tags: ['partner'],
        keyset,
        mask: c.masked
          .filter((m) => columns.includes(m))
          .map((column) => ({ column, action: 'mask' as const })),
        collection: 'partner',
        extra: { rate_limit: '60/minute' },
        notes: [
          'Then, in Access, make a role granted the “partner” collection, and a key from it to hand over.',
        ],
      };
    },
  },
  {
    id: 'agent-tool',
    name: 'Agent tool',
    line: 'A described query an AI agent calls over MCP, with what each column means.',
    category: 'agents',
    chips: ['MCP tool', 'descriptions'],
    flow: ['Agent', 'MCP', 'API', 'Database'],
    asks: ['columns', 'filters'],
    build(dialect, table, c) {
      const { where, params } = optionalFilters(dialect, table, c.filters);
      const described = Object.fromEntries(
        table.columns
          .filter((col) => c.columns.includes(col.name) && col.description)
          .map((col) => [col.name, col.description!]),
      );
      const missing = c.columns.filter((n) => !described[n]);
      return {
        name: queryName(table, 'lookup_tool'),
        description:
          table.description ||
          `Rows of ${table.name}${c.filters.length ? `, optionally filtered by ${c.filters.join(', ')}` : ''}`,
        sql: lines(
          `SELECT ${selectList(dialect, table, c.columns)}`,
          `FROM ${tableRef(dialect, table)}`,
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
        ],
      };
    },
  },
  {
    id: 'nightly-export',
    name: 'Nightly export',
    line: 'A query to export on a schedule, as CSV or Parquet, to S3 or a folder - optionally only what changed.',
    category: 'delivery',
    chips: ['export', 'schedule'],
    flow: ['Schedule', 'API', 'Database', 'S3'],
    asks: ['columns', 'since'],
    build(dialect, table, c) {
      return {
        name: queryName(table, 'export'),
        description: `${table.name} for export${c.date ? `, changed since a day` : ''}`,
        sql: lines(
          `SELECT ${selectList(dialect, table, c.columns)}`,
          `FROM ${tableRef(dialect, table)}`,
          c.date && `WHERE (:since IS NULL OR ${ident(dialect, c.date)} >= :since)`,
        ),
        parameters: (c.date
          ? { since: dateParam('Only rows changed since this day, YYYY-MM-DD', false) }
          : {}) as Record<string, ParamRule>,
        tags: ['export'],
        extra: {},
        notes: ['Then schedule it in Delivery, Exports: where it goes, the format, and when.'],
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
    columns: table.columns.map((c) => c.name),
    key: pk[0] ?? table.columns[0]?.name ?? '',
    filters: template.id === 'search' ? others.slice(0, 2).map((c) => c.name) : [],
    order:
      template.id === 'search' && firstDate ? firstDate : pk.length ? '' : (table.columns[0]?.name ?? ''),
    descending: template.id === 'search' && Boolean(firstDate),
    measure: '',
    date: template.id === 'time-series' ? firstDate : '',
    masked: table.columns.filter((c) => PERSONAL.test(c.name)).map((c) => c.name),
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
