import {
  columnOf,
  fromLines,
  ident,
  lines,
  makeSource,
  paramName,
  paramType,
  selectList,
  tableLabel,
  type Join,
  type ParamRule,
  type Source,
  type SourceColumn,
  type Table,
} from '@/features/templates/templates';

// The API Designer's Build: a query put together from choices - a table and what is joined to it, its columns or its
// totals, filters, order and a limit - instead of written. It writes the SQL; a value a caller gives is a :name
// parameter, never text in the SQL. A fixed value is the author's own, quoted as a literal. "Edit as SQL" takes
// the SQL on to the editor; nothing reads SQL back into choices.

export type Op = '=' | '<>' | '>' | '>=' | '<' | '<=' | 'contains' | 'starts' | 'null' | 'notnull';

export const OPS: { op: Op; label: string }[] = [
  { op: '=', label: 'is' },
  { op: '<>', label: 'is not' },
  { op: '>', label: 'is more than' },
  { op: '>=', label: 'is at least' },
  { op: '<', label: 'is less than' },
  { op: '<=', label: 'is at most' },
  { op: 'contains', label: 'contains' },
  { op: 'starts', label: 'starts with' },
  { op: 'null', label: 'is empty' },
  { op: 'notnull', label: 'is not empty' },
];

/** Where a filter's value comes from: the caller, who must or may give it, or the query itself. */
export type ValueFrom = 'required' | 'optional' | 'fixed';

export interface Filter {
  column: string;
  op: Op;
  from: ValueFrom;
  /** A fixed value, as typed. */
  value: string;
}

export type Fn = 'count' | 'count_distinct' | 'sum' | 'avg' | 'min' | 'max';

export const FNS: { fn: Fn; label: string }[] = [
  { fn: 'count', label: 'Count' },
  { fn: 'count_distinct', label: 'Count distinct' },
  { fn: 'sum', label: 'Sum' },
  { fn: 'avg', label: 'Average' },
  { fn: 'min', label: 'Lowest' },
  { fn: 'max', label: 'Highest' },
];

/** A total: `column` '' counts rows. */
export interface Total {
  fn: Fn;
  column: string;
}

/** A sort: a column's id - with totals, a grouped column's, or `total:<n>`. */
export interface Sort {
  column: string;
  descending: boolean;
}

export interface BuilderState {
  /** The table, as tableLabel() names it. */
  table: string;
  joins: Join[];
  columns: string[];
  /** Totals instead of rows: grouped by `group`. */
  summarize: boolean;
  group: string[];
  totals: Total[];
  filters: Filter[];
  order: Sort[];
  limit: string;
}

export interface BuiltQuery {
  sql: string;
  parameters: Record<string, ParamRule>;
  /** Why these choices make no query yet. */
  problem?: string;
}

export function newBuilder(table: Table): BuilderState {
  return {
    table: tableLabel(table),
    joins: [],
    columns: table.columns.map((c) => c.name),
    summarize: false,
    group: [],
    totals: [{ fn: 'count', column: '' }],
    filters: [],
    order: [],
    limit: '',
  };
}

/** A filter on a column, as it starts: what a caller must give, compared as the column's type suggests. */
export function newFilter(col: SourceColumn): Filter {
  return { column: col.id, op: '=', from: 'required', value: '' };
}

export const needsValue = (op: Op) => op !== 'null' && op !== 'notnull';
const textOnly = (op: Op) => op === 'contains' || op === 'starts';

/** '%' + value + '%': each dialect joins text its own way. */
function likePattern(dialect: string | undefined, value: string, op: Op) {
  const parts = op === 'contains' ? ["'%'", value, "'%'"] : [value, "'%'"];
  return dialect === 'mysql' ? `CONCAT(${parts.join(', ')})` : parts.join(' || ');
}

/** A fixed value as an SQL literal for the column: a number as it is, a boolean as TRUE/FALSE, text quoted - a
 * backslash doubled too where the dialect reads one as an escape (MySQL, ClickHouse). */
function literal(
  dialect: string | undefined,
  col: SourceColumn,
  op: Op,
  value: string,
): string | { problem: string } {
  const type = textOnly(op) ? 'str' : paramType(col.type);
  const v = value.trim();
  if (type === 'int' || type === 'float') {
    if (!/^-?\d+(\.\d+)?$/.test(v))
      return { problem: `${col.out} ${opLabel(op)} a number: “${value}” isn’t one.` };
    return v;
  }
  if (type === 'bool') {
    if (!/^(true|false)$/i.test(v)) return { problem: `${col.out} ${opLabel(op)} true or false.` };
    return v.toUpperCase();
  }
  const escaped = dialect === 'mysql' || dialect === 'clickhouse' ? value.replace(/\\/g, '\\\\') : value;
  return `'${escaped.replace(/'/g, "''")}'`;
}

const opLabel = (op: Op) => OPS.find((o) => o.op === op)!.label;

/** A parameter's name for a filter: the column's, with what the comparison says - unique in the query. */
function filterParam(col: SourceColumn, op: Op, taken: Set<string>) {
  const suffix: Partial<Record<Op, string>> = {
    '<>': '_not',
    '>': '_over',
    '>=': '_min',
    '<': '_under',
    '<=': '_max',
    contains: '_contains',
    starts: '_prefix',
  };
  const stem = paramName(col.out) + (suffix[op] ?? '');
  let name = stem;
  for (let n = 2; taken.has(name); n++) name = `${stem}_${n}`;
  taken.add(name);
  return name;
}

/** What a filter writes, and the parameter it takes. */
function whereOf(dialect: string | undefined, src: Source, f: Filter, taken: Set<string>) {
  const col = columnOf(src, f.column);
  if (!col) return { problem: 'A filter’s column is no longer in the query: remove it.' };
  if (!needsValue(f.op)) return { sql: `${col.expr} IS ${f.op === 'notnull' ? 'NOT ' : ''}NULL` };
  const compare = (value: string) =>
    textOnly(f.op) ? `${col.expr} LIKE ${likePattern(dialect, value, f.op)}` : `${col.expr} ${f.op} ${value}`;
  if (f.from === 'fixed') {
    const value = literal(dialect, col, f.op, f.value);
    if (typeof value !== 'string') return value;
    return { sql: compare(value) };
  }
  const name = filterParam(col, f.op, taken);
  const rule: ParamRule = {
    type: textOnly(f.op) ? 'str' : paramType(col.type),
    required: f.from === 'required',
    description: `Rows whose ${col.out} ${opLabel(f.op)} this${f.from === 'optional' ? ' (leave out for all)' : ''}`,
  };
  const test = compare(':' + name);
  return { sql: f.from === 'optional' ? `(:${name} IS NULL OR ${test})` : test, name, rule };
}

/** A total's SQL and the name of its column in the result. */
function totalOf(src: Source, t: Total) {
  const col = t.column ? columnOf(src, t.column) : undefined;
  if (t.column && !col) return null;
  const expr =
    t.fn === 'count'
      ? `COUNT(${col ? col.expr : '*'})`
      : t.fn === 'count_distinct'
        ? `COUNT(DISTINCT ${col?.expr ?? '*'})`
        : `${t.fn.toUpperCase()}(${col?.expr ?? '*'})`;
  const name = t.fn === 'count' && !col ? 'count' : `${t.fn}_${paramName(col?.out ?? 'rows')}`;
  return { expr, name };
}

/** The totals' result names, unique: the second count is count_2. */
export function totalNames(src: Source, totals: Total[]) {
  const seen = new Set<string>();
  return totals.map((t) => {
    const stem = totalOf(src, t)?.name ?? 'total';
    let name = stem;
    for (let n = 2; seen.has(name); n++) name = `${stem}_${n}`;
    seen.add(name);
    return name;
  });
}

export function buildQuery(dialect: string | undefined, tables: Table[], b: BuilderState): BuiltQuery {
  const table = tables.find((t) => tableLabel(t) === b.table);
  if (!table) return { sql: '', parameters: {}, problem: 'Pick a table.' };
  const src = makeSource(dialect, table, b.joins);

  // what it answers
  let select: string;
  let groupBy: string | undefined;
  const names = totalNames(src, b.totals);
  if (b.summarize) {
    if (!b.totals.length && !b.group.length)
      return { sql: '', parameters: {}, problem: 'Add a total, or a column to group by.' };
    const grouped = src.columns.filter((c) => b.group.includes(c.id));
    const totals = b.totals.map((t, i) => {
      const total = totalOf(src, t);
      return total ? `${total.expr} AS ${ident(dialect, names[i]!)}` : null;
    });
    if (totals.some((t) => t === null))
      return { sql: '', parameters: {}, problem: 'A total’s column is no longer in the query: remove it.' };
    select = [
      ...grouped.map((c) => (c.out === c.name ? c.expr : `${c.expr} AS ${ident(dialect, c.out)}`)),
      ...(totals as string[]),
    ].join(', ');
    if (grouped.length) groupBy = grouped.map((c) => c.expr).join(', ');
  } else {
    if (!b.columns.length) return { sql: '', parameters: {}, problem: 'Pick at least one column.' };
    select = selectList(dialect, src, b.columns);
  }

  // filters
  const taken = new Set<string>();
  const where: string[] = [];
  const parameters: Record<string, ParamRule> = {};
  for (const f of b.filters) {
    const w = whereOf(dialect, src, f, taken);
    if ('problem' in w && w.problem) return { sql: '', parameters: {}, problem: w.problem };
    if ('sql' in w && w.sql) where.push(w.sql);
    if ('name' in w && w.name) parameters[w.name] = w.rule;
  }

  // order
  const order: string[] = [];
  for (const s of b.order) {
    let expr: string | undefined;
    if (s.column.startsWith('total:')) {
      const name = names[Number(s.column.slice(6))];
      expr = b.summarize && name ? ident(dialect, name) : undefined;
    } else {
      const col = columnOf(src, s.column);
      if (col && (!b.summarize || b.group.includes(col.id)))
        expr = b.summarize && col.out !== col.name ? ident(dialect, col.out) : col.expr;
    }
    if (!expr)
      return { sql: '', parameters: {}, problem: 'A sort’s column is no longer in the result: remove it.' };
    order.push(expr + (s.descending ? ' DESC' : ''));
  }

  const limit = b.limit.trim();
  if (limit && !/^[1-9]\d*$/.test(limit))
    return { sql: '', parameters: {}, problem: 'The limit is a whole number of rows, 1 or more.' };

  return {
    sql: lines(
      `SELECT ${select}`,
      ...fromLines(dialect, src),
      where.length > 0 && `WHERE ${where.join('\n  AND ')}`,
      groupBy && `GROUP BY ${groupBy}`,
      order.length > 0 && `ORDER BY ${order.join(', ')}`,
      limit && `LIMIT ${limit}`,
    ),
    parameters,
  };
}

/** The builder with `join` added: its columns in the result, but the key it joins on, which the row has already. */
export function withJoin(table: Table, b: BuilderState, join: Join): BuilderState {
  const joins = [...b.joins, join];
  const added = makeSource(undefined, table, joins)
    .columns.filter((c) => c.alias === join.alias && c.name !== join.on.to)
    .map((c) => c.id);
  return { ...b, joins, columns: b.summarize ? b.columns : [...b.columns, ...added] };
}

/** The builder without the join `alias`, what was joined through it, and every choice that named their columns. */
export function withoutJoin(b: BuilderState, alias: string): BuilderState {
  const gone = new Set([alias]);
  b.joins.forEach((j) => {
    if (gone.has(j.from)) gone.add(j.alias);
  });
  // a joined column's id is alias.name; the base's are bare names
  const keep = (id: string) => !id.includes('.') || !gone.has(id.slice(0, id.indexOf('.')));
  return {
    ...b,
    joins: b.joins.filter((j) => !gone.has(j.alias)),
    columns: b.columns.filter(keep),
    group: b.group.filter(keep),
    totals: b.totals.map((t) => (keep(t.column) ? t : { ...t, column: '' })),
    filters: b.filters.filter((f) => keep(f.column)),
    order: b.order.filter((o) => o.column.startsWith('total:') || keep(o.column)),
  };
}
