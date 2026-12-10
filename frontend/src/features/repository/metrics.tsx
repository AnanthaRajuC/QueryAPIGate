import { useCallback, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';

import { useLive } from '@/app/live';
import { Empty, Loading } from '@/app/feedback';
import { Time } from '@/components/Time';

import {
  useQueryMetrics,
  type MetricsWindow,
  type Query,
  type QueryMetrics,
  type QueryMetricsPoint,
  type QueryVersion,
} from './api';

// A query's Metrics tab: a vertical list of tabs on the left - Performance, Availability, Activity, Callers, Served
// by - each showing its section alone, over a window of 24 hours, 7, 30 or 90 days, for this version or every version. All of
// it from the server's counts of every run by the hour (runcounts.metrics()), not from history, which keeps only each
// version's newest runs or a sample of them. Times are the server's: a point is an hour or a day on its clock. No
// tiles: the stat strip above the tabs has the query's totals.

const WINDOWS: { id: MetricsWindow; label: string; long: string }[] = [
  { id: '24h', label: '24h', long: 'the last 24 hours' },
  { id: '7d', label: '7d', long: 'the last 7 days' },
  { id: '30d', label: '30d', long: 'the last 30 days' },
  { id: '90d', label: '90d', long: 'the last 90 days' },
];

const PERCENTILES = ['p50', 'p75', 'p90', 'p95', 'p99'] as const;
type Percentile = (typeof PERCENTILES)[number];

const SECTIONS = [
  { id: 'performance', label: 'Performance' },
  { id: 'availability', label: 'Availability' },
  { id: 'activity', label: 'Activity' },
  { id: 'callers', label: 'Callers' },
  { id: 'served', label: 'Served by' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];

const DOORS: Record<string, string> = {
  rest: 'REST (/q/)',
  mcp: 'MCP',
  export: 'Export',
  dataplane: 'Data plane',
};

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A point's start, `YYYY-MM-DD HH:MM:SS` on the server's clock, as a Date whose UTC fields are those - for names. */
const clock = (at: string) => new Date(at.slice(0, 10) + 'T' + at.slice(11, 19) + 'Z');
const dayName = (at: string) => DAYS[clock(at).getUTCDay()]!;
const dateName = (at: string) => `${MONTHS[clock(at).getUTCMonth()]} ${clock(at).getUTCDate()}`;
const hourName = (at: string) => at.slice(11, 16);
const pointName = (at: string, step: QueryMetrics['step']) =>
  step === 'hour' ? `${dayName(at)} ${dateName(at)}, ${hourName(at)}` : `${dayName(at)} ${dateName(at)}`;

function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)} s`;
  if (ms >= 10) return `${Math.round(ms)} ms`;
  if (ms >= 1) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(2)} ms`;
}

function formatPercent(p: number | null | undefined): string {
  if (p === null || p === undefined) return '—';
  if (p === 100) return '100%';
  return `${p >= 99.9 ? p.toFixed(2) : p.toFixed(1)}%`;
}

/** How a point's availability reads: no runs, all good, some failed, many failed. */
function availabilityTone(point: Pick<QueryMetricsPoint, 'runs' | 'availability'>) {
  if (!point.runs || point.availability === null) return 'none';
  if (point.availability >= 99.5) return 'ok';
  if (point.availability >= 95) return 'warn';
  return 'bad';
}

const runsText = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'run' : 'runs'}`;

export function QueryMetricsTab({ query, v }: { query: Query; v: QueryVersion }) {
  const [window, setWindow] = useState<MetricsWindow>('24h');
  const [every, setEvery] = useState(false);
  const metrics = useQueryMetrics(query.name, every ? undefined : v.version, window);
  const [active, setActive] = useState<SectionId>('performance');
  const data = metrics.data;
  const tabs = useRef<HTMLDivElement>(null);

  // up and down (and Home, End) move between the tabs, as a vertical tablist does
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = SECTIONS.findIndex((x) => x.id === active);
    const to =
      e.key === 'ArrowDown'
        ? (at + 1) % SECTIONS.length
        : e.key === 'ArrowUp'
          ? (at + SECTIONS.length - 1) % SECTIONS.length
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? SECTIONS.length - 1
              : null;
    if (to === null) return;
    e.preventDefault();
    setActive(SECTIONS[to]!.id);
    tabs.current?.querySelector<HTMLButtonElement>(`#qm-tab-${SECTIONS[to]!.id}`)?.focus();
  };
  const long = WINDOWS.find((w) => w.id === window)!.long;

  return (
    <div className="qm">
      <div
        className="qm-nav"
        role="tablist"
        aria-label="Metrics sections"
        aria-orientation="vertical"
        ref={tabs}
        onKeyDown={onKey}
      >
        {SECTIONS.map((x) => (
          <button
            key={x.id}
            type="button"
            role="tab"
            id={`qm-tab-${x.id}`}
            aria-selected={active === x.id}
            aria-controls={`qm-${x.id}`}
            tabIndex={active === x.id ? 0 : -1}
            className={active === x.id ? 'on' : undefined}
            onClick={() => setActive(x.id)}
          >
            <SectionIcon id={x.id} />
            {x.label}
          </button>
        ))}
      </div>
      <div className="qm-body">
        <div className="qm-toolbar">
          <div className="seg" role="group" aria-label="Window">
            {WINDOWS.map((w) => (
              <button
                key={w.id}
                type="button"
                className={window === w.id ? 'on' : undefined}
                aria-pressed={window === w.id}
                onClick={() => setWindow(w.id)}
              >
                {w.label}
              </button>
            ))}
          </div>
          <div className="seg" role="group" aria-label="Versions">
            <button
              type="button"
              className={every ? undefined : 'on'}
              aria-pressed={!every}
              onClick={() => setEvery(false)}
            >
              v{v.version}
            </button>
            <button
              type="button"
              className={every ? 'on' : undefined}
              aria-pressed={every}
              onClick={() => setEvery(true)}
            >
              All versions
            </button>
          </div>
          <span className="spacer" />
          {data ? (
            <span className="hint" title="Times are the server's">
              {dateName(data.from)} {data.step === 'hour' ? hourName(data.from) : ''} – now
            </span>
          ) : null}
        </div>
        {metrics.isError ? (
          <Empty title="Metrics could not be read">{String(metrics.error)}</Empty>
        ) : !data ? (
          <Loading />
        ) : (
          <Sections data={data} query={query} long={long} every={every} shown={active} />
        )}
      </div>
    </div>
  );
}

function Sections({
  data,
  query,
  long,
  every,
  shown,
}: {
  data: QueryMetrics;
  query: Query;
  long: string;
  every: boolean;
  /** The section whose tab is selected: the only one shown. */
  shown: SectionId;
}) {
  const [pick, setPick] = useState<Percentile>('p75');
  const s = data.summary;
  const partial =
    data.detail_since && data.detail_since > data.from ? (
      <p className="hint qm-note">
        Latency and callers are counted since {dateName(data.detail_since)} {hourName(data.detail_since)} -
        the upgrade that added them. Runs and errors go back further.
      </p>
    ) : null;
  return (
    <>
      <p className="qm-lead" id="qm-lead">
        <strong>{runsText(s.runs)}</strong> of {every ? 'every version' : `v${data.version}`} over {long} -
        every run, whether history kept it or not.
      </p>
      {!s.runs ? (
        <Empty title="No runs in this window">
          Runs through /q/, MCP, an export or the data plane appear here.
        </Empty>
      ) : null}

      {shown === 'performance' && (
        <section id="qm-performance" role="tabpanel" aria-labelledby="qm-tab-performance">
          <SectionHead id="performance" title="Performance">
            How long runs took in the database, by percentile: p{pick.slice(1)} is the time {pick.slice(1)}%
            of runs finished within. Read from latency buckets - within a quarter of the true value.
          </SectionHead>
          {partial}
          <div className="qm-card">
            <div className="qm-percentiles">
              {PERCENTILES.map((p) => (
                <button
                  key={p}
                  type="button"
                  className={'qm-figure qm-pick' + (pick === p ? ' on' : '')}
                  aria-pressed={pick === p}
                  onClick={() => setPick(p)}
                >
                  <span className="qm-figure-label">{p}</span>
                  <span className="qm-figure-value">{formatMs(s[p])}</span>
                </button>
              ))}
              <div className="qm-figure">
                <span className="qm-figure-label">Average</span>
                <span className="qm-figure-value">{formatMs(s.avg_ms)}</span>
              </div>
            </div>
            <div className="qm-sub">
              <div className="qm-sub-head">
                <h4>
                  Latency by {data.step}, {pick} and average
                </h4>
              </div>
              <LineChart
                data={data}
                series={[
                  { key: pick, name: pick, className: 'qm-line-accent', value: s[pick] },
                  { key: 'avg_ms', name: 'Average', className: 'qm-line-quiet', value: s.avg_ms },
                ]}
                format={formatMs}
                floor={() => 0}
                ceiling={(highest) => highest * 1.1}
                label="Latency"
                empty="No timed runs in this window - a run that fails has no timing."
              />
            </div>
          </div>
        </section>
      )}

      {shown === 'availability' && (
        <section id="qm-availability" role="tabpanel" aria-labelledby="qm-tab-availability">
          <SectionHead id="availability" title="Availability">
            The share of runs that succeeded. A run fails when the database or QueryAPIGate errs - not when a
            call is refused before it runs (bad parameters, a rate limit, no access).
          </SectionHead>
          <div className="qm-card">
            <div className="qm-pair">
              <div className="qm-figure">
                <span className="qm-figure-label">Availability ({data.window})</span>
                <span className={'qm-figure-value tone-' + availabilityTone(s)}>
                  {formatPercent(s.availability)}
                </span>
              </div>
              <div className="qm-figure">
                <span className="qm-figure-label">Failed runs ({data.window})</span>
                <span className="qm-figure-value">{s.errors.toLocaleString()}</span>
              </div>
            </div>
            <div className="qm-sub">
              <div className="qm-sub-head">
                <h4>Availability over {long}</h4>
                <span className={'qm-figure-inline tone-' + availabilityTone(s)}>
                  Availability {formatPercent(s.availability)}
                </span>
              </div>
              <AvailabilityStrip data={data} />
            </div>
            <div className="qm-sub">
              <div className="qm-sub-head">
                <h4>Availability by {data.step}</h4>
              </div>
              <LineChart
                data={data}
                series={[
                  {
                    key: 'availability',
                    name: 'Availability',
                    className: 'qm-line-ok',
                    value: s.availability,
                  },
                ]}
                format={formatPercent}
                floor={(lowest) => Math.max(0, Math.min(95, Math.floor(lowest - 1)))}
                ceiling={() => 100}
                label="Availability"
              />
            </div>
          </div>
        </section>
      )}

      {shown === 'activity' && (
        <section id="qm-activity" role="tabpanel" aria-labelledby="qm-tab-activity">
          <SectionHead id="activity" title="Activity">
            Runs by {data.step}, those that failed on top, and the rows a run returned.
          </SectionHead>
          <div className="qm-card">
            <div className="qm-sub">
              <div className="qm-sub-head">
                <h4>Runs by {data.step}</h4>
                <span className="qm-legend">
                  <i className="qm-key ok" /> Succeeded <i className="qm-key bad" /> Failed
                </span>
              </div>
              <RunBars data={data} />
            </div>
            {every && data.versions.length > 1 ? (
              <div className="qm-sub">
                <div className="qm-sub-head">
                  <h4>Runs by version</h4>
                </div>
                <ShareBars
                  rows={data.versions.map((x) => ({
                    label: `v${x.version}`,
                    value: x.runs.reduce((a, b) => a + b, 0),
                  }))}
                />
              </div>
            ) : null}
            <div className="qm-sub">
              <div className="qm-sub-head">
                <h4>Rows a run returned, by {data.step}</h4>
              </div>
              <LineChart
                data={data}
                series={[
                  { key: 'avg_rows', name: 'Rows a run', className: 'qm-line-accent', value: s.avg_rows },
                ]}
                format={(n) => (n === null || n === undefined ? '—' : n.toLocaleString())}
                floor={() => 0}
                ceiling={(highest) => highest * 1.1 || 1}
                label="Rows a run"
                empty="No successful runs in this window."
              />
            </div>
          </div>
        </section>
      )}

      {shown === 'callers' && (
        <section id="qm-callers" role="tabpanel" aria-labelledby="qm-tab-callers">
          <SectionHead id="callers" title="Callers">
            Who ran it: an API key by name, or a signed-in person as jwt:&lt;subject&gt;. Forgetting a caller
            (Settings → Data protection) erases theirs.
          </SectionHead>
          {partial}
          <Callers data={data} />
        </section>
      )}

      {shown === 'served' && (
        <section id="qm-served" role="tabpanel" aria-labelledby="qm-tab-served">
          <SectionHead id="served" title="Served by">
            The door each run came through: REST (/q/), MCP, an export, or the data plane.
          </SectionHead>
          <ServedBy data={data} query={query} />
        </section>
      )}
    </>
  );
}

function SectionHead({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <div className="qm-head">
      <h3 id={`qm-${id}-h`}>
        <SectionIcon id={id} />
        {title}
      </h3>
      <p>{children}</p>
    </div>
  );
}

function SectionIcon({ id }: { id: string }) {
  const paths: Record<string, string> = {
    availability: 'M3 12h4l3 -8 4 16 3 -8h4',
    performance: 'M13 2 4 14h7l-1 8 9 -12h-7z',
    activity: 'M3 17l6 -6 4 4 8 -8M15 7h6v6',
    callers:
      'M16 21v-2a4 4 0 0 0 -4 -4H6a4 4 0 0 0 -4 4v2M9 11a4 4 0 1 0 0 -8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0 -3 -3.9M16 3.1a4 4 0 0 1 0 7.8',
    served: 'M3 5h18v6H3zM3 13h18v6H3zM7 8h.01M7 16h.01',
  };
  return (
    <svg className="qm-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={paths[id]} />
    </svg>
  );
}

/** Where a window's axis is labelled: a point index and its text, `Now` last. */
function ticks(data: QueryMetrics): { at: number; text: string }[] {
  const n = data.series.length;
  const out: { at: number; text: string }[] = [];
  data.series.forEach((p, i) => {
    if (i === n - 1) return;
    if (data.window === '24h' && i % 6 === 0) out.push({ at: i, text: hourName(p.at) });
    else if (data.window === '7d' && p.at.slice(11, 13) === '00') out.push({ at: i, text: dayName(p.at) });
    else if (data.window === '30d' && i % 7 === 0) out.push({ at: i, text: dateName(p.at) });
    else if (data.window === '90d' && i % 15 === 0) out.push({ at: i, text: dateName(p.at) });
  });
  return [...out.filter((t) => n - 1 - t.at >= n / 10), { at: n - 1, text: 'Now' }];
}

function Axis({ data }: { data: QueryMetrics }) {
  const n = data.series.length;
  return (
    <div className="qm-axis" aria-hidden="true">
      {ticks(data).map((t) => (
        <span
          key={t.at}
          style={
            t.text === 'Now'
              ? { right: 0 }
              : { left: `${((t.at + 0.5) / n) * 100}%`, transform: 'translateX(-50%)' }
          }
        >
          {t.text}
        </span>
      ))}
    </div>
  );
}

/** A bar a point, coloured by how its runs went - gray with none - as the reference's uptime strip. */
function AvailabilityStrip({ data }: { data: QueryMetrics }) {
  return (
    <div className="qm-strip-wrap">
      <div
        className={'qm-strip' + (data.series.length > 100 ? ' dense' : '')}
        role="img"
        aria-label={`Availability by ${data.step}: ${data.series.filter((p) => availabilityTone(p) !== 'none' && availabilityTone(p) !== 'ok').length} with failures, ${data.series.filter((p) => !p.runs).length} without runs`}
      >
        {data.series.map((p) => (
          <span
            key={p.at}
            className={'qm-cell tone-' + availabilityTone(p)}
            title={`${pointName(p.at, data.step)} — ${p.runs ? `${runsText(p.runs)}, ${p.errors.toLocaleString()} failed, ${formatPercent(p.availability)}` : 'no runs'}`}
          />
        ))}
      </div>
      <Axis data={data} />
    </div>
  );
}

/** How wide a chart is drawn until it's measured - jsdom never measures. */
const DEFAULT_WIDTH = 800;
const VH = 190;

/** The width of the element `ref` is put on, in CSS pixels, kept as it resizes: a chart is drawn at its own size,
 * so its labels stay the size of the page's text rather than scaling with the SVG. */
function useWidth() {
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    observer.current = new ResizeObserver(([entry]) => {
      const next = Math.round(entry?.contentRect.width ?? 0);
      if (next > 0) setWidth(next);
    });
    observer.current.observe(el);
  }, []);
  return [width, ref] as const;
}
const PAD = { top: 10, right: 8, bottom: 6, left: 56 };

type Series = {
  key: keyof QueryMetricsPoint;
  name: string;
  className: string;
  /** The window's figure, beside its name in the legend. */
  value: number | null;
};

/** One measure over the window, a line a series - broken where a point has no value - on one axis, with a crosshair
 * and the point's figures on hover. */
function LineChart({
  data,
  series,
  format,
  floor,
  ceiling,
  label,
  empty = 'No runs to chart in this window.',
}: {
  data: QueryMetrics;
  series: Series[];
  /** What it says with nothing to draw. */
  empty?: string;
  format: (n: number | null | undefined) => string;
  floor: (lowest: number) => number;
  ceiling: (highest: number) => number;
  label: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [VW, measured] = useWidth();
  const n = data.series.length;
  const values = series.map((s) => data.series.map((p) => p[s.key] as number | null));
  const all = values.flat().filter((x): x is number => x !== null);
  if (!all.length) return <p className="hint qm-empty">{empty}</p>;
  const lo = floor(Math.min(...all));
  const hi = Math.max(ceiling(Math.max(...all)), lo + 1e-9);
  const w = VW - PAD.left - PAD.right;
  const h = VH - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (n === 1 ? w / 2 : (i / (n - 1)) * w);
  const y = (v: number) => PAD.top + h - ((v - lo) / (hi - lo)) * h;
  const path = (line: (number | null)[]) => {
    let d = '';
    let open = false;
    line.forEach((v, i) => {
      if (v === null) {
        open = false;
        return;
      }
      d += `${open ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      open = true;
    });
    return d;
  };
  // a lone point between gaps draws no line: a dot shows it
  const lone = (line: (number | null)[]) =>
    line.flatMap((v, i) => (v !== null && line[i - 1] == null && line[i + 1] == null ? [i] : []));
  const grid = [0, 0.5, 1].map((f) => lo + (hi - lo) * f);
  const move = (e: MouseEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const at = ((e.clientX - box.left) / box.width) * VW;
    const i = n === 1 ? 0 : Math.round(((at - PAD.left) / w) * (n - 1));
    setHover(Math.max(0, Math.min(n - 1, i)));
  };
  const point = hover === null ? null : data.series[hover]!;
  return (
    <div className="qm-chart">
      <div className="qm-plot" ref={measured}>
        <svg
          viewBox={`0 0 ${VW} ${VH}`}
          role="img"
          aria-label={`${label} by ${data.step}`}
          onMouseMove={move}
          onMouseLeave={() => setHover(null)}
        >
          {grid.map((g) => (
            <g key={g}>
              <line x1={PAD.left} x2={VW - PAD.right} y1={y(g)} y2={y(g)} className="qm-grid" />
              <text x={PAD.left - 8} y={y(g) + 4} className="qm-tick" textAnchor="end">
                {format(g)}
              </text>
            </g>
          ))}
          {series.map((s, k) => (
            <g key={s.name} className={s.className}>
              <path d={path(values[k]!)} className="qm-line" />
              {lone(values[k]!).map((i) => (
                <circle key={i} cx={x(i)} cy={y(values[k]![i]!)} r={3} className="qm-dot" />
              ))}
            </g>
          ))}
          {hover !== null ? (
            <g>
              <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={VH - PAD.bottom} className="qm-cross" />
              {series.map((s, k) =>
                values[k]![hover] === null ? null : (
                  <circle
                    key={s.name}
                    cx={x(hover)}
                    cy={y(values[k]![hover]!)}
                    r={4}
                    className={'qm-hover-dot ' + s.className}
                  />
                ),
              )}
            </g>
          ) : null}
        </svg>
        {point ? (
          <div
            className="qm-tip"
            style={
              hover! / n > 0.6
                ? { right: `${100 - (x(hover!) / VW) * 100 + 1}%` }
                : { left: `${(x(hover!) / VW) * 100 + 1}%` }
            }
          >
            <strong>{pointName(point.at, data.step)}</strong>
            {series.map((s, k) => (
              <span key={s.name}>
                <i className={'qm-key ' + s.className} /> {s.name} {format(values[k]![hover!])}
              </span>
            ))}
            <span className="hint">{point.runs ? runsText(point.runs) : 'No runs'}</span>
          </div>
        ) : null}
      </div>
      <div className="qm-chart-axis" style={{ marginLeft: `${(PAD.left / VW) * 100}%` }}>
        <Axis data={data} />
      </div>
      <ul className="qm-legend-list">
        {series.map((s) => (
          <li key={s.name}>
            <i className={'qm-key ' + s.className} />
            <span>{s.name}</span>
            <span className="qm-legend-value">
              {format(s.value)} <span className="hint">over the window</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Runs a point, those that failed stacked on top. */
function RunBars({ data }: { data: QueryMetrics }) {
  const max = Math.max(1, ...data.series.map((p) => p.runs));
  return (
    <div className="qm-strip-wrap">
      <div
        className={'qm-bars' + (data.series.length > 100 ? ' dense' : '')}
        role="img"
        aria-label="Runs by point"
      >
        {data.series.map((p) => (
          <div
            key={p.at}
            className="qm-bar-col"
            title={`${pointName(p.at, data.step)} — ${runsText(p.runs)}${p.errors ? `, ${p.errors.toLocaleString()} failed` : ''}`}
          >
            {p.errors ? (
              <div className="qm-bar bad" style={{ height: `${(100 * p.errors) / max}%` }} />
            ) : null}
            {p.runs - p.errors ? (
              <div className="qm-bar ok" style={{ height: `${(100 * (p.runs - p.errors)) / max}%` }} />
            ) : null}
          </div>
        ))}
      </div>
      <Axis data={data} />
      <span className="hint qm-max">
        Busiest {data.step}: {runsText(max === 1 && !data.summary.runs ? 0 : max)}
      </span>
    </div>
  );
}

function ShareBars({ rows }: { rows: { label: string; value: number }[] }) {
  const total = rows.reduce((a, r) => a + r.value, 0) || 1;
  return (
    <div className="qm-shares">
      {rows.map((r) => (
        <div className="bar-row" key={r.label}>
          <span className="bl" title={r.label}>
            {r.label}
          </span>
          <div className="bar-track">
            <div className="bar-fill" style={{ width: `${Math.max(1, (100 * r.value) / total)}%` }} />
          </div>
          <span className="bv">{Math.round((100 * r.value) / total)}%</span>
        </div>
      ))}
    </div>
  );
}

function Callers({ data }: { data: QueryMetrics }) {
  if (!data.callers.length) return <p className="hint qm-empty">No runs by a caller in this window.</p>;
  const total = data.callers.reduce((a, c) => a + c.runs, 0) + data.other_callers.runs;
  return (
    <div className="qm-card qm-table-card">
      <table className="qm-table">
        <thead>
          <tr>
            <th scope="col">Caller</th>
            <th scope="col">Share</th>
            <th scope="col" className="num">
              Runs
            </th>
            <th scope="col" className="num">
              Failed
            </th>
            <th scope="col" className="num">
              Avg time
            </th>
            <th scope="col" className="num">
              Avg rows
            </th>
            <th scope="col">Last run</th>
          </tr>
        </thead>
        <tbody>
          {data.callers.map((c) => (
            <tr key={c.caller ?? ''}>
              <td className="mono" title={c.caller ?? undefined}>
                {c.caller ?? <span className="hint">no caller (open access)</span>}
              </td>
              <td className="qm-share">
                <div className="bar-track">
                  <div className="bar-fill" style={{ width: `${Math.max(1, (100 * c.runs) / total)}%` }} />
                </div>
                <span>{Math.round((100 * c.runs) / total)}%</span>
              </td>
              <td className="num">{c.runs.toLocaleString()}</td>
              <td className={'num' + (c.errors ? ' tone-bad' : '')}>{c.errors.toLocaleString()}</td>
              <td className="num">{formatMs(c.avg_ms)}</td>
              <td className="num">{c.avg_rows === null ? '—' : c.avg_rows.toLocaleString()}</td>
              <td>
                <Time value={c.last_run_at} seconds={false} />
              </td>
            </tr>
          ))}
          {data.other_callers.callers ? (
            <tr>
              <td className="hint">
                {data.other_callers.callers.toLocaleString()} more{' '}
                {data.other_callers.callers === 1 ? 'caller' : 'callers'}
              </td>
              <td className="qm-share">
                <span>{Math.round((100 * data.other_callers.runs) / total)}%</span>
              </td>
              <td className="num">{data.other_callers.runs.toLocaleString()}</td>
              <td colSpan={4} />
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}

function ServedBy({ data, query }: { data: QueryMetrics; query: Query }) {
  const live = useLive(5000);
  const snaps = live.data?.snaps;
  const tally = snaps?.length ? snaps[snaps.length - 1]!.byQuery[query.name] : undefined;
  const total = data.sources.reduce((a, x) => a + x.runs, 0) || 1;
  const cached = Boolean(query.versions.some((x) => x.cache_ttl));
  return (
    <div className="qm-card">
      {data.sources.length ? (
        <table className="qm-table">
          <thead>
            <tr>
              <th scope="col">Door</th>
              <th scope="col">Share</th>
              <th scope="col" className="num">
                Runs
              </th>
              <th scope="col" className="num">
                Failed
              </th>
              <th scope="col" className="num">
                Avg time
              </th>
            </tr>
          </thead>
          <tbody>
            {data.sources.map((x) => (
              <tr key={x.source}>
                <td>{DOORS[x.source] ?? x.source}</td>
                <td className="qm-share">
                  <div className="bar-track">
                    <div className="bar-fill" style={{ width: `${Math.max(1, (100 * x.runs) / total)}%` }} />
                  </div>
                  <span>{Math.round((100 * x.runs) / total)}%</span>
                </td>
                <td className="num">{x.runs.toLocaleString()}</td>
                <td className={'num' + (x.errors ? ' tone-bad' : '')}>{x.errors.toLocaleString()}</td>
                <td className="num">{formatMs(x.avg_ms)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="hint qm-empty">No runs in this window.</p>
      )}
      {cached ? (
        <div className="qm-sub" id="qm-cache">
          <div className="qm-sub-head">
            <h4>Response cache</h4>
            <span className="hint">since the server started - a call the cache answers isn&apos;t a run</span>
          </div>
          {tally && tally.hits + tally.misses > 0 ? (
            <ShareBars
              rows={[
                { label: 'From cache', value: tally.hits },
                { label: 'Database', value: tally.misses },
              ]}
            />
          ) : (
            <p className="hint">
              {live.data === undefined || live.data === null
                ? 'Live counts need a server-wide role that may observe.'
                : 'No cacheable calls since the server started.'}
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}
