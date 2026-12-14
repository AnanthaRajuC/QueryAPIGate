import { useEffect, useState } from 'react';

import type { Schemas } from '@/api/client';
import { useHealth } from '@/app/data';
import { itemsLabel } from '@/features/repository/paramItems';
import { serverInstant } from '@/lib/time';

// What the Approvals screen works out from write requests (ADR 0008): each status's label, tone and meaning, the tabs,
// how long a request has left, what its SQL changes, and the SQL with the arguments read in place.

export type WriteRequest = Schemas['WriteRequest'];
export type Status = WriteRequest['status'];
export type Tab = Status | 'all';

export const STATUS_LABEL: Record<Status, string> = {
  pending: 'Waiting',
  approved: 'Approved - not run yet',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  rejected: 'Rejected',
  expired: 'Expired',
};

/** The tag colour: waiting on a person, cleared to run, ran, went wrong, or lapsed. */
export const STATUS_TONE: Record<Status, 'wait' | 'go' | 'ok' | 'bad' | 'off'> = {
  pending: 'wait',
  approved: 'go',
  running: 'go',
  done: 'ok',
  failed: 'bad',
  rejected: 'bad',
  expired: 'off',
};

export const TABS: { id: Tab; label: string }[] = [
  { id: 'pending', label: 'Waiting' },
  { id: 'approved', label: 'Approved' },
  { id: 'done', label: 'Done' },
  { id: 'failed', label: 'Failed' },
  { id: 'rejected', label: 'Rejected' },
  { id: 'expired', label: 'Expired' },
  { id: 'all', label: 'All' },
];

export function tabOf(value: string | null): Tab {
  return TABS.some((t) => t.id === value) ? (value as Tab) : 'pending';
}

/** Less than this left, and a waiting request is flagged: decide it or it lapses. */
export const SOON_MS = 5 * 60_000;

/** "in 12 min", "in 40 s", "in 2 h" - or null once it has passed. */
export function timeLeft(until: number, now: number): string | null {
  const seconds = Math.round((until - now) / 1000);
  if (seconds <= 0) return null;
  if (seconds < 60) return `in ${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `in ${minutes} min`;
  return `in ${Math.round(minutes / 60)} h`;
}

/** "3 min ago" for how long a request has waited. */
export function waited(since: number, now: number): string {
  const minutes = Math.floor((now - since) / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} days`;
}

/** The clock, a re-render every `ms` - for the time a request has left. */
export function useNow(ms = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

/** A server timestamp as an instant, in the server's time zone when it names none. */
export function useInstant(): (value: string | null | undefined) => number | null {
  const health = useHealth();
  const zone = health.data
    ? { name: health.data.time_zone ?? null, offset: health.data.utc_offset ?? '+00:00' }
    : { name: null, offset: '+00:00' };
  return (value) => (value ? serverInstant(value, zone) : null);
}

// String literals, quoted names and comments are skipped (a ":x" inside one isn't a parameter), as are "::" casts -
// the same as the server's own reading of :name markers (sqltools._PARAM_RE).
// In a step (ADR 0040), :person.id is a value from an earlier step's row - or :contact.kind, a field of the item.
const TOKEN =
  /('(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|--(?=[ \t\n]|$)[^\n]*|\/\*[\s\S]*?\*\/|::)|:([A-Za-z_]\w*)(\.[A-Za-z_]\w*)?/g;

/** What the statement does and to which table: "UPDATE tickets", "DELETE FROM tickets", "INSERT INTO tickets". */
export function statement(sql: string): { verb: string; table: string | null } {
  // string literals and comments out - quoted names stay: they may be the table
  const bare = sql.replace(/'(?:[^']|'')*'|--(?=[ \t\n]|$)[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  const m =
    /\b(UPDATE)\s+([\w."`[\]]+)|\b(DELETE)\s+FROM\s+([\w."`[\]]+)|\b(INSERT|REPLACE|UPSERT)\s+(?:OR\s+\w+\s+)?INTO\s+([\w."`[\]]+)|\b(MERGE)\s+INTO\s+([\w."`[\]]+)/i.exec(
      bare,
    );
  if (!m) return { verb: (/^\s*(\w+)/.exec(bare)?.[1] ?? 'SQL').toUpperCase(), table: null };
  const verb = (m[1] ?? m[3] ?? m[5] ?? m[7])!.toUpperCase();
  const table = (m[2] ?? m[4] ?? m[6] ?? m[8])!.replace(/["`[\]]/g, '');
  return { verb, table };
}

/** A value as SQL would read it: strings quoted, null as NULL, lists in brackets. */
export function literal(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `(${value.map(literal).join(', ')})`;
  return `'${JSON.stringify(value).replace(/'/g, "''")}'`;
}

export type SqlPart = { text: string } | { name: string; value: string; missing: boolean; earlier?: boolean };

/** The SQL in parts, each :name replaced by the argument it runs with - to read, not to run: the server binds them.
 *  `dotted`, for a step: :person.id stays as it is, a value the call makes on its way (from an earlier step's row or
 *  the item) - not a missing argument. */
export function inPlace(sql: string, args: Record<string, unknown>, dotted = false): SqlPart[] {
  const parts: SqlPart[] = [];
  let at = 0;
  for (const m of sql.matchAll(TOKEN)) {
    if (m[1] !== undefined) continue;
    const name = m[2]!;
    if (m[3] !== undefined && !dotted) {
      // :a.b in one statement is :a, then ".b"
      if (m.index > at) parts.push({ text: sql.slice(at, m.index) });
      parts.push(...inPlace(m[0].slice(0, 1 + name.length), args));
      at = m.index + 1 + name.length;
      continue;
    }
    if (m.index > at) parts.push({ text: sql.slice(at, m.index) });
    if (m[3] !== undefined) {
      parts.push({ name: name + m[3], value: m[0], missing: false, earlier: true });
    } else {
      const missing = !(name in args);
      parts.push({ name, value: missing ? `:${name}` : literal(args[name]), missing });
    }
    at = m.index + m[0].length;
  }
  if (at < sql.length) parts.push({ text: sql.slice(at) });
  return parts;
}

export type RequestStep = NonNullable<WriteRequest['steps']>[number];

/** What a request changes: its statement's verb and table - or, with steps (ADR 0040), each writing step's (those the
 *  server holds to a ceiling). */
export function changes(r: WriteRequest): { verb: string; table: string | null }[] {
  if (r.steps) return r.steps.filter((s) => s.max_affected_rows != null).map((s) => statement(s.sql));
  return [statement(r.sql ?? '')];
}

/** What became of a request, in a few words: what it changed, why it failed, why it was rejected or lapsed. */
export function outcome(r: WriteRequest): string {
  const result = (r.result ?? {}) as { rows_affected?: number; code?: string; error?: string };
  switch (r.status) {
    case 'done': {
      const n = result.rows_affected ?? 0;
      return `${n.toLocaleString()} row${n === 1 ? '' : 's'} changed`;
    }
    case 'failed':
      return result.code ?? result.error ?? 'failed';
    case 'rejected':
      return r.reason ?? 'no reason given';
    case 'expired':
      return r.decided_by ? 'approved, not run in time' : 'nobody decided in time';
    case 'running':
      return 'running now';
    default:
      return '';
  }
}

/** A parameter's rule in a few words: "integer ≥ 1", "string, at most 40 characters", "one of a, b". */
export function ruleText(rule: Schemas['ParameterRule'] | undefined): string {
  if (!rule) return '';
  const r = rule;
  const bits: string[] = [r.type === 'array' && r.items ? `list of ${itemsLabel(r.items)}` : (r.type ?? '')];
  if (r.enum?.length) bits.push(`one of ${r.enum.map(String).join(', ')}`);
  if (r.min !== undefined && r.max !== undefined) bits.push(`${r.min} to ${r.max}`);
  else if (r.min !== undefined) bits.push(`≥ ${r.min}`);
  else if (r.max !== undefined) bits.push(`≤ ${r.max}`);
  if (r.max_length !== undefined) bits.push(`at most ${r.max_length} characters`);
  return bits.filter(Boolean).join(', ');
}
