import { useQuery } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';

import { apiFetch } from '@/api/client';
import { alertTab, useAlertFeed, type Alert } from '@/app/alerts';
import { useAllQueries, useApiKeys, useConnections, useHealth } from '@/app/data';
import { useServerPulse } from '@/app/metrics';
import { LiveChart } from '@/components/LiveChart';
import { LiveLines, type LiveEdge } from '@/components/LiveLines';
import { StatTile } from '@/components/StatTile';
import { Time } from '@/components/Time';
import {
  dotsFor,
  hitShare,
  msText,
  NO_CALLS,
  parseLimit,
  perSecond,
  timeline,
  windowOf,
  type Snapshot,
  type Tally,
} from '@/lib/live';
import { rateText, uptimeText } from '@/lib/metrics';
import { absolute } from '@/lib/time';

// Home's live parts (marketing plan, 2026-12-09): what needs attention in one sentence, the numbers now, traffic over
// the last minutes, where it flows, the busiest APIs, the server's health and who runs close to a limit. All from the
// shared /metrics poll (app/live.ts), as rates over the windows below - not totals since the server started.

/** "Now": the requests tile and the dots. */
export const NOW = 10_000;
/** The flow's boxes, the error share and the latency: steadier than "now". */
export const RECENT = 5 * 60_000;
/** Busiest APIs: the last minute. */
export const MINUTE = 60_000;

const pct = (part: number, whole: number) => (whole > 0 ? (100 * part) / whole : 0);
const pctText = (v: number) => (v > 0 && v < 0.1 ? '<0.1' : Number(v.toFixed(1)).toString());

const SEVERITY_RANK = { critical: 0, warning: 1, info: 2 } as const;

/** Whether failures are rising: the last minute's share against the four before it. */
function trend(snaps: Snapshot[]): 'rising' | 'falling' | null {
  const recent = windowOf(snaps, MINUTE);
  const all = windowOf(snaps, RECENT);
  if (!recent || !all || all.seconds < 2 * 60) return null;
  const before = { calls: all.calls - recent.calls, failed: all.failed - recent.failed };
  const now = pct(recent.failed, recent.calls);
  const was = pct(before.failed, before.calls);
  if (now > was * 1.5 && now - was >= 1) return 'rising';
  if (now < was / 1.5 && was - now >= 1) return 'falling';
  return null;
}

/** The gateway's health in one sentence, across the page: its most pressing alert - and, while calls fail, how many
 * and which way it's going - or, all clear, what it's doing. The Alerts screen's feed and the live numbers. */
export function HealthBanner({ snaps }: { snaps: Snapshot[] | null }) {
  const { query, active, urgent } = useAlertFeed();
  const connections = useConnections().data ?? [];
  const recent = snaps ? windowOf(snaps, RECENT) : null;
  const now = snaps ? windowOf(snaps, NOW) : null;
  const failing = recent && recent.calls ? pct(recent.failed, recent.calls) : 0;
  const direction = snaps ? trend(snaps) : null;
  const failedClause =
    failing >= 1
      ? `${pctText(failing)}% of calls in the last 5 minutes failed${direction ? `, ${direction}` : ''}.`
      : null;
  let tone = 'ok';
  let body: ReactNode;
  if (query.isError) body = <span className="dim">Alerts need the admin key.</span>;
  else if (!query.data) body = <span className="dim">Checking…</span>;
  else if (!active.length) {
    const live = connections.filter((c) => c.active).length;
    body = (
      <span>
        <b>All good</b>
        {` - ${live} of ${connections.length} connection${connections.length === 1 ? '' : 's'} active`}
        {now ? `, ${rateText(perSecond(now.calls, now))} calls a second coming in now.` : '.'}
        {failedClause && ' ' + failedClause}
      </span>
    );
    if (failedClause) tone = 'warn';
  } else {
    const first = [...active].sort(
      (a, b) => (SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3),
    )[0]!;
    tone = first.severity === 'critical' ? 'danger' : first.severity === 'warning' ? 'warn' : 'ok';
    const more = active.length - 1;
    body = (
      <span>
        <Link className="banner-title" to={'/alerts/' + alertTab(first.kind)}>
          {first.title}
        </Link>
        {failedClause && ' - ' + failedClause}
        {more > 0 && <span className="dim">{` And ${more === 1 ? '1 more' : `${more} more`}.`}</span>}
      </span>
    );
  }
  const label = tone === 'danger' ? 'Critical' : tone === 'warn' ? 'Warning' : 'OK';
  return (
    <div className={'health-banner ' + tone} id="home-health" role="status">
      <span className={'banner-mark ' + tone} role="img" aria-label={label}>
        {tone === 'ok' ? '✓' : '!'}
      </span>
      <div className="banner-text">{body}</div>
      {query.data && (
        <Link className="health-link" to="/alerts">
          {active.length > 1 ? `All ${active.length} alerts` : urgent ? 'Open alerts' : 'Alerts'}
        </Link>
      )}
    </div>
  );
}

/** The numbers now: calls a second, errors and latency over five minutes, rate limiting, the cache, queries running,
 * and how long the server has been up. */
export function LiveTiles({
  snaps,
  uptime,
  startedAt,
}: {
  snaps: Snapshot[];
  uptime: number | null;
  startedAt: number | null;
}) {
  const last = snaps.at(-1)!;
  const health = useHealth().data;
  const { several } = useServerPulse();
  // when it started, as a server timestamp, so <Time> shows it in the zone and format Settings > Appearance say
  const started =
    startedAt === null || !health
      ? null
      : absolute(startedAt, 'Server', {
          name: health.time_zone ?? null,
          offset: health.utc_offset ?? '+00:00',
        }).text;
  const now = windowOf(snaps, NOW);
  const recent = windowOf(snaps, RECENT);
  const errors = recent ? pct(recent.failed, recent.calls) : 0;
  const cacheable = recent ? recent.cacheHits + recent.cacheMisses : 0;
  const limitedPerMinute = recent ? perSecond(recent.limited, recent) * 60 : 0;
  return (
    <div className="stat-tiles home-tiles">
      <StatTile
        label="Requests"
        value={now ? rateText(perSecond(now.calls, now)) : '…'}
        unit="/s"
        id="home-rate"
        live
        sub={`${last.calls.toLocaleString()} since start`}
        title="Calls to /q/, /execute_sql, /execute_mongo and MCP tools a second, over the last 10 seconds - not the Console's own requests"
      />
      <StatTile
        label="Errors, 5 min"
        value={pctText(errors)}
        unit="%"
        id="home-errors"
        warn={errors >= 5}
        live
        sub={recent ? `${recent.failed} failed · ${recent.refused} refused` : '…'}
        title="Calls that failed on the server's side (5xx), of all calls in the last 5 minutes. Refused: the caller's own mistake (4xx - a bad parameter, no key, a rate limit)."
      />
      <StatTile
        label="Latency p95"
        value={recent?.p95 == null ? '—' : msText(recent.p95).split(' ')[0]!}
        unit={recent?.p95 == null ? undefined : msText(recent.p95).split(' ')[1]}
        id="home-p95"
        live
        sub={`p50 ${msText(recent?.p50 ?? null)}`}
        title="How long API calls took, whole request, over the last 5 minutes: 95 in 100 took at most this"
      />
      <StatTile
        label="Rate limited"
        value={rateText(limitedPerMinute)}
        unit="/min"
        id="home-limited"
        warn={limitedPerMinute > 0}
        live
        sub={`${last.limited.toLocaleString()} since start`}
        title="Calls refused by a rate limit (429), a minute, over the last 5 minutes"
      />
      <StatTile
        label="From cache"
        value={cacheable ? pctText(pct(recent!.cacheHits, cacheable)) : '—'}
        unit={cacheable ? '%' : undefined}
        id="home-cache"
        live
        sub={cacheable ? `${recent!.cacheHits} of ${cacheable} cacheable calls` : 'No cacheable calls lately'}
        title="Calls of a query with a cache_ttl answered from the cache, in the last 5 minutes"
      />
      <StatTile
        label="Active queries"
        value={last.active}
        id="home-active"
        live
        sub={
          <>
            Pool <span id="home-pool-active">{last.poolActive}</span> in use ·{' '}
            <span id="home-pool-idle">{last.poolIdle}</span> idle
          </>
        }
      />
      <StatTile
        label="Uptime"
        value={uptime === null ? '—' : uptimeText(uptime)}
        id="home-uptime"
        sub={
          started ? (
            <>
              {several ? 'This server, since ' : 'Since '}
              <Time value={started} seconds={false} short />
            </>
          ) : (
            'Not reported'
          )
        }
        title={`How long this server process has been running${several ? ' - the instance that answered, of several' : ''}`}
      />
    </div>
  );
}

const WINDOWS = [
  { ms: 60_000, label: '1 min' },
  { ms: 2 * 60_000, label: '2 min' },
  { ms: 5 * 60_000, label: '5 min' },
];

/** Traffic and latency over the last minutes, side by side. */
export function LiveCharts({ snaps }: { snaps: Snapshot[] }) {
  const [windowMs, setWindowMs] = useState(2 * 60_000);
  const points = timeline(snaps, windowMs);
  const now = snaps.at(-1)!.at;
  const at = points.map((p) => p.at);
  const last = points.at(-1);
  return (
    <section className="home-charts" aria-label="Traffic">
      <div className="home-section-head">
        <h2>Traffic</h2>
        <span className="live-label">
          <span className="live-dot" /> Live
        </span>
        <span className="spacer" />
        <div className="seg" role="group" aria-label="Window">
          {WINDOWS.map((w) => (
            <button
              key={w.ms}
              type="button"
              aria-pressed={windowMs === w.ms}
              className={windowMs === w.ms ? 'on' : undefined}
              onClick={() => setWindowMs(w.ms)}
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>
      <div className="home-charts-grid">
        <div>
          <div className="chart-title">
            Throughput <span className="key a" /> calls {last ? rateText(last.calls) : '0'}/s{' '}
            <span className="key bad" /> failed {last ? rateText(last.failed) : '0'}/s
          </div>
          <LiveChart
            label="Calls and failures a second"
            at={at}
            windowMs={windowMs}
            now={now}
            format={(v) => rateText(v) + '/s'}
            series={[
              { name: 'calls', tone: 'a', area: true, values: points.map((p) => p.calls) },
              { name: 'failed', tone: 'bad', values: points.map((p) => p.failed) },
            ]}
          />
        </div>
        <div>
          <div className="chart-title">
            Latency <span className="key a" /> p95 {msText(last?.p95 ?? null)} <span className="key b" /> p50{' '}
            {msText(last?.p50 ?? null)}
          </div>
          <LiveChart
            label="Latency, p95 and p50"
            at={at}
            windowMs={windowMs}
            now={now}
            format={(v) => msText(v)}
            series={[
              { name: 'p95', tone: 'a', values: points.map((p) => p.p95) },
              { name: 'p50', tone: 'b', values: points.map((p) => p.p50) },
            ]}
          />
        </div>
      </div>
    </section>
  );
}

/** How /metrics names a caller, as people read it. */
function callerName(label: string) {
  if (label === '-') return 'No key';
  if (label === 'admin') return 'Administrators';
  if (label === 'jwt') return 'Signed-in users';
  if (label === 'mcp') return 'MCP sign-ins';
  return label;
}

const callerLink = (label: string) =>
  ['-', 'admin', 'jwt', 'mcp'].includes(label) ? undefined : `/api-keys/${encodeURIComponent(label)}`;

/** The boxes a column shows: the busiest first, the rest folded into one. */
const MAX_BOXES = 6;

function busiest(tallies: Record<string, Tally>, max = MAX_BOXES) {
  const sorted = Object.entries(tallies).sort((a, b) => b[1].calls - a[1].calls || a[0].localeCompare(b[0]));
  if (sorted.length <= max) return { shown: sorted, rest: null };
  const rest = sorted.slice(max - 1);
  const sum = rest.reduce(
    (t, [, v]) => ({ ...t, calls: t.calls + v.calls, failed: t.failed + v.failed }),
    NO_CALLS,
  );
  return {
    shown: sorted.slice(0, max - 1),
    rest: { count: rest.length, tally: sum, names: rest.map(([n]) => n) },
  };
}

type FlowBox = { id: string; title: string; sub: string; to?: string; tone?: 'warn' | 'bad' | 'idle' };

/** An empty place in the Cache column, level with an API that isn't cached: no width, at the column's right edge, so
 * the API's line runs straight across its own row and turns towards the database only past the cache boxes. */
function Gap({ id }: { id: string }) {
  return (
    <div className="hf-box hf-gap" data-node={id} aria-hidden="true">
      <b>&nbsp;</b>
      <small>&nbsp;</small>
    </div>
  );
}

function Box({ box }: { box: FlowBox }) {
  const inner = (
    <>
      <b>{box.title}</b>
      <small>{box.sub}</small>
    </>
  );
  const className = 'hf-box' + (box.tone ? ' ' + box.tone : '');
  return box.to ? (
    <Link className={className} data-node={box.id} to={box.to}>
      {inner}
    </Link>
  ) : (
    <div className={className} data-node={box.id}>
      {inner}
    </div>
  );
}

/** Where the traffic goes, live: callers -> the gateway -> the APIs they call -> their response cache, for one that's
 * cached -> the databases they read. A box per caller, API and database busy in the last five minutes, the busiest
 * first; a line's thickness is its share of those calls, and dots run along it while calls travel it now. A cached
 * API's line on to its database carries only what the cache didn't answer. */
export function DataFlow({ snaps, alerts }: { snaps: Snapshot[]; alerts: Alert[] }) {
  const host = useRef<HTMLDivElement>(null);
  const queries = useAllQueries().data ?? [];
  const connections = useConnections().data ?? [];
  const recent = windowOf(snaps, RECENT);
  const now = windowOf(snaps, NOW);
  if (!recent || !now) return <section id="home-flow" className="home-flow" aria-label="Data flow" />;

  const connectionOf = new Map(queries.map((q) => [q.name, q.connection_name]));
  const ttlOf = new Map(queries.map((q) => [q.name, q.cache_ttl]));
  const engineOf = new Map(connections.map((c) => [c.name, c.db]));
  const failingConnections = new Set(
    alerts.filter((a) => a.kind === 'connection_failing').map((a) => a.target?.name ?? ''),
  );
  const limitedKeys = new Set(
    alerts.filter((a) => a.kind === 'key_rate_limited').map((a) => a.target?.name ?? ''),
  );
  const rateNow = (count: number | undefined) => perSecond(count ?? 0, now);
  const quiet = recent.calls === 0;

  // the APIs: those called lately, or - quiet - the ones used last, so the picture still says what's there
  let apiTallies = recent.byQuery;
  if (quiet && !Object.keys(apiTallies).length) {
    apiTallies = Object.fromEntries(
      [...queries]
        .filter((q) => q.published_version !== null)
        .sort((a, b) => (b.last_used_at ?? '').localeCompare(a.last_used_at ?? ''))
        .slice(0, MAX_BOXES - 1)
        .map((q) => [q.name, NO_CALLS]),
    );
  }
  const apis = busiest(apiTallies);
  const callers = busiest(recent.byKey);
  const adhoc = recent.adhoc;
  const adhocNow = now.adhoc;

  const apiBoxes: FlowBox[] = apis.shown.map(([name, t]) => ({
    id: 'api:' + name,
    title: name,
    sub: t.failed
      ? `${rateText(rateNow(now.byQuery[name]?.calls))}/s · ${pctText(pct(t.failed, t.calls))}% failed`
      : `${rateText(rateNow(now.byQuery[name]?.calls))}/s`,
    to: `/queries/${encodeURIComponent(name)}`,
    tone: t.failed ? 'bad' : t.calls ? undefined : 'idle',
  }));
  if (apis.rest)
    apiBoxes.push({
      id: 'api:+',
      title: `${apis.rest.count} more APIs`,
      sub: `${rateText(apis.rest.names.reduce((n, q) => n + rateNow(now.byQuery[q]?.calls), 0))}/s`,
      to: '/queries',
    });
  if (adhoc > 0)
    apiBoxes.push({ id: 'api:adhoc', title: 'Ad-hoc SQL', sub: `${rateText(perSecond(adhocNow, now))}/s` });

  // the response cache, beside each API that has one: how much of what reached it, it answered
  const cached = (name: string) => {
    const t = recent.byQuery[name];
    return Boolean(ttlOf.get(name)) || Boolean(t && t.hits + t.misses > 0);
  };
  const cacheSlots: (FlowBox | null)[] = apiBoxes.map((box) => {
    const name = box.id.slice('api:'.length);
    if (!box.id.startsWith('api:') || box.id === 'api:+' || box.id === 'api:adhoc' || !cached(name))
      return null;
    const share = hitShare(recent.byQuery[name]);
    const ttl = ttlOf.get(name);
    return {
      id: 'cache:' + name,
      title: ttl ? `Cached ${ttl} s` : 'Cached',
      sub:
        share === null
          ? 'no calls lately'
          : `${Math.round(100 * share)}% hits · ${rateText(rateNow(now.byQuery[name]?.hits))}/s`,
      to: '/caching',
      tone: share === null ? 'idle' : undefined,
    };
  });
  const cacheShown = cacheSlots.some(Boolean);

  // the databases the shown APIs read, the busiest first
  const connectionNames = [
    ...new Set(apis.shown.map(([name]) => connectionOf.get(name)).filter((c): c is string => Boolean(c))),
  ].sort((a, b) => (recent.byConnection[b]?.calls ?? 0) - (recent.byConnection[a]?.calls ?? 0));
  const connectionBoxes: FlowBox[] = connectionNames.slice(0, MAX_BOXES).map((name) => {
    const engine = engineOf.get(name);
    const doing = failingConnections.has(name)
      ? 'failing'
      : `${rateText(rateNow(now.byConnection[name]?.calls))} queries/s`;
    return {
      id: 'conn:' + name,
      title: name,
      sub: engine ? `${engine} · ${doing}` : doing,
      to: '/connections',
      tone: failingConnections.has(name) ? 'bad' : recent.byConnection[name]?.calls ? undefined : 'idle',
    };
  });

  const callerBoxes: FlowBox[] = callers.shown.map(([label, t]) => ({
    id: 'caller:' + label,
    title: callerName(label),
    sub:
      t.limited || limitedKeys.has(label)
        ? `${rateText(rateNow(now.byKey[label]?.calls))}/s · throttled`
        : `${rateText(rateNow(now.byKey[label]?.calls))}/s`,
    to: callerLink(label),
    tone: t.limited || limitedKeys.has(label) ? 'warn' : undefined,
  }));
  if (callers.rest)
    callerBoxes.push({
      id: 'caller:+',
      title: `${callers.rest.count} more callers`,
      sub: `${rateText(callers.rest.names.reduce((n, k) => n + rateNow(now.byKey[k]?.calls), 0))}/s`,
      to: '/api-keys',
    });

  // lines: thickness by the five minutes, dots by now
  const top = Math.max(
    1,
    ...Object.values(recent.byKey).map((t) => t.calls),
    ...Object.values(apiTallies).map((t) => t.calls),
    adhoc,
  );
  const edge = (
    id: string,
    from: string,
    to: string,
    calls: number,
    perSec: number,
    tone?: LiveEdge['tone'],
  ): LiveEdge => ({
    id,
    from,
    to,
    weight: Math.sqrt(calls / top),
    dots: dotsFor(perSec),
    tone: tone ?? (calls ? undefined : 'idle'),
  });
  const edges: LiveEdge[] = [];
  for (const [label, t] of callers.shown)
    edges.push(
      edge(
        'c-' + label,
        'caller:' + label,
        'gateway',
        t.calls,
        rateNow(now.byKey[label]?.calls),
        t.limited || limitedKeys.has(label) ? 'warn' : undefined,
      ),
    );
  if (callers.rest)
    edges.push(
      edge(
        'c-+',
        'caller:+',
        'gateway',
        callers.rest.tally.calls,
        callers.rest.names.reduce((n, k) => n + rateNow(now.byKey[k]?.calls), 0),
      ),
    );
  for (const [i, [name, t]] of apis.shown.entries()) {
    const perSec = rateNow(now.byQuery[name]?.calls);
    edges.push(edge('a-' + name, 'gateway', 'api:' + name, t.calls, perSec, t.failed ? 'bad' : undefined));
    const conn = connectionOf.get(name);
    const drawnConn = conn && connectionNames.slice(0, MAX_BOXES).includes(conn) ? 'conn:' + conn : null;
    const tone = (conn && failingConnections.has(conn)) || t.failed ? 'bad' : undefined;
    if (cacheSlots.some((b) => b?.id === 'cache:' + name)) {
      // into its cache, and on to the database with what the cache didn't answer
      edges.push(edge('k-' + name, 'api:' + name, 'cache:' + name, t.calls, perSec));
      if (drawnConn)
        edges.push(
          edge(
            'q-' + name,
            'cache:' + name,
            drawnConn,
            t.calls - t.hits,
            rateNow(now.byQuery[name]?.calls) - rateNow(now.byQuery[name]?.hits),
            t.calls - t.hits > 0 ? tone : undefined,
          ),
        );
    } else if (drawnConn && cacheShown) {
      // across its row's empty place in the Cache column, then on to the database
      edges.push(edge('g-' + name, 'api:' + name, 'gap:' + i, t.calls, perSec, tone));
      edges.push(edge('q-' + name, 'gap:' + i, drawnConn, t.calls, perSec, tone));
    } else if (drawnConn) edges.push(edge('q-' + name, 'api:' + name, drawnConn, t.calls, perSec, tone));
  }
  if (apis.rest)
    edges.push(
      edge(
        'a-+',
        'gateway',
        'api:+',
        apis.rest.tally.calls,
        apis.rest.names.reduce((n, q) => n + rateNow(now.byQuery[q]?.calls), 0),
      ),
    );
  if (adhoc > 0) edges.push(edge('a-adhoc', 'gateway', 'api:adhoc', adhoc, perSecond(adhocNow, now)));

  return (
    <section id="home-flow" className="home-flow" aria-label="Data flow">
      <div className="home-section-head">
        <h2>Data flow</h2>
        <span className="live-label">
          <span className="live-dot" /> Live
        </span>
        <span className="spacer" />
        <span className="hint">
          {quiet
            ? 'Quiet: no API calls in the last 5 minutes.'
            : 'Thicker line = more calls in 5 minutes; dots = calls now'}
        </span>
      </div>
      <div className={'hf-heads' + (cacheShown ? ' with-cache' : '')} aria-hidden="true">
        <span>Callers</span>
        <span>Gateway</span>
        <span>APIs</span>
        {cacheShown ? <span>Cache</span> : null}
        <span>Databases</span>
      </div>
      <div className={'hf-canvas' + (cacheShown ? ' with-cache' : '')} ref={host}>
        <LiveLines host={host} edges={edges} />
        <div className="hf-col" aria-label="Callers">
          {callerBoxes.length ? (
            callerBoxes.map((b) => <Box key={b.id} box={b} />)
          ) : (
            <p className="dim">None lately</p>
          )}
        </div>
        <div className="hf-col gateway" aria-label="Gateway">
          <div className="hf-box hf-gateway" data-node="gateway">
            <b>QueryAPIGate</b>
            <small>{rateText(perSecond(now.calls, now))} calls/s</small>
          </div>
        </div>
        <div className="hf-col" aria-label="APIs">
          {apiBoxes.length ? (
            apiBoxes.map((b) => <Box key={b.id} box={b} />)
          ) : (
            <p className="dim">None published</p>
          )}
        </div>
        {cacheShown ? (
          <div className="hf-col" aria-label="Cache">
            {cacheSlots.map((b, i) =>
              b ? <Box key={b.id} box={b} /> : <Gap key={'gap' + i} id={'gap:' + i} />,
            )}
          </div>
        ) : null}
        <div className="hf-col" aria-label="Databases">
          {connectionBoxes.map((b) => (
            <Box key={b.id} box={b} />
          ))}
        </div>
      </div>
    </section>
  );
}

/** The busiest APIs over the last minute: calls and failures a second, as bars. */
export function BusiestApis({ snaps }: { snaps: Snapshot[] }) {
  const minute = windowOf(snaps, MINUTE);
  const rows = minute
    ? Object.entries(minute.byQuery)
        .sort((a, b) => b[1].calls - a[1].calls)
        .slice(0, 8)
    : [];
  const top = Math.max(1, ...rows.map(([, t]) => t.calls));
  return (
    <section className="home-panel" id="home-busiest" aria-label="Busiest APIs now">
      <div className="home-section-head">
        <h2>Busiest APIs now</h2>
        <span className="spacer" />
        <Link className="health-link" to="/queries">
          All APIs
        </Link>
      </div>
      {rows.length ? (
        <table className="grid busiest">
          <thead>
            <tr>
              <th>API</th>
              <th className="num">Calls/s</th>
              <th aria-label="Calls, as a bar" />
              <th className="num">Failed/s</th>
              <th aria-label="Failures, as a bar" />
            </tr>
          </thead>
          <tbody>
            {rows.map(([name, t]) => (
              <tr key={name}>
                <td>
                  <Link className="run-query" to={`/queries/${encodeURIComponent(name)}`}>
                    {name}
                  </Link>
                </td>
                <td className="num">{rateText(perSecond(t.calls, minute!))}</td>
                <td className="bar-cell">
                  <span className="bar a" style={{ width: `${(100 * t.calls) / top}%` }} />
                </td>
                <td className={'num' + (t.failed ? ' bad-text' : '')}>
                  {rateText(perSecond(t.failed, minute!))}
                </td>
                <td className="bar-cell">
                  {t.failed > 0 && <span className="bar b" style={{ width: `${(100 * t.failed) / top}%` }} />}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="home-panel-empty">No saved-query calls in the last minute.</p>
      )}
    </section>
  );
}

type Ready = { status: string; checks: Record<string, string> };

function HealthRow({ ok, label, value }: { ok: boolean | null; label: string; value: ReactNode }) {
  return (
    <li>
      <span
        className={'check ' + (ok === null ? 'neutral' : ok ? 'ok' : 'bad')}
        role="img"
        aria-label={ok === null ? 'Not used' : ok ? 'OK' : 'Needs a look'}
      >
        {ok === null ? '·' : ok ? '✓' : '!'}
      </span>
      <span className="what">{label}</span>
      <span className="value">{value}</span>
    </li>
  );
}

/** The server's own health: what it depends on answering, its history keeping up, the cache and data plane earning
 * their keep, how long it has run and what version. */
export function ServerHealth({ snaps }: { snaps: Snapshot[] }) {
  const ready = useQuery({
    queryKey: ['home', 'ready'],
    queryFn: async (): Promise<Ready> => (await apiFetch('/ready')).json() as Promise<Ready>,
    refetchInterval: 30_000,
    retry: false,
  });
  const version = useHealth().data?.version;
  const { several } = useServerPulse();
  const last = snaps.at(-1)!;
  const recent = windowOf(snaps, RECENT);
  const checks = ready.data?.checks ?? {};
  const cacheable = recent ? recent.cacheHits + recent.cacheMisses : 0;
  return (
    <section className="home-panel" id="home-server" aria-label="Server health">
      <div className="home-section-head">
        <h2>Server health</h2>
        {several && <span className="hint">this server, of several</span>}
      </div>
      <ul className="health-list">
        <HealthRow
          ok={checks.metadata_store === undefined ? null : checks.metadata_store === 'ok'}
          label="Metadata store"
          value={
            checks.metadata_store === undefined
              ? '…'
              : checks.metadata_store === 'ok'
                ? 'Answering'
                : 'Not answering'
          }
        />
        <HealthRow
          ok={checks.redis === undefined ? null : checks.redis === 'ok'}
          label="Redis"
          value={
            checks.redis === undefined
              ? 'Not set: limits and cache are this server’s own'
              : checks.redis === 'ok'
                ? 'Answering'
                : 'Not answering'
          }
        />
        {last.dataplaneServed > 0 && (
          <HealthRow
            ok
            label="Data plane"
            value={recent ? `${rateText(perSecond(recent.served, recent))} calls/s served` : '…'}
          />
        )}
        <HealthRow
          ok={recent ? recent.dropped === 0 : null}
          label="Run history"
          value={
            recent && recent.dropped > 0
              ? `${recent.dropped} runs dropped in 5 min`
              : `Keeping up${last.historyPending ? ` · ${last.historyPending} waiting` : ''}`
          }
        />
        <HealthRow
          ok={cacheable ? true : null}
          label="Response cache"
          value={
            cacheable
              ? `${pctText(pct(recent!.cacheHits, cacheable))}% answered from it`
              : 'No cacheable calls lately'
          }
        />
        <HealthRow ok={null} label="Version" value={version ? 'v' + version : '…'} />
      </ul>
    </section>
  );
}

/** Who runs close to a rate limit: each key with one, at the pace of the last five minutes - throttled when it was
 * refused, near its limit past 80% of it, keeping up below. */
export function NearLimits({ snaps, alerts }: { snaps: Snapshot[]; alerts: Alert[] }) {
  const keys = useApiKeys().data ?? {};
  const recent = windowOf(snaps, RECENT);
  const throttledByAlert = new Set(
    alerts.filter((a) => a.kind === 'key_rate_limited').map((a) => a.target?.name),
  );
  const rows = Object.entries(keys)
    .map(([name, key]) => ({ name, limit: parseLimit(key.rate_limit), text: key.rate_limit }))
    .filter(
      (r): r is { name: string; limit: { count: number; seconds: number }; text: string } => r.limit !== null,
    )
    .map((r) => {
      const t: Tally | undefined = recent?.byKey[r.name];
      const pace = recent ? perSecond(t?.calls ?? 0, recent) * r.limit.seconds : 0;
      const use = pace / r.limit.count;
      const state: 'throttled' | 'near' | 'ok' =
        (t?.limited ?? 0) > 0 || throttledByAlert.has(r.name) ? 'throttled' : use >= 0.8 ? 'near' : 'ok';
      return { ...r, use, state };
    })
    .sort((a, b) => (a.state === 'throttled' ? 0 : 1) - (b.state === 'throttled' ? 0 : 1) || b.use - a.use)
    .slice(0, 6);
  const words = { throttled: 'Throttled', near: 'Near its limit', ok: 'Keeping up' };
  return (
    <section className="home-panel" id="home-limits" aria-label="Near their limits">
      <div className="home-section-head">
        <h2>Near their limits</h2>
        <span className="spacer" />
        <Link className="health-link" to="/api-keys">
          API keys
        </Link>
      </div>
      {rows.length ? (
        <ul className="limit-list">
          {rows.map((r) => (
            <li key={r.name}>
              <div className="limit-head">
                <Link className="run-query" to={`/api-keys/${encodeURIComponent(r.name)}`}>
                  {r.name}
                </Link>
                <span className="dim">{`${pctText(100 * r.use)}% of ${r.text} at this pace`}</span>
              </div>
              <span className="limit-bar">
                <span className={'fill ' + r.state} style={{ width: `${Math.min(100, 100 * r.use)}%` }} />
              </span>
              <span className={'limit-state ' + r.state}>{words[r.state]}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="home-panel-empty">
          No API key has a rate limit. Give one a limit to see how close it runs.
        </p>
      )}
    </section>
  );
}
