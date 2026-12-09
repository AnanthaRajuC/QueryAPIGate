import { useQuery } from '@tanstack/react-query';
import { Fragment, useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Link } from 'react-router';

import { api, unwrap, type Schemas } from '@/api/client';
import { useConnections, useHealth, type ApiKeyEntry, type RoleEntry } from '@/app/data';
import { useLive } from '@/app/live';
import { LiveLines, type LiveEdge } from '@/components/LiveLines';
import { setFlowFull, useFlowFull } from '@/lib/flowFull';
import { hitShare, perSecond, windowOf } from '@/lib/live';
import { rateText } from '@/lib/metrics';
import { parseOffset } from '@/lib/time';
import { useExports } from '@/features/exports/shared';

import { useQueryFlow, useQueryStats } from './api';
import { PASS_THROUGH, trafficCounts, trafficEdges, useLiveRunsOf } from './traffic';
import type { Reach } from './reach';

// A query's Flow tab: everything this API touches, read left to right - who can call it, the ways in, what applies on
// the way (authentication, rate limits, IP allow-lists, masking, caching, limits), the API itself, where it reads,
// and what it feeds. Laid out in fixed columns, not drawn: it is the configuration as it is, each box a link to the
// screen that changes it. From what the Console already reads.
//
// Its live numbers are the last 24 hours: the API's runs and errors from the server's counts of every run (GET
// /api/v1/queries/{name}/stats), and from run history (GET /api/v1/history, this query, up to 1000 runs) the runs on
// each key, way in and destination they came through, and p95 duration - of the runs history keeps. A cached response
// isn't a run, so neither is counted - nor guessed.

type Query = Schemas['Query'];
type Version = Query['versions'][number];

type Node = {
  id: string;
  title: string;
  kicker: string;
  detail?: ReactNode;
  /** The screen that changes it. */
  to?: string;
  /** Its live number, last 24 hours: "12 calls". */
  stat?: string;
  /** Some of those calls failed. */
  statWarn?: boolean;
  /** muted: something absent ("not cached"); warn: worth a look (a revoked key, an inactive connection); self: the API. */
  tone?: 'muted' | 'warn' | 'self';
  /** The heading it's drawn under, within its lane - Who calls has API keys and the rest. */
  group?: string;
  /** In a lane of its own lines (`ownLines`): the boxes of the lane before it that a line comes from - dashed for a
   * copy (a key made from a role). */
  from?: { id: string; copy?: boolean }[];
  /** Said on hover. */
  hint?: string;
};

/** `ownLines`: lines into this lane come only from its boxes' `from`, not from every box of the lane before. */
type Lane = { title: string; nodes: Node[]; ownLines?: boolean };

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
}: {
  query: Query;
  v: Version;
  reach: Reach;
  keys: Record<string, ApiKeyEntry>;
  roles: Record<string, RoleEntry>;
}) {
  const connections = useConnections();
  const exports = useExports();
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
  // full view: ends with Esc, and whenever the tab goes (another tab, another query, another screen)
  const full = useFlowFull();
  useEffect(() => () => setFlowFull(false), []);
  useEffect(() => {
    if (!full) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFlowFull(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [full]);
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
    });
  who.push({
    id: 'admins',
    group: OTHERS,
    title: 'Administrators',
    kicker: 'Console and Management API',
    to: '/administrators',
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
    });
    ways.push(
      v.mcp
        ? {
            id: 'mcp',
            title: query.name,
            kicker: 'MCP tool',
            to: '/mcp?tab=tools',
            stat: runs(counts.byTransport.mcp),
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
      stat: live.data ? plural(counts.byDestination[e.destination] ?? 0, 'run') : undefined,
    });

  // what applies on the way
  const grants = callers.map((c) => c.grants);
  const withLimit = callers.filter((c) => c.grants.rate_limit);
  const withIps = callers.filter((c) => (c.grants.allowed_ips ?? []).length);
  const withMask = callers.filter((c) => (c.grants.mask ?? []).length);
  const withRows = grants.filter((g) => g.max_rows || g.query_timeout);
  const applies: Node[] = [
    {
      id: 'auth',
      title: 'Authentication',
      kicker: 'Every call',
      detail: 'An API key, an admin token, or a signed-in user',
    },
    withLimit.length
      ? {
          id: 'rate',
          title: 'Rate limits',
          kicker: `${withLimit.length} of ${plural(callers.length, 'caller')}`,
          detail: [...new Set(withLimit.map((c) => c.grants.rate_limit))].join(', '),
          to: '/api-keys',
        }
      : { id: 'rate', title: 'No rate limit', kicker: 'On its keys and roles', tone: 'muted' },
    withIps.length
      ? {
          id: 'ips',
          title: 'IP allow-lists',
          kicker: `${withIps.length} of ${plural(callers.length, 'caller')}`,
          to: '/api-keys',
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
        }
      : { id: 'mask', title: 'No masking', kicker: 'Rows as the database returns them', tone: 'muted' },
  ];
  if (withRows.length)
    applies.push({
      id: 'limits',
      title: 'Row and time limits',
      kicker: `${withRows.length} of ${plural(callers.length, 'caller')}`,
      to: '/api-keys',
    });
  if (v.agent_writes)
    applies.push({
      id: 'writes',
      title: v.agent_writes === 'approval' ? 'Writes need approval' : 'Agents may insert',
      kicker: 'Agent writes',
      to: '/approvals',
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
    },
  ];

  // Its response cache, between it and the database: what it keeps, and - live - how many calls it answers itself
  const share = hitShare(lately?.byQuery[query.name]);
  const hitsNow = now ? perSecond(now.byQuery[query.name]?.hits ?? 0, now) : 0;
  const cacheNodes: Node[] = [
    v.cache_ttl
      ? {
          id: 'cache',
          title: `Cached ${v.cache_ttl} s`,
          kicker: 'Response cache',
          stat: share === null ? undefined : `${Math.round(100 * share)}% hits, 5 min`,
          detail: 'A repeat call within that is answered here, without the database',
          hint: share === null ? undefined : `${rateText(hitsNow)} answered from the cache a second now`,
          to: '/caching',
        }
      : {
          id: 'cache',
          title: 'Not cached',
          kicker: 'Response cache',
          detail: 'Every call reaches the database',
          tone: 'muted',
          to: '/caching',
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
      title: conn.name,
      kicker: `${conn.db} connection${conn.active ? '' : ' · inactive'}`,
      stat: connStat,
      statWarn: Boolean(connNow?.failed),
      detail: [conn.host, conn.database].filter(Boolean).join(' / '),
      tone: conn.active ? undefined : 'warn',
      to: '/connections',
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

  return (
    <>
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
                    {plural(counts.errors, 'error')} ({Math.round((100 * counts.errors) / counts.total)}%)
                  </span>
                  {counts.p95 !== null && ` · p95 ${counts.p95} ms`}
                </>
              ) : null}
              {partial ? (
                <span className="dim flow-note">
                  {`The numbers on each box, and p95, are from the ${plural(kept.total, 'run')} history keeps of them.`}
                </span>
              ) : null}
              {v.cache_ttl ? (
                <span className="dim flow-note">
                  Responses served from its cache aren't runs, so aren't counted.
                </span>
              ) : null}
            </>
          )}
        </p>
        {published && (
          <span
            className="live-label"
            title={
              liveRuns.down
                ? "The server's live runs can't be reached: the numbers are the last 24 hours'"
                : 'A dot is a run on its way, as it happens; a red one failed'
            }
          >
            {liveRuns.down ? (
              'Live runs unavailable'
            ) : (
              <>
                <span className="live-dot" /> Live
              </>
            )}
          </span>
        )}
        <button
          type="button"
          className="btn icon ghost flow-full-toggle"
          aria-pressed={full}
          aria-label={full ? 'Exit full view' : 'Full view'}
          title={
            full
              ? 'Exit full view (Esc)'
              : 'Full view: hide the sidebar and the details above, to see the whole flow'
          }
          onClick={() => setFlowFull(!full)}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d={full ? 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5' : 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5'}
            />
          </svg>
        </button>
      </div>
      <FlowCanvas lanes={lanes} label={`Everything ${query.name} touches`} traffic={traffic} />
      <p className="flow-legend dim">
        <span>
          <i className="flow-key on" aria-hidden="true" />
          Applied to this API
        </span>
        <span>
          <i className="flow-key" aria-hidden="true" />
          Available, currently off
        </span>
        {roleNodes.length ? (
          <>
            <span>
              <svg aria-hidden="true" width="26" height="8">
                <path d="M1,4 H25" />
              </svg>
              a role's grants apply to users signed in with it
            </span>
            <span>
              <svg aria-hidden="true" width="26" height="8">
                <path className="copy" d="M1,4 H25" />
              </svg>
              a key made from the role: a copy of its grants, made once - changing the role doesn't change the
              key
            </span>
          </>
        ) : null}
      </p>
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

/** The lanes side by side, and lines between them: every box of a lane meets at one point, which fans out to every
 * box of the next - drawn once laid out, and again when the size changes. */
function FlowCanvas({ lanes, label, traffic }: { lanes: Lane[]; label: string; traffic: LiveEdge[] }) {
  const canvas = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const markerId = 'flow-arrow' + useId().replace(/:/g, '');
  useLayoutEffect(() => {
    const el = canvas.current;
    const lines = svg.current;
    if (!el || !lines) return;
    const draw = () => {
      // Layout offsets, not getBoundingClientRect(): the Font size preference zooms the page, and on-screen boxes
      // are zoomed while the SVG's own coordinates are not. A box's offsets are within its lane, a lane's within
      // the canvas (both positioned).
      const cols = [...el.querySelectorAll<HTMLElement>('.flow-lane')];
      const ns = 'http://www.w3.org/2000/svg';
      lines.replaceChildren();
      const defs = document.createElementNS(ns, 'defs');
      const marker = document.createElementNS(ns, 'marker');
      for (const [k, val] of Object.entries({
        id: markerId,
        viewBox: '0 0 10 10',
        refX: '8',
        refY: '5',
        markerWidth: '7',
        markerHeight: '7',
        orient: 'auto-start-reverse',
      }))
        marker.setAttribute(k, val);
      const head = document.createElementNS(ns, 'path');
      head.setAttribute('d', 'M0,1 L9,5 L0,9 z');
      marker.appendChild(head);
      defs.appendChild(marker);
      lines.appendChild(defs);
      lines.setAttribute('width', String(el.scrollWidth));
      lines.setAttribute('height', String(el.scrollHeight));
      const centre = (lane: HTMLElement) => (n: HTMLElement) => {
        const left = lane.offsetLeft + n.offsetLeft;
        return { left, right: left + n.offsetWidth, y: lane.offsetTop + n.offsetTop + n.offsetHeight / 2 };
      };
      const curve = (x1: number, y1: number, x2: number, y2: number, copy = false) => {
        const path = document.createElementNS(ns, 'path');
        const bend = (x2 - x1) / 2;
        path.setAttribute('d', `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`);
        if (copy) path.setAttribute('class', 'copy');
        lines.appendChild(path);
      };
      for (let i = 0; i < cols.length - 1; i++) {
        if (lanes[i + 1]?.ownLines) {
          // one line per `from`, box to box
          const box = (lane: HTMLElement, id: string) =>
            [...lane.querySelectorAll<HTMLElement>('.flow-node')].find((n) => n.dataset.id === id);
          for (const n of lanes[i + 1]!.nodes)
            for (const f of n.from ?? []) {
              const a = box(cols[i]!, f.id);
              const b = box(cols[i + 1]!, n.id);
              if (!a || !b) continue;
              const p = centre(cols[i]!)(a);
              const q = centre(cols[i + 1]!)(b);
              curve(p.right, p.y, q.left, q.y, f.copy);
            }
          continue;
        }
        // every box of one lane reaches every box of the next: one arrow, card to card, at their middle
        const a = cols[i]!;
        const b = cols[i + 1]!;
        const y = Math.max(a.offsetTop, b.offsetTop) + Math.min(a.offsetHeight, b.offsetHeight) / 2;
        const arrow = document.createElementNS(ns, 'path');
        const x1 = a.offsetLeft + a.offsetWidth + 4;
        const x2 = b.offsetLeft - 6;
        arrow.setAttribute('d', `M${x1},${y} H${x2}`);
        arrow.setAttribute('class', 'arrow');
        arrow.setAttribute('marker-end', `url(#${markerId})`);
        lines.appendChild(arrow);
      }
    };
    draw();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(draw);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [lanes, markerId]);

  return (
    <div className="flow-scroll">
      <div className="flow-canvas" ref={canvas} role="group" aria-label={label}>
        <svg className="flow-lines" ref={svg} aria-hidden="true" />
        <LiveLines host={canvas} edges={traffic} attr="id" level={PASS_THROUGH} />
        {lanes.map((lane) => (
          <section
            key={lane.title}
            className={lane.title === 'The API' ? 'flow-lane self' : 'flow-lane'}
            aria-label={lane.title}
            data-id={lane.title === 'What applies' ? 'applies' : undefined}
          >
            <h3>
              <Icon name={LANE_ICON[lane.title]} />
              <span>{lane.title}</span>
              {laneCount(lane) ? <span className="flow-count">· {laneCount(lane)}</span> : null}
            </h3>
            {grouped(lane.nodes).map(({ group, nodes }, i) =>
              group ? (
                // not positioned: its boxes' offsets stay the lane's, which the lines are drawn from
                <div key={group} className="flow-group" role="group" aria-label={group}>
                  <h4>{group}</h4>
                  {nodes.map((n) => (
                    <FlowBox key={n.id} node={n} applies={lane.title === 'What applies'} />
                  ))}
                </div>
              ) : (
                nodes.map((n) => <FlowBox key={n.id + i} node={n} applies={lane.title === 'What applies'} />)
              ),
            )}
          </section>
        ))}
      </div>
    </div>
  );
}

/** Line icons (24 x 24, stroked): each box's by what it is, each lane's by what it holds. */
const ICONS: Record<string, string> = {
  users:
    'M16 19v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6M21 19v-1a4 4 0 0 0-3-3.9M15.5 4.1a3 3 0 0 1 0 5.8',
  user: 'M19 20v-1.5a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4V20M12 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7',
  key: 'M14.5 9.5a4 4 0 1 0-1.2 2.9L20 19M17 16l2-2M15 14l1.5-1.5',
  bot: 'M12 4v3M6 8h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2M9 13h.01M15 13h.01',
  terminal: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1M7 10l3 2-3 2M12 15h4',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18',
  plug: 'M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0zM12 16v5',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18M12 7v5l3 2',
  pause: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18M10 9v6M14 9v6',
  lock: 'M6 11h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1M8 11V8a4 4 0 0 1 8 0v3',
  gauge: 'M4.5 17a8.5 8.5 0 1 1 15 0M12 13l3.5-4',
  pin: 'M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11M12 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5',
  eyeOff:
    'M3 3l18 18M10.6 6.1A9.5 9.5 0 0 1 21 12a12 12 0 0 1-2.4 3.2M6.6 6.6A12 12 0 0 0 3 12s3.5 6 9 6a8.8 8.8 0 0 0 4.4-1.2M9.9 9.9a3 3 0 0 0 4.2 4.2',
  bolt: 'M13 3 5 13.5h6L10 21l8-10.5h-6z',
  rows: 'M4 6h16M4 12h16M4 18h9M17 16v5M15 19l2 2 2-2',
  pencil: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  code: 'M9 8l-4 4 4 4M15 8l4 4-4 4',
  database:
    'M12 8c4.4 0 8-1.3 8-3s-3.6-3-8-3-8 1.3-8 3 3.6 3 8 3M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  layers: 'M12 3 3 8l9 5 9-5zM3 13l9 5 9-5',
  table: 'M4 4h16v16H4zM4 10h16M10 10v10',
  send: 'M21 3 10 14M21 3l-7 18-4-7-7-4z',
  login: 'M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 16l4-4-4-4M14 12H4',
  shield: 'M12 3 5 6v6c0 4.4 3 7.6 7 9 4-1.4 7-4.6 7-9V6z',
};
const NODE_ICON: [string, string][] = [
  ['role:', 'users'],
  ['key:', 'key'],
  ['signed-in', 'user'],
  ['agents', 'bot'],
  ['admins', 'terminal'],
  ['unpublished', 'pause'],
  ['rest', 'globe'],
  ['mcp', 'plug'],
  ['export:', 'clock'],
  ['auth', 'lock'],
  ['rate', 'gauge'],
  ['ips', 'pin'],
  ['mask', 'eyeOff'],
  ['cache', 'bolt'],
  ['limits', 'rows'],
  ['writes', 'pencil'],
  ['query', 'code'],
  ['conn', 'database'],
  ['db:', 'layers'],
  ['table:', 'table'],
  ['dest:', 'send'],
];
const LANE_ICON: Record<string, string> = {
  Roles: 'users',
  'Who calls': 'users',
  'Ways in': 'login',
  'What applies': 'shield',
  'The API': 'code',
  Cache: 'bolt',
  Database: 'database',
  Databases: 'database',
  'Database · feeds': 'database',
  'Databases · feeds': 'database',
  Tables: 'table',
  Collections: 'table',
};

function Icon({ name }: { name: string | undefined }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={ICONS[name ?? ''] ?? ICONS.code} />
    </svg>
  );
}

/** A lane's count, after its title: how many boxes - for What applies, how many of them are on. */
function laneCount(lane: Lane) {
  const boxes = lane.nodes.filter((n) => !n.id.endsWith(':more'));
  if (lane.title === 'What applies')
    return `${boxes.filter((n) => n.tone !== 'muted').length} of ${boxes.length} on`;
  if (lane.title === 'The API' || lane.title === 'Cache') return null;
  return String(boxes.length);
}

/** A lane's boxes in runs of the same group, in order. */
function grouped(nodes: Node[]) {
  const runs: { group?: string; nodes: Node[] }[] = [];
  for (const n of nodes) {
    const last = runs[runs.length - 1];
    if (last && last.group === n.group) last.nodes.push(n);
    else runs.push({ group: n.group, nodes: [n] });
  }
  return runs;
}

/** A name with a place to break after each _ . / and - so a long one wraps between its parts, not mid-word. */
function breakable(text: string) {
  const parts = text.split(/(?<=[_./-])/);
  return parts.length < 2
    ? text
    : parts.map((part, i) => (
        <Fragment key={i}>
          {part}
          {i < parts.length - 1 ? <wbr /> : null}
        </Fragment>
      ));
}

function FlowBox({ node, applies }: { node: Node; applies?: boolean }) {
  const icon = NODE_ICON.find(([prefix]) => node.id.startsWith(prefix))?.[1];
  const self = node.tone === 'self';
  const body = (
    <>
      <span className="flow-icon">
        <Icon name={icon} />
      </span>
      <span className="flow-text">
        <span className="flow-kicker">
          {node.kicker}
          {node.stat && !self ? (
            <>
              {' · '}
              <span className={node.statWarn ? 'flow-errors' : undefined}>{node.stat}</span>
            </>
          ) : null}
        </span>
        <span className="flow-title">{breakable(node.title)}</span>
        {node.detail ? <span className="flow-detail">{node.detail}</span> : null}
        {node.stat && self ? (
          <span className={'flow-stat' + (node.statWarn ? ' warn' : '')}>
            {/* each figure stays whole ("p95 36 ms"); lines break only between them */}
            {node.stat
              .split(' · ')
              .map((figure) => figure.replace(/ /g, '\u00a0'))
              .join(' · ')}
          </span>
        ) : null}
      </span>
    </>
  );
  const cls = ['flow-node', node.tone, applies && node.tone !== 'muted' ? 'on' : '']
    .filter(Boolean)
    .join(' ');
  return node.to ? (
    <Link className={cls} to={node.to} title={node.hint} data-id={node.id}>
      {body}
    </Link>
  ) : (
    <div className={cls} title={node.hint} data-id={node.id}>
      {body}
    </div>
  );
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
