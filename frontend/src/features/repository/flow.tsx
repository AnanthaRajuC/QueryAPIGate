import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { api, unwrap, type Schemas } from '@/api/client';
import {
  useAllQueries,
  useCan,
  useConnections,
  useHealth,
  useSettings,
  type ApiKeyEntry,
  type RoleEntry,
} from '@/app/data';
import { useCacheEntries } from '@/features/caching/api';
import { useLive } from '@/app/live';
import { useFullViewHere } from '@/lib/flowFull';
import { FullViewButton } from '@/components/FullViewButton';
import { hitShare, perSecond, windowOf } from '@/lib/live';
import { rateText } from '@/lib/metrics';
import { parseOffset } from '@/lib/time';
import { useExports } from '@/features/exports/shared';

import { useQueryFlow, useQueryStats } from './api';
import { trafficCounts, trafficEdges, useLiveRunsOf } from './traffic';
import { FlowGraph } from './flowGraph';
import {
  connectionFacts,
  exportFacts,
  keyFacts,
  mcpFacts,
  queryFacts,
  restFacts,
  roleFacts,
  tableFacts,
  type FactRow,
  type Facts,
} from './flowFacts';
import { laneCount, type FlowLane, type FlowNode } from './flowModel';
import { size } from './queryTabs';
import type { Reach } from './reach';

// A query's Flow Diagram tab: everything this API touches, read left to right - who can call it, the ways in, what applies on
// the way (authentication, rate limits, IP allow-lists, masking, caching, limits), the API itself, where it reads,
// and what it feeds. It is the configuration as it is, on a board that zooms (flowGraph.tsx): a click on a box shows
// it in the Inspector beside the board, with a link to the screen that changes it. From what the Console already reads.
//
// Its live numbers are the last 24 hours: the API's runs and errors from the server's counts of every run (GET
// /api/v1/queries/{name}/stats), and from run history (GET /api/v1/history, this query, up to 1000 runs) the runs on
// each key, way in and destination they came through, and p95 duration - of the runs history keeps. A cached response
// isn't a run, so neither is counted - nor guessed.

type Query = Schemas['Query'];
type Version = Query['versions'][number];

type Node = FlowNode;
type Lane = FlowLane;

/** How many callers of one kind are drawn before the rest fold into "+N more". */
const MAX_CALLERS = 5;

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

type Source = { catalog: string | null; schema: string | null; table: string };

const IDENT = String.raw`(?:"[^"]+"|\`[^\`]+\`|\[[^\]]+\]|[A-Za-z_][\w$]*)`;
const unquote = (part: string) => part.replace(/^["`[]|["`\]]$/g, '');

/** Functions that take a FROM of their own - `EXTRACT(year FROM day)` - which names no table. */
const FROM_FUNCTIONS = /\b(?:extract|trim|ltrim|rtrim|substring|substr|overlay|position)\s*$/i;

/** Where the innermost bracket still open at `end` opens - 0 when none is. */
function openBracket(sql: string, end: number) {
  let depth = 0;
  for (let i = end - 1; i >= 0; i--) {
    if (sql[i] === ')') depth++;
    else if (sql[i] === '(' && depth-- === 0) return i;
  }
  return 0;
}

/** Where the server can't parse the SQL (H2, JDBC): the names after FROM and JOIN - up to catalog.schema.table - read
 * from the text, so a guide, not a parse. Leaves out a WITH's own names, a function (`read_parquet(`), and the FROM
 * inside `EXTRACT(...)` and the like. */
function sourcesNamed(sql: string | null | undefined): Source[] {
  if (!sql) return [];
  const ctes = new Set(
    [...sql.matchAll(new RegExp(String.raw`(${IDENT})\s+as\s*\(`, 'gi'))].map((m) =>
      unquote(m[1]!).toLowerCase(),
    ),
  );
  const named = new RegExp(
    String.raw`\b(?:from|join)\s+(${IDENT}(?:\s*\.\s*${IDENT}){0,2})(?![\w$])(?!\s*[.(])`,
    'gi',
  );
  const found = new Map<string, Source>();
  for (const m of sql.matchAll(named)) {
    if (FROM_FUNCTIONS.test(sql.slice(0, openBracket(sql, m.index)))) continue;
    const parts = m[1]!.split(/\s*\.\s*/).map(unquote);
    const table = parts.pop()!;
    if (parts.length === 0 && ctes.has(table.toLowerCase())) continue;
    const source = { catalog: parts.length === 2 ? parts[0]! : null, schema: parts.at(-1) ?? null, table };
    found.set([source.catalog, source.schema, table].join('.'), source);
  }
  return [...found.values()];
}

/** What a database-or-schema part of a table's name is, on this kind of connection. */
function partKind(db: string | undefined, catalog: boolean) {
  if (catalog) return db === 'trino' ? 'Catalog · schema' : 'Database · schema';
  switch (db) {
    case 'trino':
    case 'postgres':
      return 'Schema';
    case 'mysql':
    case 'clickhouse':
      return 'Database';
    case 'sqlite':
      return 'Attached database';
    case 'duckdb':
      return 'Schema or attached database';
    default:
      return 'Database or schema';
  }
}

export function FlowTab({
  query,
  v,
  reach,
  keys,
  roles,
  inPopup = false,
}: {
  query: Query;
  v: Version;
  reach: Reach;
  keys: Record<string, ApiKeyEntry>;
  roles: Record<string, RoleEntry>;
  /** Shown in the API Catalog's popup (FlowPopup): no full view there - the popup already has the screen, and the
   * board fills it as full view's does. */
  inPopup?: boolean;
}) {
  const connections = useConnections();
  const exports = useExports();
  const can = useCan();
  const settings = useSettings();
  const allQueries = useAllQueries();
  const cached = useCacheEntries(can('cache.read'));
  const setting = (env: string) =>
    settings.data?.flatMap((x) => x.rows).find((r) => r.env === env)?.value ?? null;
  // the server's rate limit for a key without its own: "off" when there's none
  const serverRate = /^\d/.test(setting('QUERYAPIGATE_RATE_LIMIT') ?? '')
    ? setting('QUERYAPIGATE_RATE_LIMIT')
    : null;
  const origin = globalThis.location?.origin ?? '';
  const usage = useQuery({
    queryKey: ['usage', 'agents', '24h'],
    queryFn: async () => unwrap(await api.GET('/api/v1/usage/agents', { params: { query: { hours: 24 } } })),
    retry: false,
  });

  const live = useRuns24h(query.name);
  const liveRuns = useLiveRunsOf(query.name, feedsOf(exports.data, query.name));
  // what the server is doing now (/metrics, for a role that may read it): the cache's hits, the database's queries
  const snaps = useLive(5000).data?.snaps ?? [];
  const lately = windowOf(snaps, LATELY);
  const now = windowOf(snaps, NOW);
  // full view: the tab opens in it (not in a popup), the board given the screen; it ends with Esc or its button, and
  // whenever the tab goes (another tab, another query, another screen)
  const full = useFullViewHere(!inPopup);
  // Live: the dots can be paused, to read the board still
  const [paused, setPaused] = useState(false);
  const flow = useQueryFlow(query.name, v.version, v.query_type === 'sql');
  const kept = tally(live.data?.items ?? []);
  // Runs and errors from the server's counts of every run; per key, way in and destination, and p95, only history
  // can say - and it keeps each version's newest runs, or a sample, so those may cover fewer (said under the bar).
  const day = useQueryStats(query.name).data?.last_24_hours;
  const counts = { ...kept, total: day?.runs ?? kept.total, errors: day?.errors ?? kept.errors };
  const partial = counts.total > kept.total;
  const runs = (n: number | undefined) => (live.data ? plural(n ?? 0, 'run') : undefined);

  const published = query.published_version === v.version;
  const callers = [
    ...reach.keys.map((k) => ({
      name: k.name,
      grants: keys[k.name],
      kind: 'key' as const,
      active: k.active,
    })),
    ...reach.roles.map((r) => ({ name: r.name, grants: roles[r.name], kind: 'role' as const, active: true })),
  ].filter((c): c is typeof c & { grants: RoleEntry } => Boolean(c.grants));
  const agents = (usage.data?.items ?? []).filter((a) => (a.queries[query.name] ?? 0) > 0);
  const feeds = (exports.data ?? []).filter((e) => e.query === query.name);
  const conn = (connections.data ?? []).find((c) => c.name === v.connection_name);

  // Roles, then who calls. A role is a set of grants: it applies live to users signed in with it (a solid line to
  // them), and a key made from it was given a copy of its grants once (a dashed line) - changing the role never
  // changes the key. Who calls has the API keys, then signed-in users, agents and administrators.
  const madeFrom = (k: string) => keys[k]?.created_from_role ?? null;
  const rolesShown = reach.roles.slice(0, MAX_CALLERS);
  const drawnRole = (r: string | null) => (r && rolesShown.some((x) => x.name === r) ? 'role:' + r : null);
  const roleNodes: Node[] = rolesShown.map((r) => {
    const made = reach.keys.filter((k) => madeFrom(k.name) === r.name).length;
    return {
      id: 'role:' + r.name,
      title: r.name,
      kicker: 'Role',
      detail: made ? `${plural(made, 'key')} made from it` : undefined,
      hint: 'Applies to users signed in with this role. Keys made from it hold copies of its grants, not links to it.',
      to: '/roles',
      facts: roles[r.name]
        ? roleFacts(
            roles[r.name]!,
            reach.keys.filter((k) => madeFrom(k.name) === r.name).map((k) => k.name),
            r.via,
            query.name,
          )
        : undefined,
    };
  });
  if (reach.roles.length > MAX_CALLERS)
    roleNodes.push({
      id: 'role:more',
      title: `+${plural(reach.roles.length - MAX_CALLERS, 'more role')}`,
      kicker: 'Roles',
      to: '/roles',
    });

  const who: Node[] = [];
  const KEYS = 'API keys';
  const OTHERS = 'Others';
  const keyNodes = reach.keys.map<Node>((k) => {
    const from = madeFrom(k.name);
    const line = drawnRole(from);
    return {
      id: 'key:' + k.name,
      group: KEYS,
      title: k.name,
      // the role it came from is the dashed line - or said, when that role isn't drawn here
      kicker:
        [k.active === false ? 'Revoked' : null, from && !line ? 'From role ' + from : null]
          .filter(Boolean)
          .join(' · ') || 'API key',
      hint: from
        ? `Made from role ${from}: its grants were copied from the role then, and are its own now - changing the role doesn't change this key`
        : undefined,
      from: line ? [{ id: line, copy: true }] : undefined,
      tone: k.active === false ? 'warn' : undefined,
      stat: runs(counts.byKey[k.name]),
      to: `/api-keys/${encodeURIComponent(k.name)}`,
      facts: keys[k.name] ? keyFacts(keys[k.name]!, k.via, serverRate, query.name) : undefined,
    };
  });
  who.push(...keyNodes.slice(0, MAX_CALLERS));
  if (keyNodes.length > MAX_CALLERS)
    who.push({
      id: 'key:more',
      group: KEYS,
      title: `+${plural(keyNodes.length - MAX_CALLERS, 'more key')}`,
      kicker: 'API keys',
      to: '/api-keys',
    });
  if (reach.roles.length)
    who.push({
      id: 'signed-in',
      group: OTHERS,
      title: 'Signed-in users',
      kicker: 'With a role, by token',
      detail: "Their role's grants, live",
      from: rolesShown.map((r) => ({ id: 'role:' + r.name })),
      to: '/roles',
      facts: [
        {
          title: 'Signed in with',
          rows: reach.roles.map((r): FactRow => [r.name, r.via.map((x) => x.label).join(', ')]),
        },
      ],
    });
  if (agents.length)
    who.push({
      group: OTHERS,
      id: 'agents',
      title: plural(agents.length, 'agent'),
      kicker: 'Called it over MCP, last 24 h',
      stat: plural(
        agents.reduce((n, a) => n + (a.queries[query.name] ?? 0), 0),
        'run',
      ),
      detail: agents
        .slice(0, 3)
        .map((a) => a.agent)
        .join(', '),
      to: '/agents',
      facts: [
        {
          title: 'Runs, last 24 hours',
          rows: agents.map((a): FactRow => [a.agent, plural(a.queries[query.name] ?? 0, 'run')]),
        },
      ],
    });
  who.push({
    id: 'admins',
    group: OTHERS,
    title: 'Administrators',
    kicker: 'Console and Management API',
    to: '/administrators',
    facts: [
      {
        title: 'Administrators',
        rows: [
          ['Reach', 'every API, without grants'],
          ['Drafts', 'only they run them, with ?version='],
          ['This query’s own limits', v.rate_limit || v.max_concurrent ? 'apply to them too' : 'none set'],
        ],
      },
    ],
  });

  // the ways in
  const ways: Node[] = [];
  if (!published)
    ways.push({
      id: 'unpublished',
      title: 'Not served',
      kicker: `v${v.version} is ${v.status === 'draft' ? 'a draft' : 'not the published version'}`,
      detail: 'Only the Console and the Management API run it.',
      tone: 'muted',
    });
  else {
    ways.push({
      id: 'rest',
      title: query.endpoint,
      kicker: 'REST',
      detail: v.placeholders.length ? `?${v.placeholders.join('&')}` : 'no parameters',
      stat: runs(counts.byTransport.rest),
      facts: restFacts(query, v, origin),
    });
    ways.push(
      v.mcp
        ? {
            id: 'mcp',
            title: query.name,
            kicker: 'MCP tool',
            to: '/mcp?tab=tools',
            stat: runs(counts.byTransport.mcp),
            facts: mcpFacts(
              query,
              v,
              agents.map((a) => ({ agent: a.agent, runs: a.queries[query.name] ?? 0 })),
            ),
          }
        : { id: 'mcp', title: 'Off MCP', kicker: 'MCP', detail: 'Hidden from agents', tone: 'muted' },
    );
  }
  for (const e of feeds)
    ways.push({
      id: 'export:' + e.name,
      title: e.name,
      kicker: 'Scheduled export',
      detail: `${e.format} → ${e.destination}`,
      to: '/exports',
      facts: exportFacts(e),
      stat: live.data ? plural(counts.byDestination[e.destination] ?? 0, 'run') : undefined,
    });

  // what applies on the way
  const grants = callers.map((c) => c.grants);
  const withLimit = callers.filter((c) => c.grants.rate_limit);
  const withIps = callers.filter((c) => (c.grants.allowed_ips ?? []).length);
  const withMask = callers.filter((c) => (c.grants.mask ?? []).length);
  const withRows = grants.filter((g) => g.max_rows || g.query_timeout);
  // the query's own limits first - they hold for every caller - then each caller's
  const ownRate = [
    v.rate_limit
      ? v.rate_limit_burst
        ? `${v.rate_limit} · burst ${v.rate_limit_burst}`
        : v.rate_limit
      : null,
    v.max_concurrent ? `${v.max_concurrent} at once` : null,
  ].filter(Boolean);
  const rateFacts = [
    { title: 'This query, every caller', rows: [['Limits', ownRate.join(', ') || 'none'] as FactRow] },
    {
      title: 'Per caller',
      rows: callers.map((c): FactRow => [
        `${c.name} (${c.kind})`,
        c.grants.rate_limit
          ? c.grants.rate_limit_burst
            ? `${c.grants.rate_limit} · burst ${c.grants.rate_limit_burst}`
            : c.grants.rate_limit
          : c.kind === 'key' && serverRate
            ? `server’s, ${serverRate}`
            : 'none',
      ]),
    },
  ].filter((f) => f.rows.length);
  const applies: Node[] = [
    {
      id: 'auth',
      title: 'Authentication',
      kicker: 'Every call',
      detail: 'An API key, an admin token, or a signed-in user',
      facts: [
        {
          title: 'Who may call',
          rows: [
            ['API keys', String(reach.keys.length)],
            ['Roles (signed-in users)', String(reach.roles.length)],
            ['Header', 'X-API-Key, or Authorization: Bearer'],
            ['Without a key', '401'],
            ['Not granted it', '403'],
          ],
        },
      ],
    },
    withLimit.length || ownRate.length
      ? {
          id: 'rate',
          title: 'Rate limits',
          kicker: [
            ownRate.length ? 'The query' : null,
            withLimit.length ? `${withLimit.length} of ${plural(callers.length, 'caller')}` : null,
          ]
            .filter(Boolean)
            .join(' · '),
          detail: [...ownRate, ...new Set(withLimit.map((c) => c.grants.rate_limit))].join(', '),
          to: '/api-keys',
          facts: rateFacts,
        }
      : {
          id: 'rate',
          title: 'No rate limit',
          kicker: 'On its keys and roles',
          tone: 'muted',
          facts: rateFacts,
        },
    withIps.length
      ? {
          id: 'ips',
          title: 'IP allow-lists',
          kicker: `${withIps.length} of ${plural(callers.length, 'caller')}`,
          to: '/api-keys',
          facts: [
            {
              title: 'Allowed addresses',
              rows: callers.map((c): FactRow => [
                `${c.name} (${c.kind})`,
                (c.grants.allowed_ips ?? []).join(', ') || 'any',
              ]),
            },
          ],
        }
      : { id: 'ips', title: 'Any address', kicker: 'No IP allow-list', tone: 'muted' },
    v.mask.length || withMask.length
      ? {
          id: 'mask',
          title: 'Masking',
          kicker: [
            v.mask.length ? plural(v.mask.length, 'rule') + ' on the query' : '',
            withMask.length ? plural(withMask.length, 'caller') + ' add their own' : '',
          ]
            .filter(Boolean)
            .join(' · '),
          detail: v.mask
            .slice(0, 3)
            .map((m) => `${m.column} ${m.action}`)
            .join(', '),
          facts: [
            { title: 'On the query', rows: v.mask.map((m): FactRow => [m.column, m.action]) },
            ...withMask.map((c) => ({
              title: `${c.name} (${c.kind})`,
              rows: (c.grants.mask ?? []).map((m): FactRow => [m.column, m.action]),
            })),
          ].filter((f) => f.rows.length),
        }
      : { id: 'mask', title: 'No masking', kicker: 'Rows as the database returns them', tone: 'muted' },
  ];
  if (withRows.length)
    applies.push({
      id: 'limits',
      title: 'Row and time limits',
      kicker: `${withRows.length} of ${plural(callers.length, 'caller')}`,
      to: '/api-keys',
      facts: [
        {
          title: 'Per caller',
          rows: callers
            .filter((c) => c.grants.max_rows || c.grants.query_timeout)
            .map((c): FactRow => [
              `${c.name} (${c.kind})`,
              [
                c.grants.query_timeout ? `${c.grants.query_timeout} s` : null,
                c.grants.max_rows ? `${c.grants.max_rows.toLocaleString()} rows` : null,
              ]
                .filter(Boolean)
                .join(' · '),
            ]),
        },
      ],
    });
  if (v.agent_writes)
    applies.push({
      id: 'writes',
      title: v.agent_writes === 'approval' ? 'Writes need approval' : 'Agents may insert',
      kicker: 'Agent writes',
      to: '/approvals',
      facts: [
        {
          title: 'Agent writes',
          rows: [
            [
              'Kind',
              v.agent_writes === 'approval'
                ? 'each write approved by a person'
                : 'a single INSERT, no approval',
            ],
            ['Rows per write', String(v.max_affected_rows ?? 1)],
          ],
        },
      ],
    });

  // the API
  const api_: Node[] = [
    {
      id: 'query',
      title: query.name,
      kicker: `Saved query · v${v.version} ${published ? 'published' : v.status}`,
      tone: 'self',
      stat: live.data
        ? [
            plural(counts.total, 'run'),
            counts.errors ? plural(counts.errors, 'error') : '',
            counts.p95 !== null ? `p95 ${counts.p95} ms` : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : undefined,
      statWarn: counts.errors > 0,
      detail: v.placeholders.length
        ? `${plural(v.placeholders.length, 'parameter')}: ${v.placeholders.join(', ')}`
        : '',
      facts: queryFacts(query, v),
    },
  ];

  // Its response cache, between it and the database: what it keeps, and - live - how many calls it answers itself
  const share = hitShare(lately?.byQuery[query.name]);
  const hitsNow = now ? perSecond(now.byQuery[query.name]?.hits ?? 0, now) : 0;
  const store = setting('QUERYAPIGATE_REDIS_URL');
  const sinceStart = snaps.length ? snaps[snaps.length - 1]!.byQuery[query.name] : undefined;
  const mine = (cached.data ?? []).filter((e) => e.meta?.name === query.name);
  const cacheFacts: Facts = [
    {
      title: 'Response cache',
      rows: [
        ['TTL', v.cache_ttl ? `${v.cache_ttl} s, for v${v.version}` : 'off'] as FactRow,
        ...(store ? ([['Kept in', store]] as FactRow[]) : []),
        ...(sinceStart
          ? ([
              ['Hits since start', sinceStart.hits.toLocaleString()],
              ['Misses since start', sinceStart.misses.toLocaleString()],
            ] as FactRow[])
          : []),
        ...(share === null ? [] : ([['Hit share, 5 min', `${Math.round(100 * share)}%`]] as FactRow[])),
        ...(cached.data
          ? ([
              [
                'Cached now',
                mine.length
                  ? `${plural(mine.length, 'response')}, ${size(mine.reduce((n, e) => n + e.size_bytes, 0))}`
                  : 'nothing',
              ],
            ] as FactRow[])
          : []),
      ],
    },
  ];
  const cacheNodes: Node[] = [
    v.cache_ttl
      ? {
          id: 'cache',
          into: `${v.cache_ttl} s`,
          title: `Cached ${v.cache_ttl} s`,
          kicker: 'Response cache',
          stat: share === null ? undefined : `${Math.round(100 * share)}% hits, 5 min`,
          detail: 'A repeat call within that is answered here, without the database',
          hint: share === null ? undefined : `${rateText(hitsNow)} answered from the cache a second now`,
          to: '/caching',
          facts: cacheFacts,
        }
      : {
          id: 'cache',
          title: 'Not cached',
          kicker: 'Response cache',
          detail: 'Every call reaches the database',
          tone: 'muted',
          to: '/caching',
          facts: cacheFacts,
        },
  ];

  // Where it reads, in two columns: the databases - its connection, and each other database or schema its SQL names
  // (one connection can reach several: MySQL's databases, PostgreSQL's schemas, Trino's catalogs) - then each table,
  // a line from the database it's in. The tables are the server's parse of the SQL (sqlglot, CTEs left out); where it
  // can't parse it, read from the text.
  const isMongo = v.query_type === 'mongo';
  const collection = typeof v.mongo?.mongo_collection === 'string' ? v.mongo.mongo_collection : null;
  const parsed = flow.data && !flow.data.error ? flow.data.sources : null;
  const sources: Source[] = isMongo
    ? collection
      ? [{ catalog: null, schema: null, table: collection }]
      : []
    : (parsed ?? (flow.isPending && v.query_type === 'sql' ? [] : sourcesNamed(v.sql)));
  const FEEDS = 'Feeds';
  const DATABASES = 'Databases';
  const dbGroup = feeds.length ? DATABASES : undefined;
  const reads: Node[] = [];
  const connNow = lately?.byConnection[v.connection_name ?? ''];
  // the database's own load, from every API and ad-hoc query on it - not only this one's
  const connStat =
    now && connNow
      ? [
          `${rateText(perSecond(now.byConnection[v.connection_name ?? '']?.calls ?? 0, now))} queries/s`,
          connNow.failed ? `${pctOf(connNow.failed, connNow.calls)}% errors` : '',
        ]
          .filter(Boolean)
          .join(' · ') + ', all APIs'
      : undefined;
  if (conn)
    reads.push({
      id: 'conn',
      group: dbGroup,
      into: conn.db,
      title: conn.name,
      kicker: `${conn.db} connection${conn.active ? '' : ' · inactive'}`,
      stat: connStat,
      statWarn: Boolean(connNow?.failed),
      detail: [conn.host, conn.database].filter(Boolean).join(' / '),
      tone: conn.active ? undefined : 'warn',
      to: '/connections',
      facts: connectionFacts(
        conn,
        (allQueries.data ?? []).filter((q) => q.connection_name === conn.name).length,
      ),
    });
  else if (v.connection_name)
    reads.push({
      id: 'conn',
      group: dbGroup,
      title: v.connection_name,
      kicker: 'Connection',
      to: '/connections',
    });
  // a part naming the connection's own database is the connection - as `main` is on SQLite and DuckDB
  const own = new Set([(conn?.database ?? '').toLowerCase()]);
  if (conn?.db === 'sqlite' || conn?.db === 'duckdb') own.add('main');
  const partOf = (s: Source) => {
    const part = [s.catalog, s.schema].filter(Boolean).join('.');
    return part && !own.has(part.toLowerCase()) ? part : null;
  };
  for (const s of sources) {
    const part = partOf(s);
    if (!part || reads.some((n) => n.id === 'db:' + part)) continue;
    reads.push({
      id: 'db:' + part,
      group: dbGroup,
      title: part,
      kicker: partKind(conn?.db, Boolean(s.catalog)),
      detail: `Through ${v.connection_name ?? 'its connection'}`,
      facts: [
        {
          title: 'Where',
          rows: [
            ['Kind', partKind(conn?.db, Boolean(s.catalog))],
            ['Through', v.connection_name ?? 'its connection'],
            ['Tables of it read', String(sources.filter((x) => partOf(x) === part).length)],
          ],
        },
      ],
    });
  }
  const MAX_TABLES = 8;
  // each database's tables together, in the databases' order, so the lines don't cross
  const rank = (s: Source) => {
    const part = partOf(s);
    return reads.findIndex((n) => n.id === (part ? 'db:' + part : 'conn'));
  };
  const ordered = sources
    .map((s, i) => ({ s, i }))
    .sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i)
    .map(({ s }) => s);
  const tableNodes: Node[] = ordered.slice(0, MAX_TABLES).map((s) => {
    const part = partOf(s);
    return {
      id: 'table:' + [part, s.table].filter(Boolean).join('.'),
      title: s.table,
      kicker: isMongo ? 'Collection' : 'Table',
      hint: isMongo ? undefined : 'Named in its SQL',
      from: [{ id: part ? 'db:' + part : 'conn' }],
      facts: tableFacts(
        [s.catalog, s.schema, s.table].filter(Boolean).join('.'),
        flow.data && !flow.data.error ? flow.data.joins : [],
        flow.data?.columns?.find((c) => c.table === s.table)?.columns,
      ),
    };
  });
  if (sources.length > MAX_TABLES)
    tableNodes.push({
      id: 'table:more',
      title: `+${plural(sources.length - MAX_TABLES, 'more table')}`,
      kicker: 'Named in its SQL - see the SQL tab',
    });

  // what it feeds: the destinations its exports write to, beside the databases (every run is in run history too -
  // always, so not drawn)
  for (const d of [...new Set(feeds.map((e) => e.destination))])
    reads.push({
      id: 'dest:' + d,
      group: FEEDS,
      title: d,
      kicker: 'Destination',
      to: '/destinations',
      facts: [
        {
          title: 'Exports writing here',
          rows: feeds
            .filter((e) => e.destination === d)
            .map((e): FactRow => [e.name, `${e.format}${e.path ? ` → ${e.path}` : ''}`]),
        },
      ],
      stat: live.data ? plural(counts.byDestination[d] ?? 0, 'write') : undefined,
    });

  // Traffic: a line for each way its runs went - key to way in, into what applies and out of it to the API, on to its
  // connection and its exports' destinations - as thick as the last 24 hours' runs on it, with dots while runs travel it now.
  // Calls its cache answers aren't runs, so not in the stream: from /metrics, their dots go as far as the cache.
  const drawn = new Set(laneIds([who, ways, reads]));
  const pathCounts = published
    ? trafficCounts({ ...counts, total: kept.total, feeds, connection: Boolean(conn || v.connection_name) })
    : {};
  const traffic = trafficEdges(pathCounts, { lines: withHits(liveRuns.lines, hitsNow) }, drawn);
  const dbCount = reads.filter((n) => n.group !== FEEDS).length;
  const readsTitle = (dbCount > 1 ? 'Databases' : 'Database') + (feeds.length ? ' · feeds' : '');

  const lanes: Lane[] = [
    { title: 'Roles', nodes: roleNodes },
    { title: 'Who calls', nodes: who, ownLines: true },
    { title: 'Ways in', nodes: ways },
    { title: 'What applies', nodes: applies },
    { title: 'The API', nodes: api_ },
    { title: 'Cache', nodes: cacheNodes },
    { title: readsTitle, nodes: reads },
    { title: isMongo ? 'Collections' : 'Tables', nodes: tableNodes, ownLines: true },
  ].filter((l) => l.nodes.length);

  const rate = counts.total ? ` (${Math.round((100 * counts.errors) / counts.total)}%)` : '';
  // what the numbers leave out: runs history didn't keep, responses from the cache
  const notes = live.data ? (
    <>
      {partial ? (
        <span className="dim flow-note">
          {`The numbers on each box, and p95, are from the ${plural(kept.total, 'run')} history keeps of them.`}
        </span>
      ) : null}
      {v.cache_ttl ? (
        <span className="dim flow-note">Responses served from its cache aren't runs, so aren't counted.</span>
      ) : null}
    </>
  ) : null;
  const liveControl = !published ? null : liveRuns.down ? (
    <span
      className="live-label"
      title="The server's live runs can't be reached: the numbers are the last 24 hours'"
    >
      Live runs unavailable
    </span>
  ) : (
    <button
      type="button"
      className={'live-label live-toggle' + (paused ? ' paused' : '')}
      aria-pressed={!paused}
      title={
        paused
          ? 'Paused: the lines keep their numbers, without dots'
          : 'A dot is a run on its way, as it happens; a red one failed'
      }
      onClick={() => setPaused((p) => !p)}
    >
      <span className="live-dot" /> Live
    </button>
  );
  const fullButton = inPopup ? null : <FullViewButton full={full} what="the whole flow" />;
  // the board given the room it's in - the screen in full view, the popup in the API Catalog's
  const filled = full || inPopup;

  return (
    <>
      {/* in full view (and the popup) the board has the screen: Live and full view join its toolbar, the numbers
          its Inspector */}
      {filled ? null : (
        <div className="flow-bar">
          <p className="flow-summary">
            {live.isPending ? (
              'Counting the last 24 hours…'
            ) : live.isError ? (
              <span className="dim">Run history can't be read here, so no numbers: {live.error.message}</span>
            ) : (
              <>
                Last 24 hours, all versions: <b>{plural(counts.total, 'run')}</b>
                {counts.total ? (
                  <>
                    {' · '}
                    <span className={counts.errors ? 'flow-errors' : undefined}>
                      {plural(counts.errors, 'error')}
                      {rate}
                    </span>
                    {counts.p95 !== null && ` · p95 ${counts.p95} ms`}
                  </>
                ) : null}
                {notes}
              </>
            )}
          </p>
          {liveControl}
          {fullButton}
        </div>
      )}
      <FlowGraph
        lanes={lanes}
        label={`Everything ${query.name} touches`}
        traffic={paused ? traffic.map((e) => ({ ...e, dots: 0 })) : traffic}
        full={filled}
        tools={
          filled ? (
            <>
              {liveControl}
              {fullButton}
            </>
          ) : null
        }
        overview={
          <>
            <p className="fg-desc">
              Everything that touches <span className="mono">{query.name}</span>, left to right: who can call
              it, how, what applies on the way, and where its data comes from. Select a box to inspect it.
            </p>
            {live.isError ? (
              <p className="fg-desc dim">
                Run history can't be read here, so no numbers: {live.error.message}
              </p>
            ) : null}
            {live.data ? (
              <div>
                <h4 className="fg-h">Last 24 hours, all versions</h4>
                <dl className="fg-rows">
                  <div>
                    <dt>Runs</dt>
                    <dd>{counts.total}</dd>
                  </div>
                  <div>
                    <dt>Errors</dt>
                    <dd className={counts.errors ? 'flow-errors' : undefined}>
                      {counts.errors}
                      {rate}
                    </dd>
                  </div>
                  {counts.p95 !== null ? (
                    <div>
                      <dt>p95</dt>
                      <dd>{counts.p95} ms</dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>What applies</dt>
                    <dd>{laneCount({ title: 'What applies', nodes: applies })}</dd>
                  </div>
                </dl>
                {notes ? <p className="fg-notes">{notes}</p> : null}
              </div>
            ) : null}
            <div>
              <h4 className="fg-h">Reading the flow</h4>
              <ul className="flow-legend">
                <li>
                  <svg aria-hidden="true" width="26" height="8">
                    <path className="live" d="M1,4 H25" />
                  </svg>
                  runs in the last 24 hours, thicker for more
                </li>
                <li>
                  <svg aria-hidden="true" width="26" height="8">
                    <path d="M1,4 H25" />
                  </svg>
                  a way through, no runs on it
                </li>
                <li>
                  <i className="flow-key on" aria-hidden="true" />
                  applied to this API
                </li>
                <li>
                  <i className="flow-key" aria-hidden="true" />
                  available, currently off
                </li>
                {roleNodes.length ? (
                  <>
                    <li>
                      <svg aria-hidden="true" width="26" height="8">
                        <path d="M1,4 H25" />
                      </svg>
                      a role&apos;s grants apply to users signed in with it
                    </li>
                    <li>
                      <svg aria-hidden="true" width="26" height="8">
                        <path className="copy" d="M1,4 H25" />
                      </svg>
                      a key made from the role: a copy of its grants, made once - changing the role
                      doesn&apos;t change the key
                    </li>
                  </>
                ) : null}
              </ul>
            </div>
          </>
        }
      />
    </>
  );
}

type Run = Schemas['HistoryEntry'];

/** This query's runs over the last 24 hours, by the server's clock - every version, the newest 1000 at most. */
function useRuns24h(name: string) {
  const offset = useHealth().data?.utc_offset;
  return useQuery({
    queryKey: ['flow', 'runs', name, offset],
    enabled: offset !== undefined,
    retry: false,
    queryFn: async () => {
      // run history's times are the server's wall clock
      const since = new Date(Date.now() - 86_400_000 + parseOffset(offset ?? '+00:00') * 60_000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' ');
      return unwrap(
        await api.GET('/api/v1/history', { params: { query: { query: name, since, limit: 1000 } } }),
      );
    },
  });
}

/** The runs, counted: in all, failed, p95 duration, and by key, way in, destination, and key and way in together. */
function tally(runs: Run[]) {
  const byKey: Record<string, number> = {};
  const byTransport: Record<string, number> = {};
  const byDestination: Record<string, number> = {};
  const byPath: Record<string, number> = {};
  const durations: number[] = [];
  let errors = 0;
  for (const r of runs) {
    if (r.key_name) byKey[r.key_name] = (byKey[r.key_name] ?? 0) + 1;
    const way = r.transport ?? 'rest';
    byTransport[way] = (byTransport[way] ?? 0) + 1;
    if (r.key_name) byPath[r.key_name + '|' + way] = (byPath[r.key_name + '|' + way] ?? 0) + 1;
    if (r.destination) byDestination[r.destination] = (byDestination[r.destination] ?? 0) + 1;
    if (r.status !== 'success') errors += 1;
    if (typeof r.duration_ms === 'number') durations.push(r.duration_ms);
  }
  durations.sort((a, b) => a - b);
  const p95 = durations.length ? durations[Math.max(0, Math.ceil(0.95 * durations.length) - 1)]! : null;
  return {
    total: runs.length,
    errors,
    p95: p95 === null ? null : Math.round(p95),
    byKey,
    byTransport,
    byDestination,
    byPath,
  };
}

/** Every box id of these lanes' nodes. */
function laneIds(lanes: Node[][]) {
  return ['query', 'applies', 'cache', ...lanes.flat().map((n) => n.id)];
}

/** The live flow's windows: the cache's hit share and the database's share failing over the last five minutes, and
 * rates now over the last ten seconds - as Home's. */
const LATELY = 5 * 60_000;

/** A share in whole percent, but never 0 for some: "<1". */
const pctOf = (part: number, whole: number) => {
  const p = (100 * part) / whole;
  return p > 0 && p < 1 ? '<1' : String(Math.round(p));
};
const NOW = 10_000;

/** The live lines with the calls its cache answered added on the way to it - over REST (MCP calls aren't cached). */
function withHits(lines: Record<string, { perSecond: number; failed: boolean }>, hitsPerSecond: number) {
  if (hitsPerSecond <= 0) return lines;
  const out = { ...lines };
  for (const id of ['rest|applies', 'applies|query', 'query|cache'])
    out[id] = { perSecond: (out[id]?.perSecond ?? 0) + hitsPerSecond, failed: out[id]?.failed ?? false };
  return out;
}

const feedsOf = (exports: { name: string; query: string; destination: string }[] | undefined, name: string) =>
  (exports ?? []).filter((e) => e.query === name);
