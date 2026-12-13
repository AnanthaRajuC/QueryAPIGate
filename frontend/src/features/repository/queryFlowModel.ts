import type { QueryFlow, QueryVersion } from './api';

// The Query flow diagram's boxes and lines (queryFlow.tsx draws them), from a version's SQL analysis (GET .../flow,
// sqlflow.describe_flow): the tables it reads and the columns it reads from each, its CTEs, its joins, its
// parameters, the query, and its result columns traced to where they come from. Ids: t:<table>, cte:<name>,
// j:<n>, p:<parameter>, q (the query), o:<n> (a result column).

export const QF_MAX = { tables: 10, joins: 8, outputs: 12, chips: 8 };

export type QfTable = { id: string; name: string; schema: string | null; columns: string[] };
export type QfCte = { id: string; name: string; reads: string[] };
export type QfJoin = { id: string; type: string; on: string; left: string; right: string };
export type QfParam = {
  id: string;
  name: string;
  type?: string | null;
  required: boolean;
  uses: { clause: string; text: string }[];
};
export type QfOutput = {
  id: string;
  name: string;
  sources: string[];
  expression: string | null;
  kind?: string;
};
export type QfEdge = { from: string; to: string; param?: boolean };
export type QfModel = {
  tables: QfTable[];
  moreTables: number;
  ctes: QfCte[];
  joins: QfJoin[];
  moreJoins: number;
  params: QfParam[];
  outputs: QfOutput[];
  moreOutputs: number;
  /** a SELECT * over these tables that the SQL doesn't spell out, when no described result columns name them */
  starOf: string[];
  clauses: string[];
  edges: QfEdge[];
};

/** The diagram's boxes and lines, or null when there is nothing to draw (no tables, no CTEs). */
export function queryFlowModel(flow: QueryFlow, v: QueryVersion): QfModel | null {
  const allTables = flow.sources.length
    ? flow.sources
    : flow.tables.map((table) => ({ table, schema: null, catalog: null }));
  const cteNames = new Set((flow.ctes ?? []).map((c) => c.name));
  // in the order the joins take them - the FROM table, then each one joined - so the lines cross least; the rest
  // (read in a subquery, or with no join) after them, as the SQL names them
  const chain: string[] = [];
  flow.joins.forEach((j) => [j.left, j.right].forEach((n) => chain.includes(n) || chain.push(n)));
  // a table only a CTE reads sits where that CTE does
  const viaCte = (name: string) => (flow.ctes ?? []).find((c) => c.reads.includes(name))?.name;
  const rank = (name: string) => {
    const at = chain.indexOf(name) >= 0 ? chain.indexOf(name) : chain.indexOf(viaCte(name) ?? '');
    return at >= 0 ? at : chain.length;
  };
  const realTables = allTables
    .filter((s) => !cteNames.has(s.table))
    .map((s, i) => ({ s, i }))
    .sort((a, b) => rank(a.s.table) - rank(b.s.table) || a.i - b.i)
    .map(({ s }) => s);
  if (!realTables.length && !cteNames.size) return null;
  const columnsOf = new Map((flow.columns ?? []).map((c) => [c.table, c.columns]));
  const tables: QfTable[] = realTables.slice(0, QF_MAX.tables).map((s) => ({
    id: 't:' + s.table,
    name: s.table,
    schema: [s.catalog, s.schema].filter(Boolean).join('.') || null,
    columns: columnsOf.get(s.table) ?? [],
  }));
  const ctes: QfCte[] = (flow.ctes ?? []).map((c) => ({ id: 'cte:' + c.name, name: c.name, reads: c.reads }));
  const nodeOf = (name: string) =>
    cteNames.has(name) ? 'cte:' + name : tables.some((t) => t.name === name) ? 't:' + name : null;
  const joins: QfJoin[] = flow.joins
    .slice(0, QF_MAX.joins)
    .map((j, i) => ({ id: `j:${i}`, type: j.type, on: j.on, left: j.left, right: j.right }));

  const declared = Object.entries(v.parameters ?? {});
  const uses = flow.parameters ?? [];
  const params: QfParam[] = [
    ...declared.map(([name]) => name),
    ...uses.map((u) => u.name).filter((n) => !(v.parameters ?? {})[n]),
  ]
    .filter((name, i, all) => all.indexOf(name) === i)
    .map((name) => {
      const spec = (v.parameters ?? {})[name];
      return {
        id: 'p:' + name,
        name,
        type: spec?.type,
        required: Boolean(spec?.required),
        uses: uses.filter((u) => u.name === name).map(({ clause, text }) => ({ clause, text })),
      };
    });

  const described = v.result_columns && !v.result_columns.error ? v.result_columns.columns : [];
  const typeOf = (c: { db_type?: string | null; kind?: string | null }) =>
    c.db_type ?? (c.kind && c.kind !== 'unknown' ? c.kind : undefined);
  const kindOf = new Map(described.map((c) => [c.name, typeOf(c)]));
  const traced = flow.outputs ?? [];
  const star = traced
    .filter((o) => o.name === '*')
    .flatMap((o) => o.sources.map((s) => s.split('.')[0] ?? s));
  let outputs: QfOutput[];
  let starOf: string[] = [];
  if (traced.length && !star.length) {
    outputs = traced.map((o, i) => ({ id: `o:${i}`, ...o, kind: kindOf.get(o.name) }));
  } else if (described.length) {
    // a SELECT * the SQL doesn't spell out - or no trace at all: the described columns, each from the one table
    // the * reads, when there is just one
    outputs = described.map((c, i) => ({
      id: `o:${i}`,
      name: c.name,
      sources: star.length === 1 ? [`${star[0]}.${c.name}`] : [],
      expression: null,
      kind: typeOf(c),
    }));
  } else {
    outputs = [];
    starOf = star;
  }
  const moreOutputs = Math.max(0, outputs.length - QF_MAX.outputs);
  outputs = outputs.slice(0, QF_MAX.outputs);

  const edges: QfEdge[] = [];
  const add = (from: string | null, to: string, param?: boolean) => {
    if (from && from !== to && !edges.some((e) => e.from === from && e.to === to))
      edges.push({ from, to, ...(param ? { param } : {}) });
  };
  ctes.forEach((c) => c.reads.forEach((r) => add(nodeOf(r), c.id)));
  const joined = new Set<string>();
  joins.forEach((j) => {
    add(nodeOf(j.left), j.id);
    add(nodeOf(j.right), j.id);
    add(j.id, 'q');
    joined.add(j.left);
    joined.add(j.right);
  });
  const reads = flow.reads?.length ? flow.reads : realTables.map((s) => s.table);
  reads.filter((r) => !joined.has(r)).forEach((r) => add(nodeOf(r), 'q'));
  // a table no line leaves yet (read in a subquery the joins don't show): straight into the query
  [...tables, ...ctes].forEach((n) => {
    if (!edges.some((e) => e.from === n.id)) add(n.id, 'q');
  });
  params.forEach((p) => add(p.id, 'q', true));
  outputs.forEach((o) => add('q', o.id));

  return {
    tables,
    moreTables: Math.max(0, realTables.length - tables.length),
    ctes,
    joins,
    moreJoins: Math.max(0, flow.joins.length - joins.length),
    params,
    outputs,
    moreOutputs,
    starOf,
    clauses: (flow.clauses ?? []).filter((c) => c !== 'JOIN' && c !== 'WITH'),
    edges,
  };
}

/** What lights up when a box (or a table's column, c:<table>.<column>) is pointed at: the boxes on the way its data
 * travels, and the table columns that feed it - or null for nothing to light (the query itself: everything). */
export function related(model: QfModel, id: string): { ids: Set<string>; columns: Set<string> } | null {
  if (id === 'q') return null;
  const down = (start: string) => {
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length) {
      const at = queue.shift()!;
      model.edges
        .filter((e) => e.from === at && !e.to.startsWith('o:'))
        .forEach((e) => {
          if (!seen.has(e.to)) {
            seen.add(e.to);
            queue.push(e.to);
          }
        });
    }
    return seen;
  };
  const up = (start: string) => {
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length) {
      const at = queue.shift()!;
      model.edges
        .filter((e) => e.to === at && !e.param)
        .forEach((e) => {
          if (!seen.has(e.from)) {
            seen.add(e.from);
            queue.push(e.from);
          }
        });
    }
    return seen;
  };
  const ids = new Set<string>();
  const columns = new Set<string>();
  const addAll = (s: Set<string>) => s.forEach((x) => ids.add(x));
  const tableOf = (source: string) => source.split('.')[0] ?? source;
  if (id.startsWith('o:')) {
    const output = model.outputs.find((o) => o.id === id);
    ids.add(id).add('q');
    output?.sources.forEach((s) => {
      columns.add(s);
      addAll(down('t:' + tableOf(s)));
    });
    // COUNT(*), RANK() OVER (...): no one column - computed over every row the query reads
    if (output && !output.sources.length) addAll(up('q'));
  } else if (id.startsWith('c:')) {
    const source = id.slice(2);
    columns.add(source);
    addAll(down('t:' + tableOf(source)));
    model.outputs.filter((o) => o.sources.includes(source)).forEach((o) => ids.add(o.id));
  } else if (id.startsWith('p:')) {
    ids.add(id).add('q');
  } else {
    // a table, a CTE or a join: where its data comes from and goes, the result columns made from it, and those
    // computed over every row (COUNT(*))
    addAll(up(id));
    addAll(down(id));
    const feeding = [...ids].filter((x) => x.startsWith('t:')).map((x) => x.slice(2));
    model.outputs
      .filter((o) => !o.sources.length || o.sources.some((s) => feeding.includes(tableOf(s))))
      .forEach((o) => ids.add(o.id));
  }
  return { ids, columns };
}
