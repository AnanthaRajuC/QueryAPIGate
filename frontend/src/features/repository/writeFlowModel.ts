import type { QueryFlow, QueryVersion } from './api';

// Query flow for an API that writes, or runs steps (writeFlow.tsx draws it): which value goes into which column. What
// the call sends (its parameters; a list's fields apart), each statement in the order it runs - a step (ADR 0040), a
// writable CTE, or the one statement - with a row per column it sets and per condition, and what the call gets back.
// From GET .../flow (sqlflow.describe_flow's `changes`, describe_steps), best effort.
//
// Ids, one per line end: p:<parameter> or p:<list>.<field>, r:<statement>:<row>, g:<statement>.<column>, o:<n>.

export type WfField = {
  id: string;
  name: string;
  type?: string | null;
  required: boolean;
  /** bound from the signed-in caller's token, not sent by the call */
  claim?: string;
  used: boolean;
};
export type WfInput = { id: string; list: string | null; hint: string; fields: WfField[] };
export type WfRow = {
  id: string;
  kind: 'set' | 'where' | 'use';
  /** the column set, or the clause a condition or a value is in */
  label: string;
  value: string;
};
export type WfStatement = {
  id: string;
  n: number;
  /** its step's name, or its CTE's; null for a lone statement */
  name: string | null;
  cte: boolean;
  /** INSERT, UPDATE...; null for a read */
  writes: string | null;
  table: string | null;
  /** the tables it reads beside the one it writes */
  reads: string[];
  forEach: { list: string; as: string; max?: number } | null;
  notes: string[];
  /** an UPDATE or DELETE with no filter: it changes every row */
  everyRow: boolean;
  rows: WfRow[];
  gives: { id: string; name: string; expression: string | null }[];
  error: string | null;
};
export type WfEdge = { from: string; to: string; kind: 'in' | 'loop' | 'out' };
export type WfModel = {
  inputs: WfInput[];
  statements: WfStatement[];
  /** the statement whose rows are the answer */
  answers: string;
  outputs: { id: string; name: string; type?: string }[];
  transaction: boolean;
  edges: WfEdge[];
};

type Change = QueryFlow['changes'][number];
type Use = { row: WfRow; parameters: string[]; sources: string[] };

/** Whether a version's flow is drawn as a write: it has steps, or its statement changes data. */
export const isWriteFlow = (flow: QueryFlow) => Boolean(flow.steps || flow.changes?.length);

const tableName = (t: { schema?: string | null; table: string }) =>
  t.schema ? `${t.schema}.${t.table}` : t.table;
const unique = (names: string[]) => [...new Set(names)];
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The `:name` and `:name.field` markers in SQL whose analysis gives none (an H2 or JDBC read); never a `::cast`. */
const markers = (sql: string) =>
  unique([...sql.matchAll(/(?<![:\w]):([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)/g)].map((m) => m[1]!));

/** A change's rows: each column it sets, each condition, what it does on a conflict. */
function changeUses(change: Change, id: string): Use[] {
  const uses: Use[] = change.columns.map((c, i) => ({
    row: {
      id: `r:${id}:s${i}`,
      kind: 'set',
      label: c.name ?? `column ${i + 1}`,
      value: c.value ?? 'from what it reads',
    },
    parameters: c.parameters,
    sources: c.sources,
  }));
  change.where.forEach((w, i) =>
    uses.push({
      row: { id: `r:${id}:w${i}`, kind: 'where', label: i ? 'and' : 'where', value: w.text },
      parameters: w.parameters,
      sources: w.sources,
    }),
  );
  if (change.conflict)
    uses.push({
      row: { id: `r:${id}:c`, kind: 'use', label: 'if it exists', value: change.conflict.text },
      parameters: change.conflict.parameters,
      sources: [],
    });
  return uses;
}

/** A row for each other place a parameter is used (a read's filter, a LIMIT), the same text once. */
function otherUses(parameters: QueryFlow['parameters'], covered: Set<string>, id: string): Use[] {
  const uses: Use[] = [];
  parameters
    .filter((p) => !covered.has(p.name))
    .forEach((p) => {
      const at = uses.find((u) => u.row.value === p.text && u.row.label === p.clause.toLowerCase());
      if (at) at.parameters.push(p.name);
      else
        uses.push({
          row: {
            id: `r:${id}:u${uses.length}`,
            kind: p.clause === 'WHERE' ? 'where' : 'use',
            label: p.clause.toLowerCase(),
            value: p.text,
          },
          parameters: [p.name],
          sources: [],
        });
    });
  return uses;
}

export function writeFlowModel(flow: QueryFlow, v: QueryVersion): WfModel {
  const statements: WfStatement[] = [];
  const edges: WfEdge[] = [];
  const used = new Set<string>();
  const link = (from: string, to: string, kind: WfEdge['kind']) => {
    if (!edges.some((e) => e.from === from && e.to === to)) edges.push({ from, to, kind });
  };
  // an earlier step by the name its values carry, :person.id; a CTE by the name the SQL reads it by, p.id - never a
  // step for that one: a table may have a step's name
  const givenBy = (name: string, column: string, cte: boolean) =>
    statements.find((s) => s.cte === cte && s.name === name)?.gives.find((g) => same(g.name, column))?.id;

  const add = (
    s: Omit<WfStatement, 'id' | 'n' | 'rows' | 'gives'>,
    uses: (id: string) => Use[],
    gives: { name: string; expression: string | null }[],
  ) => {
    const n = statements.length + 1;
    const id = `s:${n}`;
    const found = uses(id);
    found.forEach(({ row, parameters, sources }) => {
      parameters.forEach((name) => {
        const [head, field] = name.split('.') as [string, string | undefined];
        const step = field === undefined ? undefined : givenBy(head, field, false);
        if (step) return link(step, row.id, 'loop');
        const at = field === undefined ? head : `${s.forEach?.list ?? head}.${field}`;
        used.add(at);
        link(`p:${at}`, row.id, 'in');
      });
      // a writable CTE's column (p.id), read by a later part of the statement
      sources.forEach((source) => {
        const dot = source.lastIndexOf('.');
        const from = givenBy(source.slice(0, dot), source.slice(dot + 1), true);
        if (from) link(from, row.id, 'loop');
      });
    });
    statements.push({
      ...s,
      id,
      n,
      rows: found.map((u) => u.row),
      gives: gives.map((g) => ({ ...g, id: `g:${id}.${g.name}` })),
    });
  };
  const plain = (names: string[]) => names.map((name) => ({ name, expression: null }));
  const coveredBy = (changes: Change[]) =>
    new Set(
      changes.flatMap((c) => [
        ...c.columns.flatMap((x) => x.parameters),
        ...c.where.flatMap((x) => x.parameters),
        ...(c.conflict?.parameters ?? []),
      ]),
    );
  const readsBeside = (sources: QueryFlow['sources'], table: string | null) =>
    unique(sources.map(tableName)).filter((t) => t !== table);
  const everyRow = (c: Change, reads: string[]) =>
    (c.operation === 'UPDATE' || c.operation === 'DELETE') && !c.where.length && !reads.length;

  if (flow.steps) {
    flow.steps.forEach((step) => {
      const def = v.steps?.find((s) => s.name === step.name);
      const changes = step.changes ?? [];
      // a writable CTE inside a step: the step is its last change, and says which others it makes
      const change = changes[changes.length - 1];
      const table = change
        ? tableName(change)
        : step.writes && step.sources[0]
          ? tableName(step.sources[0])
          : null;
      const others = changes.slice(0, -1).map((c) => `also ${c.operation} on ${tableName(c)}`);
      const reads = readsBeside(step.sources, table).filter(
        (t) => !changes.slice(0, -1).some((c) => tableName(c) === t),
      );
      const list = step.for_each ?? null;
      const max = def?.max_affected_rows;
      add(
        {
          name: step.name,
          cte: false,
          writes: step.writes,
          table,
          reads,
          forEach: list ? { list, as: step.as ?? list, max: v.parameters[list]?.max_items } : null,
          notes: [
            ...others,
            ...(change?.rows && change.rows > 1 ? [`${change.rows} rows, the first shown`] : []),
            ...(max != null
              ? [`changes at most ${max} row${max === 1 ? '' : 's'}, or the call is undone`]
              : []),
            // of an INSERT of one row, that goes without saying
            ...(def?.returns === 'one' && change?.rows !== 1 ? ['must give exactly one row'] : []),
          ],
          everyRow: Boolean(change && everyRow(change, reads)),
          // why it couldn't be analyzed matters only when there is nothing else to show
          error: change ? null : step.error,
        },
        (id) => {
          const uses = change ? changeUses(change, id) : [];
          const covered = coveredBy(change ? [change] : []);
          const rest = otherUses(step.parameters, covered, id);
          const known = new Set([...covered, ...step.parameters.map((p) => p.name)]);
          const missed = markers(def?.sql ?? '').filter((name) => !known.has(name));
          return [
            ...uses,
            ...rest,
            ...missed.map((name, i): Use => ({
              row: { id: `r:${id}:m${i}`, kind: 'use', label: 'uses', value: `:${name}` },
              parameters: [name],
              sources: [],
            })),
          ];
        },
        change?.gives.length
          ? plain(change.gives)
          : step.outputs.length
            ? step.outputs.map(({ name, expression }) => ({ name, expression }))
            : plain(step.gives),
      );
    });
  } else {
    const changes = flow.changes;
    const covered = coveredBy(changes);
    const reading = changes[changes.length - 1]!.cte !== null; // WITH p AS (INSERT ...) SELECT ...: it ends in a read
    const written = changes.map(tableName);
    changes.forEach((c, i) => {
      const last = i === changes.length - 1;
      const reads =
        last && !reading ? readsBeside(flow.sources, null).filter((t) => !written.includes(t)) : [];
      add(
        {
          name: c.cte,
          cte: c.cte !== null,
          writes: c.operation,
          table: tableName(c),
          reads,
          forEach: null,
          notes: c.rows && c.rows > 1 ? [`${c.rows} rows, the first shown`] : [],
          everyRow: everyRow(c, reads),
          error: null,
        },
        (id) => [...changeUses(c, id), ...(last && !reading ? otherUses(flow.parameters, covered, id) : [])],
        plain(c.gives),
      );
    });
    if (reading) {
      const ctes = changes.map((c) => c.cte!);
      add(
        {
          name: null,
          cte: false,
          writes: null,
          table: null,
          reads: readsBeside(flow.sources, null).filter((t) => !written.includes(t)),
          forEach: null,
          notes: [],
          everyRow: false,
          error: null,
        },
        (id) => [
          ...flow.reads
            .filter((r) => ctes.includes(r))
            .map((r, i): Use => ({
              row: { id: `r:${id}:f${i}`, kind: 'use', label: 'reads', value: r },
              parameters: [],
              sources: statements.find((s) => s.name === r)!.gives.map((g) => `${r}.${g.name}`),
            })),
          ...otherUses(flow.parameters, covered, id),
        ],
        flow.outputs.map(({ name, expression }) => ({ name, expression })),
      );
    }
  }

  const answering =
    statements.find((s) => flow.steps && v.result && s.name === v.result) ??
    statements[statements.length - 1]!;
  const described = v.result_columns && !v.result_columns.error ? v.result_columns.columns : [];
  const outputs = (
    described.length
      ? described.map((c) => ({
          name: c.name,
          type: c.kind && c.kind !== 'unknown' ? c.kind : (c.db_type ?? undefined),
        }))
      : answering.gives.map((g) => ({ name: g.name, type: undefined }))
  ).map((o, i) => ({ ...o, id: `o:${i}` }));
  outputs.forEach((o) => {
    const from =
      answering.gives.find((g) => same(g.name, o.name)) ?? answering.gives.find((g) => g.name === '*');
    if (from) link(from.id, o.id, 'out');
  });

  // what the call sends: its plain values together, then each list with the fields of its items
  const values: WfField[] = [];
  const lists: WfInput[] = [];
  Object.entries(v.parameters).forEach(([name, rule]) => {
    const fields = rule.items && typeof rule.items === 'object' ? Object.entries(rule.items) : [];
    if (!fields.length) {
      values.push({
        id: `p:${name}`,
        name,
        type: rule.type,
        required: rule.required,
        claim: rule.from_claim,
        used: used.has(name),
      });
      return;
    }
    const min = rule.min_items ?? 0;
    const count = rule.max_items != null ? `${min} to ${rule.max_items} items` : 'a list of items';
    lists.push({
      id: `in:${name}`,
      list: name,
      hint: `${count}${rule.required ? ', required' : ''}`,
      fields: fields.map(([field, item]) => ({
        id: `p:${name}.${field}`,
        name: field,
        type: item.type,
        required: item.required,
        used: used.has(`${name}.${field}`),
      })),
    });
  });
  const inputs: WfInput[] = [
    ...(values.length ? [{ id: 'in', list: null, hint: '', fields: values }] : []),
    ...lists,
  ];
  return {
    inputs,
    statements,
    answers: answering.id,
    outputs,
    transaction: Boolean(flow.steps),
    edges,
  };
}

/** What lights up when a line's end, a box or a statement is pointed at: it, and whatever its lines reach. */
export function wfRelated(model: WfModel, id: string): Set<string> {
  const within = new Set([id]);
  model.inputs.filter((i) => i.id === id).forEach((i) => i.fields.forEach((f) => within.add(f.id)));
  model.statements
    .filter((s) => s.id === id)
    .forEach((s) => [...s.rows, ...s.gives].forEach((x) => within.add(x.id)));
  const lit = new Set(within);
  model.edges.forEach((e) => {
    if (within.has(e.from)) lit.add(e.to);
    if (within.has(e.to)) lit.add(e.from);
  });
  return lit;
}
