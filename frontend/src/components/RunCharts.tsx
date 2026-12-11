import { useCallback, useContext, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';

import { Time } from '@/components/Time';
import {
  availabilityTone,
  dateName,
  dayName,
  DOORS,
  formatMs,
  formatPercent,
  hourName,
  PERCENTILES,
  pointName,
  runsText,
  stampName,
  windowShort,
  WINDOWS,
  type MetricsData,
  type MetricsPoint,
  type MetricsRange,
  type Percentile,
  ZoomContext,
  zoomRange,
} from '@/lib/runMetrics';

// The charts and tables of figures from every run counted by the hour (runcounts.py): a query's Metrics tab
// (features/repository/metrics.tsx) and Observability's Metrics (every query together) draw the same ones. Each section
// is a card under a SectionHead; the helpers they share are lib/runMetrics.ts. Styled by classic.css (.qm-*).

/** The window picker - 24h, 7d, 30d, 90d - and Custom, which opens a from and to of its own, in whole hours on the
 * server's clock. `data` is what is shown: the range Custom starts from. */
export function RangePicker({
  value,
  onChange,
  data,
}: {
  value: MetricsRange;
  onChange: (range: MetricsRange) => void;
  data?: MetricsData;
}) {
  const [editing, setEditing] = useState(false);
  const custom = 'from' in value;
  return (
    <>
      <div className="seg" role="group" aria-label="Window">
        {WINDOWS.map((w) => {
          const on = !custom && value.window === w.id;
          return (
            <button
              key={w.id}
              type="button"
              className={on ? 'on' : undefined}
              aria-pressed={on}
              onClick={() => {
                setEditing(false);
                onChange({ window: w.id });
              }}
            >
              {w.label}
            </button>
          );
        })}
        <button
          type="button"
          className={custom || editing ? 'on' : undefined}
          aria-pressed={custom}
          aria-expanded={editing}
          aria-controls="qm-range"
          onClick={() => setEditing((e) => !e)}
        >
          Custom
        </button>
      </div>
      {editing && (
        <CustomRange
          start={custom ? value.from : data ? inputValue(data.from) : ''}
          end={custom ? value.to : data ? inputValue(data.to, true) : ''}
          onApply={(range) => {
            setEditing(false);
            onChange(range);
          }}
          onCancel={() => setEditing(false)}
        />
      )}
    </>
  );
}

/** `YYYY-MM-DD HH:MM:SS` as a datetime-local input takes it, to the hour - or, `up`, to the next whole hour (a window's
 * now: To isn't included, so its own hour would leave the latest runs out). */
function inputValue(at: string, up = false) {
  const hour = new Date(`${at.slice(0, 13)}:00:00Z`);
  if (up && at.slice(14, 19) !== '00:00') hour.setUTCHours(hour.getUTCHours() + 1);
  return hour.toISOString().slice(0, 14) + '00';
}

function CustomRange({
  start,
  end,
  onApply,
  onCancel,
}: {
  start: string;
  end: string;
  onApply: (range: { from: string; to: string }) => void;
  onCancel: () => void;
}) {
  const [from, setFrom] = useState(start);
  const [to, setTo] = useState(end);
  const wrong = !from || !to ? 'Pick both ends.' : from >= to ? 'From is before To.' : null;
  return (
    <form
      id="qm-range"
      className="qm-range"
      aria-label="Custom range"
      onSubmit={(e) => {
        e.preventDefault();
        if (!wrong) onApply({ from, to });
      }}
    >
      <label>
        <span>From</span>
        <input type="datetime-local" step={3600} value={from} onChange={(e) => setFrom(e.target.value)} />
      </label>
      <label>
        <span>To</span>
        <input type="datetime-local" step={3600} value={to} onChange={(e) => setTo(e.target.value)} />
      </label>
      <button type="submit" className="btn sm primary" disabled={Boolean(wrong)}>
        Apply
      </button>
      <button type="button" className="btn sm ghost" onClick={onCancel}>
        Cancel
      </button>
      <span className="hint">
        {wrong ??
          "The server's time, in whole hours - To isn't included. Up to 7 days an hour a point, longer a day a point; runs are kept 400 days. Or drag across a chart to zoom in."}
      </span>
    </form>
  );
}

/** What the figures cover, on the server's clock: from, to now or to a custom range's end. */
export function WindowRange({ data }: { data: MetricsData }) {
  const text =
    data.window === 'custom'
      ? `${stampName(data.from)} – ${stampName(data.to)}`
      : `${dateName(data.from)} ${data.step === 'hour' ? hourName(data.from) : ''} – now`;
  return (
    <span className="hint" title={`${text} - times are the server's`}>
      {text}
    </span>
  );
}

export function SectionHead({ id, title, children }: { id: string; title: string; children: ReactNode }) {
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

/** Latency and callers are counted since schema 24: a window reaching back further says so. */
export function DetailNote({ data }: { data: MetricsData }) {
  if (!data.detail_since || data.detail_since <= data.from) return null;
  return (
    <p className="hint qm-note">
      Latency and callers are counted since {dateName(data.detail_since)} {hourName(data.detail_since)} - the
      upgrade that added them. Runs and errors go back further.
    </p>
  );
}

/** Latency percentiles - one picked, charted by hour or day beside the average. */
export function PerformanceCard({ data }: { data: MetricsData }) {
  const [pick, setPick] = useState<Percentile>('p75');
  const s = data.summary;
  return (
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
  );
}

/** The share of runs that succeeded: the window's figure, a bar a point, and a chart of it. */
export function AvailabilityCard({ data, long }: { data: MetricsData; long: string }) {
  const s = data.summary;
  return (
    <div className="qm-card">
      <div className="qm-pair">
        <div className="qm-figure">
          <span className="qm-figure-label">Availability ({windowShort(data)})</span>
          <span className={'qm-figure-value tone-' + availabilityTone(s)}>
            {formatPercent(s.availability)}
          </span>
        </div>
        <div className="qm-figure">
          <span className="qm-figure-label">Failed runs ({windowShort(data)})</span>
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
            { key: 'availability', name: 'Availability', className: 'qm-line-ok', value: s.availability },
          ]}
          format={formatPercent}
          floor={(lowest) => Math.max(0, Math.min(95, Math.floor(lowest - 1)))}
          ceiling={() => 100}
          label="Availability"
        />
      </div>
    </div>
  );
}

/** Runs by hour or day with the failures on top, then `children` (runs by version, by API), then rows a run. */
export function ActivityCard({ data, children }: { data: MetricsData; children?: ReactNode }) {
  return (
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
      {children}
      <div className="qm-sub">
        <div className="qm-sub-head">
          <h4>Rows a run returned, by {data.step}</h4>
        </div>
        <LineChart
          data={data}
          series={[
            {
              key: 'avg_rows',
              name: 'Rows a run',
              className: 'qm-line-accent',
              value: data.summary.avg_rows,
            },
          ]}
          format={(n) => (n === null || n === undefined ? '—' : n.toLocaleString())}
          floor={() => 0}
          ceiling={(highest) => highest * 1.1 || 1}
          label="Rows a run"
          empty="No successful runs in this window."
        />
      </div>
    </div>
  );
}

/** A labelled share bar a row, as Activity's runs by version. */
export function ShareSub({
  title,
  rows,
  wide,
}: {
  title: string;
  rows: { label: string; value: number }[];
  wide?: boolean;
}) {
  return (
    <div className="qm-sub">
      <div className="qm-sub-head">
        <h4>{title}</h4>
      </div>
      <ShareBars rows={rows} wide={wide} />
    </div>
  );
}

export function SectionIcon({ id }: { id: string }) {
  const paths: Record<string, string> = {
    availability: 'M3 12h4l3 -8 4 16 3 -8h4',
    performance: 'M13 2 4 14h7l-1 8 9 -12h-7z',
    activity: 'M3 17l6 -6 4 4 8 -8M15 7h6v6',
    callers:
      'M16 21v-2a4 4 0 0 0 -4 -4H6a4 4 0 0 0 -4 4v2M9 11a4 4 0 1 0 0 -8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0 -3 -3.9M16 3.1a4 4 0 0 1 0 7.8',
    served: 'M3 5h18v6H3zM3 13h18v6H3zM7 8h.01M7 16h.01',
    apis: 'M8 8l-4 4 4 4M16 8l4 4 -4 4M14 5l-4 14',
    live: 'M12 10a2 2 0 1 0 0 4 2 2 0 0 0 0 -4M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14',
  };
  return (
    <svg className="qm-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={paths[id]} />
    </svg>
  );
}

/** Where a window's axis is labelled: a point index and its text, `Now` (or a custom range's last point) last. */
function ticks(data: MetricsData): { at: number; text: string }[] {
  const n = data.series.length;
  const out: { at: number; text: string }[] = [];
  // a custom range: an hour a point - every 3, 6 or 12 hours, or each midnight past 2 days; a day a point - about 8
  const hourly = n <= 24 ? 3 : n <= 48 ? 6 : n <= 96 ? 12 : 24;
  const daily = Math.max(1, Math.ceil(n / 8));
  data.series.forEach((p, i) => {
    if (i === n - 1) return;
    const hour = Number(p.at.slice(11, 13));
    if (data.window === 'custom' && data.step === 'hour') {
      if (hour % hourly === 0) out.push({ at: i, text: hourly === 24 ? dayName(p.at) : hourName(p.at) });
    } else if (data.window === 'custom') {
      if (i % daily === 0) out.push({ at: i, text: dateName(p.at) });
    } else if (data.window === '24h' && i % 6 === 0) out.push({ at: i, text: hourName(p.at) });
    else if (data.window === '7d' && p.at.slice(11, 13) === '00') out.push({ at: i, text: dayName(p.at) });
    else if (data.window === '30d' && i % 7 === 0) out.push({ at: i, text: dateName(p.at) });
    else if (data.window === '90d' && i % 15 === 0) out.push({ at: i, text: dateName(p.at) });
  });
  const last = data.series[n - 1];
  const end =
    data.window !== 'custom' || !last ? 'Now' : data.step === 'hour' ? hourName(last.at) : dateName(last.at);
  return [...out.filter((t) => n - 1 - t.at >= n / 10), { at: n - 1, text: end }];
}

function Axis({ data }: { data: MetricsData }) {
  const n = data.series.length;
  return (
    <div className="qm-axis" aria-hidden="true">
      {ticks(data).map((t) => (
        <span
          key={t.at}
          style={
            t.at === n - 1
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

type Span = { a: number; b: number };

/** Drag-to-zoom on a chart of points: a press, a drag across some of them and a release zooms the screen to the
 * stretch dragged over - two points at least - as a custom range (ZoomContext, set by the Metrics screens). Esc
 * cancels. `indexAt` is the point under a clientX, given the chart's box. Listens on the document while dragging, so
 * a release outside the chart counts too. */
function useZoomDrag(data: MetricsData, indexAt: (clientX: number, box: DOMRect) => number) {
  const zoom = useContext(ZoomContext);
  const [span, setSpan] = useState<Span | null>(null);
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  if (!zoom || data.series.length < 2) return { span: null, onMouseDown: undefined };
  const n = data.series.length;
  const onMouseDown = (e: MouseEvent<Element>) => {
    if (e.button !== 0) return;
    e.preventDefault(); // no text selected by the drag
    const el = e.currentTarget;
    const at = (clientX: number) => {
      const i = indexAt(clientX, el.getBoundingClientRect());
      return Number.isFinite(i) ? Math.max(0, Math.min(n - 1, i)) : 0;
    };
    let current = { a: at(e.clientX), b: at(e.clientX) };
    setSpan(current);
    const move = (ev: globalThis.MouseEvent) => {
      current = { ...current, b: at(ev.clientX) };
      setSpan(current);
    };
    const up = (ev: globalThis.MouseEvent) => {
      move(ev);
      done();
      if (current.a !== current.b)
        zoom(zoomRange(data, Math.min(current.a, current.b), Math.max(current.a, current.b)));
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') done();
    };
    const done = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.removeEventListener('keydown', key);
      stop.current = null;
      setSpan(null);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
    document.addEventListener('keydown', key);
    stop.current = done;
  };
  return { span, onMouseDown };
}

/** The stretch being dragged over, as a range: `Dec 10 18:00 – Dec 10 21:00`. */
function spanText(data: MetricsData, span: Span) {
  const { from, to } = zoomRange(data, Math.min(span.a, span.b), Math.max(span.a, span.b));
  const name = (t: string) => stampName(`${t.slice(0, 10)} ${t.slice(11, 16)}:00`);
  return `${name(from)} – ${name(to)}`;
}

/** The point under a clientX in a row of equal columns - the availability strip, the run bars. */
const columnAt = (n: number) => (clientX: number, box: DOMRect) =>
  box.width ? Math.floor(((clientX - box.left) / box.width) * n) : NaN;

/** A row of columns that zooms on a drag: the band over what is dragged, and what it covers. */
function ZoomColumns({ data, children }: { data: MetricsData; children: ReactNode }) {
  const n = data.series.length;
  const { span, onMouseDown } = useZoomDrag(data, columnAt(n));
  const lo = span ? Math.min(span.a, span.b) : 0;
  const hi = span ? Math.max(span.a, span.b) : 0;
  return (
    <div className={'qm-zoom' + (onMouseDown ? ' on' : '')} onMouseDown={onMouseDown}>
      {children}
      {span ? (
        <>
          <span
            className="qm-zoom-band"
            style={{ left: `${(100 * lo) / n}%`, width: `${(100 * (hi - lo + 1)) / n}%` }}
          />
          <span className="qm-zoom-label" role="status">
            {spanText(data, span)}
          </span>
        </>
      ) : null}
    </div>
  );
}

/** A bar a point, coloured by how its runs went - gray with none - as the reference's uptime strip. */
function AvailabilityStrip({ data }: { data: MetricsData }) {
  return (
    <div className="qm-strip-wrap">
      <ZoomColumns data={data}>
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
      </ZoomColumns>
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
  key: keyof MetricsPoint;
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
  data: MetricsData;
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
  // the point under a clientX, as the crosshair finds it
  const pointAt = (clientX: number, box: DOMRect) => {
    const at = ((clientX - box.left) / box.width) * VW;
    return n === 1 ? 0 : Math.round(((at - PAD.left) / (VW - PAD.left - PAD.right)) * (n - 1));
  };
  const drag = useZoomDrag(data, pointAt);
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
    const i = pointAt(e.clientX, e.currentTarget.getBoundingClientRect());
    setHover(Number.isFinite(i) ? Math.max(0, Math.min(n - 1, i)) : null);
  };
  const span = drag.span;
  // while dragging, the band says what it covers in place of a point's figures
  const point = hover === null || span ? null : data.series[hover]!;
  return (
    <div className="qm-chart">
      <div className="qm-plot" ref={measured}>
        <svg
          viewBox={`0 0 ${VW} ${VH}`}
          role="img"
          aria-label={`${label} by ${data.step}`}
          className={drag.onMouseDown ? 'qm-zoom-svg' : undefined}
          onMouseMove={move}
          onMouseLeave={() => setHover(null)}
          onMouseDown={drag.onMouseDown}
        >
          {span ? (
            <rect
              className="qm-zoom-rect"
              x={x(Math.min(span.a, span.b))}
              width={Math.max(2, x(Math.max(span.a, span.b)) - x(Math.min(span.a, span.b)))}
              y={PAD.top}
              height={VH - PAD.top - PAD.bottom}
            />
          ) : null}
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
        {span ? (
          <span className="qm-zoom-label" role="status">
            {spanText(data, span)}
          </span>
        ) : null}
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
function RunBars({ data }: { data: MetricsData }) {
  const max = Math.max(1, ...data.series.map((p) => p.runs));
  return (
    <div className="qm-strip-wrap">
      <ZoomColumns data={data}>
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
      </ZoomColumns>
      <Axis data={data} />
      <span className="hint qm-max">
        Busiest {data.step}: {runsText(max === 1 && !data.summary.runs ? 0 : max)}
      </span>
    </div>
  );
}

export function ShareBars({
  rows,
  wide,
}: {
  rows: { label: string; value: number }[];
  /** Room for a long label, such as an API's name. */
  wide?: boolean;
}) {
  const total = rows.reduce((a, r) => a + r.value, 0) || 1;
  return (
    <div className={'qm-shares' + (wide ? ' wide' : '')}>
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

export function Callers({ data }: { data: MetricsData }) {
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

/** Runs by the door they came through: REST, MCP, an export, the data plane. */
export function DoorsTable({ data }: { data: MetricsData }) {
  const total = data.sources.reduce((a, x) => a + x.runs, 0) || 1;
  if (!data.sources.length) return <p className="hint qm-empty">No runs in this window.</p>;
  return (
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
  );
}
