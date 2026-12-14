import type { Schemas } from '@/api/client';
import type { ApiKeyEntry, RoleEntry } from '@/app/data';
import { writes } from '@/features/integrations/callSnippet';

import { FORMATS } from './queryTabs';
import type { Via } from './reach';
import { writeQueries } from '@/features/access/writeAccess';
import { itemsLabel } from './paramItems';

// What the Flow Diagram tab's Inspector lists under a box (flowModel.ts FlowNode.facts): the settings and figures the Console
// shows elsewhere - a key's limits and grants (API Keys), the endpoint (Connect), the cache (Cache), a connection's
// address and load (Connections) - gathered for the box picked. Text only, so the Inspector lays it out.

export type FactRow = [string, string];
export type Facts = { title: string; rows: FactRow[] }[];

type Query = Schemas['Query'];
type Version = Query['versions'][number];
type Connection = Schemas['Connection'];
type Export = Schemas['Export'];

const count = (n: number, one: string, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const list = (items: string[], none: string) => (items.length ? items.join(', ') : none);
const when = (at: string | null | undefined, none = '—') => (at ? at.replace('T', ' ').slice(0, 16) : none);
/** Only the sections with rows. */
const kept = (facts: Facts) => facts.filter((f) => f.rows.length);

function rateOf(g: { rate_limit?: string | null; rate_limit_burst?: number | null }) {
  if (!g.rate_limit) return null;
  return g.rate_limit_burst ? `${g.rate_limit} · burst ${g.rate_limit_burst}` : g.rate_limit;
}

function quotaOf(q: RoleEntry['quota']) {
  if (!q) return null;
  const parts = [q.calls ? count(q.calls, 'call') : null, q.rows ? count(q.rows, 'row') : null].filter(
    Boolean,
  );
  return parts.length ? `${parts.join(', ')} a ${q.per}` : null;
}

const maskOf = (mask: Schemas['MaskRule'][] | null | undefined) =>
  (mask ?? []).map((m) => `${m.column} ${m.action}`);

/** A key's or role's limits, and what it may reach and do - as API Keys and Roles show them. */
export function grantFacts(g: RoleEntry, serverRate?: string | null, query?: string): Facts {
  const scope = (x: '*' | (string | { name: string })[] | string[], all: string) =>
    x === '*'
      ? all
      : list(
          x.map((i) => (typeof i === 'string' ? i : i.name)),
          'none',
        );
  const ops = g.allowed_write_ops?.length ? g.allowed_write_ops.join(', ') : 'any';
  return kept([
    {
      title: 'Limits',
      rows: [
        ['Rate limit', rateOf(g) ?? (serverRate ? `server’s, ${serverRate}` : 'none')],
        ['Runs at once', g.max_concurrent ? String(g.max_concurrent) : 'no limit of its own'],
        ['Time limit', g.query_timeout ? `${g.query_timeout} s` : 'the server’s'],
        ['Rows per call', g.max_rows ? g.max_rows.toLocaleString() : 'the server’s'],
        ['Quota', quotaOf(g.quota) ?? 'none'],
      ],
    },
    {
      title: 'Reach',
      rows: [
        ['Connections', scope(g.connections, 'all')],
        ['Collections', list(g.collections, 'none')],
        ['Queries', scope(g.queries, 'all')],
        ['Tables', g.allowed_tables?.length ? g.allowed_tables.join(', ') : 'any'],
        [
          'Writes',
          g.allow_writes
            ? `allowed: ${ops}`
            : query !== undefined && writeQueries(g).includes(query)
              ? `through this query: ${ops}`
              : writeQueries(g).length
                ? `only through ${writeQueries(g).join(', ')}`
                : 'read only',
        ],
        ['IP allow-list', g.allowed_ips?.length ? g.allowed_ips.join(', ') : 'any address'],
        ['Masking', list(maskOf(g.mask), 'none')],
      ],
    },
  ]);
}

/** An API key: its state, how it reaches this API, its use - then its limits and grants. */
export function keyFacts(k: ApiKeyEntry, via: Via[], serverRate?: string | null, query?: string): Facts {
  const quota = k.usage_this_period;
  return kept([
    {
      title: 'Key',
      rows: [
        ['Status', !k.active ? 'revoked' : k.expired ? 'expired' : 'active'],
        [
          'Reaches this API',
          list(
            via.map((x) => x.label),
            '—',
          ),
        ],
        ['Made from role', k.created_from_role ?? '—'],
        ['Created', when(k.created_at)],
        ['Expires', when(k.expires_at, 'never')],
        ['Last used', when(k.last_used_at, 'never')],
      ],
    },
    ...grantFacts(k, serverRate, query),
    {
      title: 'Use since the server started',
      rows: [
        ['Queries', k.usage.queries.toLocaleString()],
        ['Errors', k.usage.errors.toLocaleString()],
        ['Rows', k.usage.rows.toLocaleString()],
        ...(quota
          ? ([
              [
                `Quota this ${quota.per}`,
                [
                  quota.calls_limit
                    ? `${quota.calls.toLocaleString()} of ${count(quota.calls_limit, 'call')}`
                    : null,
                  quota.rows_limit
                    ? `${quota.rows.toLocaleString()} of ${count(quota.rows_limit, 'row')}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(', ') || '—',
              ],
              ['Resets', when(quota.resets_at)],
            ] as FactRow[])
          : []),
      ],
    },
  ]);
}

/** A role: what it is granted, and the keys made from it. */
export function roleFacts(
  r: RoleEntry & { created_at?: string | null },
  madeKeys: string[],
  via: Via[],
  query?: string,
): Facts {
  return kept([
    {
      title: 'Role',
      rows: [
        [
          'Reaches this API',
          list(
            via.map((x) => x.label),
            '—',
          ),
        ],
        ['Keys made from it', list(madeKeys, 'none')],
        ['Created', when(r.created_at)],
      ],
    },
    ...grantFacts(r, undefined, query),
  ]);
}

/** Its parameters, as a caller sends them: name, type and whether it's needed. */
function parameterRows(v: Version): FactRow[] {
  return v.placeholders
    .filter((p) => !v.parameters[p]?.from_claim)
    .map((p) => {
      const rule = v.parameters[p];
      const type = rule?.type === 'array' ? `list of ${itemsLabel(rule.items)}` : (rule?.type ?? 'string');
      const sample = rule?.example ?? rule?.default;
      return [
        p,
        [
          type,
          rule?.required === false ? 'optional' : 'required',
          sample == null ? null : `e.g. ${String(sample)}`,
        ]
          .filter(Boolean)
          .join(' · '),
      ];
    });
}

/** The REST endpoint, as Connect describes it. */
export function restFacts(query: Query, v: Version, origin: string): Facts {
  const claimed = v.placeholders.filter((p) => v.parameters[p]?.from_claim);
  return kept([
    {
      title: 'Endpoint',
      rows: [
        ['Method', v.query_type === 'sql' && writes(v.sql ?? '') ? 'POST' : 'GET'],
        ['URL', origin.replace(/\/+$/, '') + query.endpoint],
        ['Sign in', 'X-API-Key, or Authorization: Bearer'],
        ['Formats', FORMATS.join(', ')],
        ['Paging', v.keyset?.length ? `cursor, by ${v.keyset.join(', ')}` : '?page= and ?page_size='],
        ...(v.cache_ttl ? ([['X-Cache', 'HIT or MISS']] as FactRow[]) : []),
        ...(v.deprecated
          ? ([
              [
                'Deprecation',
                [`since ${v.deprecated}`, v.sunset ? `sunset ${v.sunset}` : null].filter(Boolean).join(' · '),
              ],
            ] as FactRow[])
          : []),
      ],
    },
    { title: 'Parameters', rows: parameterRows(v) },
    ...(claimed.length
      ? [
          {
            title: 'From the caller’s token',
            rows: claimed.map((p): FactRow => [p, v.parameters[p]!.from_claim!]),
          },
        ]
      : []),
  ]);
}

/** The MCP tool it becomes, as Connect → MCP describes it. */
export function mcpFacts(query: Query, v: Version, agents: { agent: string; runs: number }[]): Facts {
  const ceiling = v.max_affected_rows ?? 1;
  return kept([
    {
      title: 'Tool',
      rows: [
        ['Name', query.name],
        [
          'Kind',
          v.agent_writes === 'approval'
            ? `writes, each approved by a person · at most ${count(ceiling, 'row')}`
            : v.agent_writes === 'insert'
              ? `inserts one row at a time`
              : 'read only',
        ],
        ['Described as', v.description || '—'],
        ['Masked columns', String(v.mask.length)],
      ],
    },
    { title: 'Arguments', rows: parameterRows(v) },
    { title: 'Agents, last 24 hours', rows: agents.map((a): FactRow => [a.agent, count(a.runs, 'run')]) },
  ]);
}

/** A scheduled export of it, as Exports shows it. */
export function exportFacts(e: Export): Facts {
  const params = Object.entries(e.params ?? {}).map(([k, value]): FactRow => [k, String(value)]);
  const incremental = e.incremental as { column?: string } | null | undefined;
  return kept([
    {
      title: 'Export',
      rows: [
        ['Destination', e.destination],
        ['Path', e.path || '—'],
        ['Format', e.format],
        [
          'Incremental',
          incremental?.column
            ? `on ${incremental.column}${e.watermark != null ? `, up to ${String(e.watermark)}` : ''}`
            : 'no',
        ],
        ['Empty runs', e.skip_empty ? 'write no file' : 'write a file'],
        ['Time limit', e.timeout ? `${e.timeout} s` : 'the server’s'],
        ['Masking', count((e.mask ?? []).length, 'rule')],
        ['Running now', e.running ? 'yes' : 'no'],
      ],
    },
    { title: 'Parameters', rows: params },
  ]);
}

/** The saved query itself: its version and settings, from the head and tabs of its panel. */
export function queryFacts(query: Query, v: Version): Facts {
  const own = [rateOf(v), v.max_concurrent ? `${v.max_concurrent} at once` : null].filter(Boolean);
  return kept([
    {
      title: 'Saved query',
      rows: [
        ['Version', `v${v.version} of ${query.versions.length} · ${v.status}`],
        ['Published', query.published_version ? `v${query.published_version}` : 'none'],
        ['Collection', query.collection ?? 'none'],
        ['Connection', v.connection_name ?? 'chosen by the caller'],
        ['Author', v.author || '—'],
        ['Saved', when(v.created_at)],
        ['Modified', when(v.last_modified_at)],
        ['Tags', list(v.tags, 'none')],
      ],
    },
    {
      title: 'Settings',
      rows: [
        ['Cache', v.cache_ttl ? `${v.cache_ttl} s` : 'off'],
        ['Its own limits', list(own as string[], 'none')],
        ['MCP tool', v.mcp ? 'yes' : 'no'],
        ['Masking', count(v.mask.length, 'rule')],
        ['Paging', v.keyset?.length ? `cursor, by ${v.keyset.join(', ')}` : 'pages'],
        ['Keeps parameter values', v.record_parameters ? 'yes, in history' : 'no'],
        [
          'Lifecycle',
          v.deprecated
            ? `deprecated since ${v.deprecated}${v.sunset ? `, sunset ${v.sunset}` : ''}`
            : 'active',
        ],
        ...(v.successor ? ([['Use instead', v.successor]] as FactRow[]) : []),
      ],
    },
  ]);
}

/** The connection it runs on, as Connections shows it, and how many saved queries share it. */
export function connectionFacts(c: Connection, sharing: number): Facts {
  // a connection read before usage was counted, or from an older server, has none
  const usage = c.usage as Connection['usage'] | undefined;
  return kept([
    {
      title: 'Connection',
      rows: [
        ['Type', c.db],
        ['Host', c.host ? `${c.host}${c.port ? `:${String(c.port)}` : ''}` : '—'],
        ['Database', c.database || '—'],
        ['User', c.user || '—'],
        ['Status', c.active ? 'active' : 'inactive'],
        ['Saved queries on it', String(sharing)],
        ['Created', when(c.created_at)],
      ],
    },
    {
      title: 'Since the server started',
      rows: !usage
        ? []
        : [
            ['Queries', usage.queries.toLocaleString()],
            ['Errors', usage.errors.toLocaleString()],
            ['Average', usage.avg_duration_ms == null ? '—' : `${Math.round(usage.avg_duration_ms)} ms`],
            ['Rows', usage.rows.toLocaleString()],
          ],
    },
  ]);
}

/** A table it reads: its full name, and the joins its SQL makes with it. */
export function tableFacts(
  name: string,
  joins: { left: string; right: string; type: string; on: string }[],
  columns: string[] = [],
): Facts {
  const bare = (x: string) => x.split('.').pop()!.toLowerCase();
  const mine = joins.filter((j) => bare(j.left) === bare(name) || bare(j.right) === bare(name));
  return kept([
    {
      title: 'Table',
      rows: [
        ['Name', name],
        ...(columns.length ? [['Columns it reads', columns.join(', ')] as FactRow] : []),
      ],
    },
    {
      title: 'Joins',
      rows: mine.map((j): FactRow => [
        `${j.type} ${bare(j.left) === bare(name) ? j.right : j.left}`,
        j.on || 'no condition',
      ]),
    },
  ]);
}
