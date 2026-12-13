import type { Schemas } from '@/api/client';

// What the Audit log screen works out from entries (GET /api/v1/audit): the area an action belongs to, how its actor
// signed in, where its target lives in the Console, a change's fields as before and after, the windows, and the CSV
// an export writes.

export type Entry = Schemas['AuditEntry'];

export type Area =
  'connections' | 'queries' | 'access' | 'admins' | 'workspaces' | 'delivery' | 'writes' | 'server';

export const AREAS: { id: Area; label: string }[] = [
  { id: 'connections', label: 'Connections' },
  { id: 'queries', label: 'Saved queries' },
  { id: 'access', label: 'Keys and roles' },
  { id: 'admins', label: 'Administrators and sign-in' },
  { id: 'workspaces', label: 'Workspaces' },
  { id: 'delivery', label: 'Delivery and events' },
  { id: 'writes', label: 'Agent writes' },
  { id: 'server', label: 'Server' },
];

/** The area an action belongs to, by its noun - an action this list doesn't know lands in Server. */
export function areaOf(action: string): Area {
  if (/_connection$|^rekey$/.test(action)) return 'connections';
  if (/_query$|^set_(cache_ttl|mcp|query_\w+|record_parameters)$|_collection$/.test(action)) return 'queries';
  if (/_key$|_api_key$|^set_key_secret$|^end_previous_secret$|_role$|^forget_caller$/.test(action))
    return 'access';
  if (/_admin(_\w+)?$|^sign_(in|out)|^break_glass_used$/.test(action)) return 'admins';
  if (/workspace/.test(action)) return 'workspaces';
  if (/_(destination|export|job)$/.test(action) || /webhook|cdc_source/.test(action)) return 'delivery';
  if (/_write$/.test(action)) return 'writes';
  return 'server';
}

/** created/loaded/saved read green, deleted/revoked/refused red, the rest neutral. */
export function tone(action: string): 'ok' | 'bad' | '' {
  if (/^(create|load|save|approve|issue|link)/.test(action)) return 'ok';
  if (/^(delete|unload|revoke|remove|reject|forget)|_refused$/.test(action)) return 'bad';
  return '';
}

export const VIA: Record<string, { label: string; warn?: string }> = {
  token: { label: 'admin token' },
  sso: { label: 'signed in' },
  'break-glass': {
    label: 'shared admin key',
    warn: 'The shared QUERYAPIGATE_API_KEY: whoever holds it acts as "admin". Give each person a token of their own.',
  },
  open: { label: 'open server', warn: 'No credential at all: anyone who could reach the server.' },
  cli: { label: 'CLI' },
  startup: { label: 'server start-up' },
};

/** Where a target lives in the Console - none once it was deleted, or when the screen can't open one by name. */
export function targetLink(action: string, target: string | null | undefined): string | null {
  if (!target || /^(delete|remove|unload|forget)_/.test(action)) return null;
  const name = encodeURIComponent(target);
  const area = areaOf(action);
  if (area === 'queries' && /_query$|^set_/.test(action)) return `/queries/${name}`;
  if (area === 'access') return /_role$/.test(action) ? '/roles' : `/api-keys/${name}`;
  if (area === 'connections' && action !== 'rekey') return '/connections';
  if (area === 'writes') return `/approvals/${name}`;
  if (area === 'admins' && !/^sign_/.test(action) && !/break_glass/.test(action)) return '/administrators';
  if (area === 'workspaces') return '/workspaces';
  if (/webhook/.test(action)) return '/webhooks';
  if (/_export$/.test(action)) return '/exports';
  if (/_destination$/.test(action)) return '/destinations';
  if (/cdc_source/.test(action)) return '/cdc-sources';
  return null;
}

export function valueText(v: unknown): string {
  if (v === null || v === undefined || v === '') return 'none';
  // an object (e.g. a queries grant's {name, allow_writes}) as JSON, not "[object Object]"
  const one = (x: unknown) => (x && typeof x === 'object' ? JSON.stringify(x) : String(x));
  if (Array.isArray(v)) return v.length ? v.map(one).join(', ') : 'none';
  return one(v);
}

const isEmpty = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);

const isDiff = (v: unknown): v is { from?: unknown; to?: unknown } =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v) && ('from' in v! || 'to' in v!);

export type Field = { name: string; from?: string; to?: string; value?: string };

/** A change's fields, sorted: `from` and `to` for an update, `value` for a create or delete snapshot - its empty fields
 * counted, not listed. A change that is a plain value (not a record) is one field named "value". */
export function fields(changes: unknown): {
  shown: Field[];
  empty: number;
  kind: 'diff' | 'snapshot' | 'none';
} {
  if (changes === null || changes === undefined) return { shown: [], empty: 0, kind: 'none' };
  if (typeof changes !== 'object' || Array.isArray(changes))
    return { shown: [{ name: 'value', value: valueText(changes) }], empty: 0, kind: 'snapshot' };
  const record = changes as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const shown: Field[] = [];
  let empty = 0;
  let diffs = 0;
  for (const k of keys) {
    const v = record[k];
    if (isDiff(v)) {
      diffs += 1;
      shown.push({ name: k, from: valueText(v.from), to: valueText(v.to) });
    } else if (isEmpty(v)) empty += 1;
    else shown.push({ name: k, value: valueText(v) });
  }
  return { shown, empty, kind: diffs ? 'diff' : keys.length ? 'snapshot' : 'none' };
}

export type WindowId = '24h' | '7d' | '30d' | 'all';
export const WINDOWS: { id: WindowId; label: string; hours: number | null }[] = [
  { id: '24h', label: '24 hours', hours: 24 },
  { id: '7d', label: '7 days', hours: 24 * 7 },
  { id: '30d', label: '30 days', hours: 24 * 30 },
  { id: 'all', label: 'All', hours: null },
];

export function windowOf(value: string | null): (typeof WINDOWS)[number] {
  return WINDOWS.find((w) => w.id === value) ?? WINDOWS[3]!;
}

/** "Today", "Yesterday", or "Mon, Dec 8" - a day heading for the entries under it. */
export function dayLabel(instant: number, now: number): string {
  const day = new Date(instant);
  const today = new Date(now);
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((start(today) - start(day)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return day.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(day.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
  });
}

/** The entries as CSV - one row each, its changes as JSON in the last column. */
export function toCsv(entries: Entry[]): string {
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['timestamp', 'actor', 'via', 'action', 'target', 'workspace', 'seq', 'changes'];
  const rows = entries.map((e) =>
    [e.timestamp, e.actor, e.via, e.action, e.target, e.workspace, e.seq, e.changes].map(cell).join(','),
  );
  return [head.join(','), ...rows].join('\n') + '\n';
}
