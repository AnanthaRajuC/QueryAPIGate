import type { QueryVersion, QueryVersionInput } from './api';

// A query with steps (ADR 0040): what each step's SQL uses, read the way the server reads it (steps.py) - :name is a
// parameter the call passes, :person.id a column of an earlier step's row, :contact.kind a field of the item a
// for_each step runs for. For the editor's links between steps, and the SQL tab's.

export type QueryStep = NonNullable<QueryVersion['steps']>[number];
export type Returns = 'one' | 'many' | 'none';

/** A step as the editor holds it: `key` keeps its card while steps move; numbers stay text until saved. */
export interface StepDraft {
  key: number;
  name: string;
  sql: string;
  returns: Returns;
  forEach: string;
  as: string;
  maxAffectedRows: string;
}

// string literals, quoted names, comments and :: casts are skipped, as the server's marker reading does
const MARKER =
  /('(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|--[^\n]*|\/\*[\s\S]*?\*\/|::)|:([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?/g;

/** Each marker in the SQL once, in order: :name, or :step.column. */
export function markers(sql: string): { name: string; field?: string }[] {
  const seen = new Map<string, { name: string; field?: string }>();
  for (const m of sql.matchAll(MARKER)) {
    if (m[1] !== undefined) continue;
    const key = m[3] === undefined ? m[2]! : `${m[2]}.${m[3]}`;
    if (!seen.has(key)) seen.set(key, m[3] === undefined ? { name: m[2]! } : { name: m[2]!, field: m[3] });
  }
  return [...seen.values()];
}

/** Where a value a step uses comes from: the call's parameters, an earlier step's row, the item it runs for - or
 *  nowhere it can (a later step's, or no step's): the server refuses that when it's saved. */
export type Use =
  | { marker: string; kind: 'parameter'; name: string }
  | { marker: string; kind: 'step'; step: string; column: string }
  | { marker: string; kind: 'item'; list: string; field: string }
  | { marker: string; kind: 'unknown'; name: string };

interface StepLike {
  name: string;
  sql: string;
  for_each?: string | null;
  as?: string | null;
}

/** What each step uses, and where each value comes from. */
export function stepUses(steps: StepLike[]): Use[][] {
  return steps.map((step, i) => {
    const earlier = new Set(steps.slice(0, i).map((s) => s.name));
    const item = step.for_each ? step.as || step.for_each : null;
    return markers(step.sql).map(({ name, field }): Use => {
      if (field === undefined) return { marker: `:${name}`, kind: 'parameter', name };
      const marker = `:${name}.${field}`;
      if (item && name === item) return { marker, kind: 'item', list: step.for_each!, field };
      if (earlier.has(name)) return { marker, kind: 'step', step: name, column: field };
      return { marker, kind: 'unknown', name };
    });
  });
}

/** The call's parameters the steps use, in order of first use. */
export function stepParameters(steps: StepLike[]): string[] {
  const seen = new Set<string>();
  for (const uses of stepUses(steps))
    for (const use of uses) if (use.kind === 'parameter') seen.add(use.name);
  return [...seen];
}

let nextKey = 1;

/** A new, empty step - named step1, step2, ... after those there are. */
export function newStep(existing: StepDraft[], sql = ''): StepDraft {
  const names = new Set(existing.map((s) => s.name));
  let n = existing.length + 1;
  while (names.has(`step${n}`)) n += 1;
  return {
    key: nextKey++,
    name: `step${n}`,
    sql,
    returns: 'many',
    forEach: '',
    as: '',
    maxAffectedRows: '',
  };
}

/** A saved version's steps, as the editor holds them. */
export function draftsOf(steps: QueryStep[]): StepDraft[] {
  return steps.map((s) => ({
    key: nextKey++,
    name: s.name,
    sql: s.sql,
    returns: (s.returns ?? 'many') as Returns,
    forEach: s.for_each ?? '',
    as: s.as && s.as !== s.for_each ? s.as : '',
    maxAffectedRows: s.max_affected_rows ? String(s.max_affected_rows) : '',
  }));
}

/** The steps as a version stores them - optional fields only when set. Numbers the server checks: text that isn't
 *  one is sent as it is, to be refused by name. */
export function stepsBody(drafts: StepDraft[]): NonNullable<QueryVersionInput['steps']> {
  return drafts.map((d) => {
    const step: QueryStep = { name: d.name.trim(), sql: d.sql, returns: d.returns };
    if (d.forEach) step.for_each = d.forEach;
    if (d.forEach && d.as.trim()) step.as = d.as.trim();
    const ceiling = d.maxAffectedRows.trim();
    if (ceiling) step.max_affected_rows = /^\d+$/.test(ceiling) ? Number(ceiling) : (ceiling as never);
    return step;
  });
}

/** The parameters that are lists of objects - what a step's for_each can name - from the parameters' JSON text. */
export function objectLists(paramsText: string): string[] {
  try {
    const parsed = JSON.parse(paramsText || '{}') as Record<string, unknown>;
    return Object.entries(parsed)
      .filter(([, rule]) => {
        const r = rule as { type?: string; items?: unknown } | null;
        return (
          typeof r === 'object' &&
          r !== null &&
          (r.type === 'list' || r.type === 'array') &&
          typeof r.items === 'object' &&
          r.items !== null
        );
      })
      .map(([name]) => name);
  } catch {
    return [];
  }
}
