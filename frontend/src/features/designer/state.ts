import { preferredPageSize, readPrefs } from '@/app/prefs';
import { onSignOut, RUN_HISTORY_KEY } from '@/auth/apiKey';
import type { MaskRule } from '@/features/access/maskRules';

import type { BuilderState } from './builder';

// The API Designer's working state, kept for the life of the page so leaving the screen and coming back finds the
// query where it was - as the classic UI, which only hides its tab, always did. Not persisted beyond the page.

export interface DesignerState {
  connection: string;
  database: string;
  format: string;
  sql: string;
  params: string;
  page: number;
  pageSize: number;
  timeout: string;
  mask: MaskRule[];
  /** A parameter's type as picked in the row under the editor; otherwise it's guessed from its value. */
  paramTypes: Record<string, ParamType>;
  /** The bound parameters as JSON, not as a row of inputs. */
  paramsAsJson: boolean;
  /** Written by hand, or put together in Build (builder.ts). */
  mode: 'sql' | 'build';
  builder: BuilderState | null;
  /** The SQL Build last wrote: SQL edited since is the author's own, and Build asks before replacing it. */
  builtSql: string;
}

const preferredFormat = () => readPrefs().format;

let saved: DesignerState | null = null;

export function loadDesignerState(): DesignerState {
  saved ??= {
    connection: '',
    database: '',
    format: preferredFormat(),
    sql: '',
    params: '',
    page: 1,
    pageSize: preferredPageSize(),
    timeout: '',
    mask: [],
    paramTypes: {},
    paramsAsJson: false,
    mode: 'sql',
    builder: null,
    builtSql: '',
  };
  return saved;
}

export function saveDesignerState(state: DesignerState) {
  saved = state;
}

/** For tests, and when someone signs out: start from a clean slate. */
export function resetDesignerState() {
  saved = null;
}
onSignOut(resetDesignerState);

// ---- Recent queries: this browser tab only, shared with the classic UI (ui.py RUN_HISTORY_KEY) ----

export interface HistoryEntry {
  sql: string;
  connection: string;
  format: string;
  status: number | null;
  rows: number | null;
  duration_ms: number | null;
}

const RUN_HISTORY_MAX = 20;

export function loadRunHistory(): HistoryEntry[] {
  try {
    return JSON.parse(sessionStorage.getItem(RUN_HISTORY_KEY) || '[]') as HistoryEntry[];
  } catch {
    return [];
  }
}

function store(list: HistoryEntry[]) {
  try {
    sessionStorage.setItem(RUN_HISTORY_KEY, JSON.stringify(list));
  } catch {
    // history is a convenience - nothing breaks without it
  }
}

/** A run starts: newest first, one entry per SQL + connection, outcome filled in by recordResult(). */
export function recordRun(sql: string, connection: string, format: string): HistoryEntry[] {
  const trimmed = sql.trim();
  if (!trimmed) return loadRunHistory();
  const list = loadRunHistory().filter((e) => !(e.sql === trimmed && e.connection === connection));
  list.unshift({ sql: trimmed, connection, format, status: null, rows: null, duration_ms: null });
  const capped = list.slice(0, RUN_HISTORY_MAX);
  store(capped);
  return capped;
}

export function recordResult(status: number, rows: number | null, durationMs: number | null): HistoryEntry[] {
  const list = loadRunHistory();
  if (!list.length) return list;
  list[0] = { ...list[0]!, status, rows, duration_ms: durationMs };
  store(list);
  return list;
}

// ---- "Parameterize": turn `col = literal` under a double-click into `col = :col` (ui.py paramizeCandidateAt) ----

const CANDIDATE_RE =
  /([A-Za-z_]\w*)\s*(=|!=|<>|<=|>=|<|>)\s*('(?:[^']|'')*'|(?:-?\d+(?:\.\d+)?|NULL|TRUE|FALSE)\b)/dgi;

export interface Candidate {
  name: string;
  valueText: string;
  absStart: number;
  absEnd: number;
}

export function candidateAt(text: string, clickStart: number, clickEnd: number): Candidate | null {
  const lineStart = text.lastIndexOf('\n', clickStart - 1) + 1;
  let lineEnd = text.indexOf('\n', clickEnd);
  if (lineEnd === -1) lineEnd = text.length;
  const line = text.slice(lineStart, lineEnd);
  const offset = clickStart - lineStart;
  const endOffset = clickEnd - lineStart;
  CANDIDATE_RE.lastIndex = 0;
  for (let m = CANDIDATE_RE.exec(line); m; m = CANDIDATE_RE.exec(line)) {
    const ident = m.indices![1]!;
    const value = m.indices![3]!;
    const hit = (offset < ident[1] && endOffset > ident[0]) || (offset < value[1] && endOffset > value[0]);
    if (hit)
      return { name: m[1]!, valueText: m[3]!, absStart: lineStart + value[0], absEnd: lineStart + value[1] };
  }
  return null;
}

export function literalToValue(text: string): unknown {
  if (/^null$/i.test(text)) return null;
  if (/^true$/i.test(text)) return true;
  if (/^false$/i.test(text)) return false;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  return text;
}

/** :name parameters in a Mongo find() document - string leaves that are exactly ":name" (ui.py mongoDocParams). */
export function mongoDocParams(text: string): string[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      const m = /^:([A-Za-z_]\w*)$/.exec(v);
      if (m && !out.includes(m[1]!)) out.push(m[1]!);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(doc);
  return out;
}

// ---- Bound parameters as a row of inputs: a value and a type each, kept as the JSON a run sends ----

/** A saved query's parameter types (params.py): what a value typed here is sent as, and what Save as API declares. */
export const PARAM_TYPES = ['str', 'int', 'float', 'bool'] as const;
export type ParamType = (typeof PARAM_TYPES)[number];

/** The type a typed value looks like: a whole number is an int, unless it starts with a 0 (a code, not a count). */
export function guessType(text: string): ParamType {
  const t = text.trim();
  if (/^-?(0|[1-9]\d*)$/.test(t)) return 'int';
  if (/^-?(0|[1-9]\d*)\.\d+$/.test(t)) return 'float';
  if (/^(true|false)$/i.test(t)) return 'bool';
  return 'str';
}

/** A JSON value's type, as a parameter: what a value set elsewhere (JSON, Parameterize, history) is. */
export function typeOfValue(value: unknown): ParamType {
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
  return 'str';
}

/** What a typed value is sent as. Text that isn't its type stays text, for the server to refuse with its own words. */
export function convert(text: string, type: ParamType): unknown {
  const t = text.trim();
  if (type === 'int' && /^-?\d+$/.test(t)) return Number(t);
  if (type === 'float' && t !== '' && !Number.isNaN(Number(t))) return Number(t);
  if (type === 'bool' && /^(true|false)$/i.test(t)) return t.toLowerCase() === 'true';
  return text;
}

/** How a value shows in its input. */
export function shown(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** The bound parameters' JSON as an object, or null when it doesn't parse to one. */
export function parseParams(text: string): Record<string, unknown> | null {
  if (!text.trim()) return {};
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A parameter's type: picked, or that of its value. */
export function typeOf(
  name: string,
  values: Record<string, unknown>,
  picked: Record<string, ParamType>,
): ParamType {
  return picked[name] ?? (name in values ? typeOfValue(values[name]) : 'str');
}

/** query_parameters for a saved query, from the parameters the SQL names and their types here. */
export function parameterSpec(
  names: string[],
  values: Record<string, unknown>,
  picked: Record<string, ParamType>,
): Record<string, { type: ParamType }> {
  return Object.fromEntries(names.map((n) => [n, { type: typeOf(n, values, picked) }]));
}
