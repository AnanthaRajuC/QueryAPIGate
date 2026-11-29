import { useQuery } from '@tanstack/react-query';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Link } from 'react-router';

import { api, unwrap, type Schemas } from '@/api/client';
import { useConnections, useHealth, type ApiKeyEntry, type RoleEntry } from '@/app/data';
import { parseOffset } from '@/lib/time';
import { useExports } from '@/features/exports/shared';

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
};

type Lane = { title: string; nodes: Node[] };

/** How many callers of one kind are drawn before the rest fold into "+N more". */
const MAX_CALLERS = 5;

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** The tables its SQL names after FROM and JOIN - read from the text, so a guide, not a parse. */
function tablesNamed(sql: string | null | undefined): string[] {
  if (!sql) return [];
  const found = new Set<string>();
  for (const m of sql.matchAll(/\b(?:from|join)\s+([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?)/gi))
    found.add(m[1]!);
  return [...found];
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

  // who calls
  const who: Node[] = [];
  const keyNodes = reach.keys.map<Node>((k) => ({
    id: 'key:' + k.name,
    title: k.name,
    kicker: k.active === false ? 'API key · revoked' : 'API key',
    tone: k.active === false ? 'warn' : undefined,
    stat: runs(counts.byKey[k.name]),
    to: `/api-keys/${encodeURIComponent(k.name)}`,
  }));
  who.push(...keyNodes.slice(0, MAX_CALLERS));
  if (keyNodes.length > MAX_CALLERS)
    who.push({
      id: 'key:more',
      title: `+${plural(keyNodes.length - MAX_CALLERS, 'more key')}`,
      kicker: 'API keys',
      to: '/api-keys',
    });
  for (const r of reach.roles.slice(0, MAX_CALLERS))
    who.push({
      id: 'role:' + r.name,
      title: r.name,
      kicker: 'Role - keys and signed-in users',
      to: '/roles',
    });
  if (reach.roles.length > MAX_CALLERS)
    who.push({
      id: 'role:more',
      title: `+${plural(reach.roles.length - MAX_CALLERS, 'more role')}`,
      kicker: 'Roles',
      to: '/roles',
    });
  if (agents.length)
    who.push({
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

  // where it reads
  const reads: Node[] = [];
  if (conn)
    reads.push({
      id: 'conn',
      title: conn.name,
      kicker: `${conn.db} connection${conn.active ? '' : ' · inactive'}`,
      detail: [conn.host, conn.database].filter(Boolean).join(' / '),
      tone: conn.active ? undefined : 'warn',
      to: '/connections',
    });
  else if (v.connection_name)
    reads.push({ id: 'conn', title: v.connection_name, kicker: 'Connection', to: '/connections' });
  const collection = typeof v.mongo?.mongo_collection === 'string' ? v.mongo.mongo_collection : null;
  const tables = v.query_type === 'mongo' ? (collection ? [collection] : []) : tablesNamed(v.sql);
  for (const t of tables.slice(0, 6))
    reads.push({
      id: 'table:' + t,
      title: t,
      kicker: v.query_type === 'mongo' ? 'Collection' : 'Table, named in its SQL',
    });

  // what it feeds: the destinations its exports write to (every run is in run history too - always, so not drawn)
  const fed: Node[] = [];
  for (const d of [...new Set(feeds.map((e) => e.destination))])
    fed.push({
      id: 'dest:' + d,
      title: d,
      kicker: 'Destination',
      to: '/destinations',
      stat: live.data ? plural(counts.byDestination[d] ?? 0, 'write') : undefined,
    });

  const lanes: Lane[] = [
    { title: 'Who calls', nodes: who },
    { title: 'Ways in', nodes: ways },
    { title: 'What applies', nodes: applies },
    { title: 'The API', nodes: api_ },
    { title: 'Reads', nodes: reads },
    { title: 'Feeds', nodes: fed },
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
      for (let i = 0; i < cols.length - 1; i++) {
        const left = [...cols[i]!.querySelectorAll<HTMLElement>('.flow-node')].map(centre(cols[i]!));
        const right = [...cols[i + 1]!.querySelectorAll<HTMLElement>('.flow-node')].map(centre(cols[i + 1]!));
        if (!left.length || !right.length) continue;
        const x = (Math.max(...left.map((p) => p.right)) + Math.min(...right.map((p) => p.left))) / 2;
        const ys = [...left, ...right].map((p) => p.y);
        const y = (Math.min(...ys) + Math.max(...ys)) / 2;
        const curve = (x1: number, y1: number, x2: number, y2: number) => {
          const path = document.createElementNS(ns, 'path');
          const bend = (x2 - x1) / 2;
          path.setAttribute('d', `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`);
          lines.appendChild(path);
        };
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
            {lane.nodes.map((n) => (
              <FlowBox key={n.id} node={n} />
            ))}
          </section>
        ))}
      </div>
    </div>
  );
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
    <Link className={cls} to={node.to}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}
