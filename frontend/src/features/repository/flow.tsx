import { useQuery } from '@tanstack/react-query';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Link } from 'react-router';

import { api, unwrap, type Schemas } from '@/api/client';
import { useConnections, useHealth, type ApiKeyEntry, type RoleEntry } from '@/app/data';
import { parseOffset } from '@/lib/time';
import { useExports } from '@/features/exports/shared';

import { useQueryFlow } from './api';
import type { Reach } from './reach';

// A query's Flow tab: everything this API touches, read left to right - who can call it, the ways in, what applies on
// the way (authentication, rate limits, IP allow-lists, masking, caching, limits), the API itself, where it reads,
// and what it feeds. Laid out in fixed columns, not drawn: it is the configuration as it is, each box a link to the
// screen that changes it. From what the Console already reads.
//
// Its live numbers are the last 24 hours of run history (GET /api/v1/history, this query, up to 1000 runs): runs on
// each key, way in and destination they came through, and the API's own calls, errors and p95 duration. A cached
// response isn't a run, so neither is counted - nor guessed.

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
  const flow = useQueryFlow(query.name, v.version, v.query_type === 'sql');
  const counts = tally(live.data?.items ?? []);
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
    v.cache_ttl
      ? { id: 'cache', title: `Cached ${v.cache_ttl} s`, kicker: 'Response cache', to: '/caching' }
      : { id: 'cache', title: 'Not cached', kicker: 'Response cache', tone: 'muted', to: '/caching' },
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
  if (conn)
    reads.push({
      id: 'conn',
      group: dbGroup,
      title: conn.name,
      kicker: `${conn.db} connection${conn.active ? '' : ' · inactive'}`,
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

  const lanes: Lane[] = [
    { title: 'Roles', nodes: roleNodes },
    { title: 'Who calls', nodes: who, ownLines: true },
    { title: 'Ways in', nodes: ways },
    { title: 'What applies', nodes: applies },
    { title: 'The API', nodes: api_ },
    { title: feeds.length ? 'Reads · feeds' : 'Reads', nodes: reads },
    { title: isMongo ? 'Collections' : 'Tables', nodes: tableNodes, ownLines: true },
  ].filter((l) => l.nodes.length);

  return (
    <>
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
            {live.data?.next_cursor ? ' - the newest 1000 runs' : ''}
            {v.cache_ttl ? (
              <span className="dim flow-note">
                Responses served from its cache aren't runs, so aren't counted.
              </span>
            ) : null}
          </>
        )}
      </p>
      <FlowCanvas lanes={lanes} label={`Everything ${query.name} touches`} />
      {roleNodes.length ? (
        <p className="flow-legend dim">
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
        </p>
      ) : null}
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

/** The runs, counted: in all, failed, p95 duration, and by key, way in and destination. */
function tally(runs: Run[]) {
  const byKey: Record<string, number> = {};
  const byTransport: Record<string, number> = {};
  const byDestination: Record<string, number> = {};
  const durations: number[] = [];
  let errors = 0;
  for (const r of runs) {
    if (r.key_name) byKey[r.key_name] = (byKey[r.key_name] ?? 0) + 1;
    const way = r.transport ?? 'rest';
    byTransport[way] = (byTransport[way] ?? 0) + 1;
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
  };
}

/** The lanes side by side, and lines between them: every box of a lane meets at one point, which fans out to every
 * box of the next - drawn once laid out, and again when the size changes. */
function FlowCanvas({ lanes, label }: { lanes: Lane[]; label: string }) {
  const canvas = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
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
        const left = [...cols[i]!.querySelectorAll<HTMLElement>('.flow-node')].map(centre(cols[i]!));
        const right = [...cols[i + 1]!.querySelectorAll<HTMLElement>('.flow-node')].map(centre(cols[i + 1]!));
        if (!left.length || !right.length) continue;
        const x = (Math.max(...left.map((p) => p.right)) + Math.min(...right.map((p) => p.left))) / 2;
        const ys = [...left, ...right].map((p) => p.y);
        const y = (Math.min(...ys) + Math.max(...ys)) / 2;
        for (const p of left) curve(p.right, p.y, x, y);
        for (const p of right) curve(x, y, p.left, p.y);
        const dot = document.createElementNS(ns, 'circle');
        dot.setAttribute('cx', String(x));
        dot.setAttribute('cy', String(y));
        dot.setAttribute('r', '3');
        lines.appendChild(dot);
      }
    };
    draw();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(draw);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [lanes]);

  return (
    <div className="flow-scroll">
      <div className="flow-canvas" ref={canvas} role="group" aria-label={label}>
        <svg className="flow-lines" ref={svg} aria-hidden="true" />
        {lanes.map((lane) => (
          <section key={lane.title} className="flow-lane" aria-label={lane.title}>
            <h3>{lane.title}</h3>
            {grouped(lane.nodes).map(({ group, nodes }, i) =>
              group ? (
                // not positioned: its boxes' offsets stay the lane's, which the lines are drawn from
                <div key={group} className="flow-group" role="group" aria-label={group}>
                  <h4>{group}</h4>
                  {nodes.map((n) => (
                    <FlowBox key={n.id} node={n} />
                  ))}
                </div>
              ) : (
                nodes.map((n) => <FlowBox key={n.id + i} node={n} />)
              ),
            )}
          </section>
        ))}
      </div>
    </div>
  );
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

function FlowBox({ node }: { node: Node }) {
  const body = (
    <>
      <span className="flow-kicker">{node.kicker}</span>
      <span className="flow-title">{node.title}</span>
      {node.detail ? <span className="flow-detail">{node.detail}</span> : null}
      {node.stat ? <span className={'flow-stat' + (node.statWarn ? ' warn' : '')}>{node.stat}</span> : null}
    </>
  );
  const cls = 'flow-node' + (node.tone ? ' ' + node.tone : '');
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
