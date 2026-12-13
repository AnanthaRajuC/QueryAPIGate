import type { ApiKeyEntry, RoleEntry } from '@/app/data';
import { writeAccess, type WriteFields } from '@/features/access/writeAccess';

// Who can reach a saved query, and why (ui.py reachVia/queryReach/reachDot/accessPill) - mirrors
// apikeys.can_run_saved(): a named `queries` grant, a `collections` grant covering the query's collection, or a
// `connections` grant covering its connection. The admin key is never listed: it reaches everything.

export type Via = { label: string; kind: 'query' | 'collection' | 'connection' };
export type Reacher = { name: string; active?: boolean; via: Via[] };
export type Reach = { keys: Reacher[]; roles: Reacher[] };

const CODE: Record<Via['kind'], string> = { query: 'Q', collection: 'C', connection: 'W' };

export function reachVia(
  entry: RoleEntry,
  query: string,
  collection: string | null,
  connection: string | null,
): Via[] {
  const via: Via[] = [];
  if (entry.queries === '*') via.push({ label: 'all queries', kind: 'query' });
  else {
    const named = (entry.queries ?? []).find((q) => (typeof q === 'object' ? q.name : q) === query);
    if (named)
      via.push({
        label: typeof named === 'object' && named.allow_writes ? 'named, with writes' : 'named',
        kind: 'query',
      });
  }
  if (collection && Array.isArray(entry.collections) && entry.collections.includes(collection)) {
    via.push({ label: 'collection ' + collection, kind: 'collection' });
  }
  if (entry.connections === '*') via.push({ label: 'all connections', kind: 'connection' });
  else if (connection && Array.isArray(entry.connections) && entry.connections.includes(connection)) {
    via.push({ label: 'connection ' + connection, kind: 'connection' });
  }
  return via;
}

export function queryReach(
  keys: Record<string, ApiKeyEntry>,
  roles: Record<string, RoleEntry>,
  query: string,
  collection: string | null,
  connection: string | null,
): Reach {
  return {
    keys: Object.keys(keys)
      .sort()
      .map((name) => ({
        name,
        active: keys[name]!.active,
        via: reachVia(keys[name]!, query, collection, connection),
      }))
      .filter((k) => k.via.length),
    roles: Object.keys(roles)
      .sort()
      .map((name) => ({ name, via: reachVia(roles[name]!, query, collection, connection) }))
      .filter((r) => r.via.length),
  };
}

export function ReachDot({ via, role }: { via: Via[]; role?: boolean }) {
  const codes = [...new Set(via.map((v) => CODE[v.kind]))];
  const connOnly = codes.length === 1 && codes[0] === 'W';
  return (
    <span
      className={['amap-dot', role ? 'role' : '', connOnly ? 'conn' : ''].filter(Boolean).join(' ')}
      title={via.map((v) => v.label).join(', ')}
    >
      {codes.join('·')}
    </span>
  );
}

export function AccessPill({ entry, role }: { entry: Reacher; role?: boolean }) {
  return (
    <span className="access-pill">
      <span className="name">{entry.name + (entry.active === false ? ' (revoked)' : '')}</span>
      <ReachDot via={entry.via} role={role} />
    </span>
  );
}

/** What a key or role may do (writeAccess.ts): Read/write, Read-only, or - through its queries grant - Writes this
 * query for one query (its Access tab) and on API Keys and Roles how many queries it writes through. */
export function AccessCell({
  entry,
  query,
}: {
  entry: WriteFields & Partial<Pick<RoleEntry, 'allowed_tables'>>;
  query?: string;
}) {
  const { writes, text, title } = writeAccess(entry, query);
  const tables = entry.allowed_tables ?? [];
  const main = <span title={title}>{text}</span>;
  const badge = tables.length ? (
    <span className="tag" title={tables.join(', ')}>
      {tables.length + (tables.length === 1 ? ' table' : ' tables')}
    </span>
  ) : null;
  return (
    <td className={!writes ? 'dim' : ''} style={{ whiteSpace: 'nowrap' }}>
      {badge ? (
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {main}
          {badge}
        </div>
      ) : (
        main
      )}
    </td>
  );
}
