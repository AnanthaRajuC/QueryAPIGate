import type { RoleEntry } from '@/app/data';

// What a key or role may write, as the server decides it (apikeys.can_write_query()): everything its connections
// and queries reach when allow_writes is on; otherwise only the queries its `queries` grant names with
// {"name", "allow_writes": true} - never through the "*" wildcard, which only reads. The write ops it is held to
// (allowed_write_ops) apply either way.

export type WriteFields = Partial<Pick<RoleEntry, 'allow_writes' | 'allowed_write_ops' | 'queries'>>;

/** The queries an entry writes through by name, though allow_writes is off. */
export function writeQueries(entry: WriteFields): string[] {
  if (entry.allow_writes || !Array.isArray(entry.queries)) return [];
  return entry.queries.flatMap((q) => (typeof q === 'object' && q.allow_writes ? [q.name] : []));
}

export type WriteAccess = {
  /** whether it may write - through this query when one is given, else anywhere */
  writes: boolean;
  /** Read/write, Writes this query, Read-only, writes 2 queries or Read-only, with "(N ops)" when held to some */
  text: string;
  /** the queries it writes through and the ops it is held to, for a hover */
  title?: string;
};

/** Its write access, as the Access columns show it - for one query (its Access tab) when `query` is given. */
export function writeAccess(entry: WriteFields, query?: string): WriteAccess {
  const ops = entry.allowed_write_ops ?? [];
  const opsText = ops.length ? ` (${ops.length}${ops.length === 1 ? ' op' : ' ops'})` : '';
  const named = writeQueries(entry);
  const writes =
    Boolean(entry.allow_writes) || (query === undefined ? named.length > 0 : named.includes(query));
  const title =
    [
      named.length && query === undefined ? `Writes through ${named.join(', ')}` : '',
      ops.length && writes ? ops.join(', ') : '',
    ]
      .filter(Boolean)
      .join(' - ') || undefined;
  const text = entry.allow_writes
    ? `Read/write${opsText}`
    : !writes
      ? 'Read-only'
      : query !== undefined
        ? `Writes this query${opsText}`
        : `Read-only, writes ${named.length} ${named.length === 1 ? 'query' : 'queries'}${opsText}`;
  return { writes, text, title };
}
