// A line chart of the last minutes, newest at the right: a few series over time, a gap where there's no reading (a
// restart, or another instance answering). Drawn to the width it's given; its labels are HTML, so they don't stretch.

export interface ChartSeries {
  name: string;
  /** Its colour, from .live-chart's palette. */
  tone: 'a' | 'b' | 'bad';
  values: (number | null)[];
  /** Filled under its line. */
  area?: boolean;
}

const W = 600;
const H = 150;

/** A round top for the axis: 1, 2, 5, 10, 20, 50... */
function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return ([1, 2, 5, 10].find((m) => m * p >= v) ?? 10) * p;
}

const agoText = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s % 60 === 0 ? `${s / 60} min ago` : `${s} s ago`;
};

export function LiveChart({
  label,
  at,
  series,
  windowMs,
  now,
  format,
}: {
  label: string;
  at: number[];
  series: ChartSeries[];
  windowMs: number;
  now: number;
  format: (v: number) => string;
}) {
  const top = niceMax(Math.max(0, ...series.flatMap((s) => s.values.filter((v): v is number => v !== null))));
  const x = (t: number) => W * (1 - (now - t) / windowMs);
  const y = (v: number) => H - (v / top) * (H - 6);
  // a gap this long between two readings - a tab in the background, a restart - breaks the line
  const gap = 12_000;
  const runs = (values: (number | null)[]) => {
    const out: [number, number][][] = [];
    let run: [number, number][] = [];
    values.forEach((v, i) => {
      const broken = v === null || (i > 0 && at[i]! - at[i - 1]! > gap);
      if (broken && run.length) {
        out.push(run);
        run = [];
      }
      if (v !== null) run.push([x(at[i]!), y(v)]);
    });
    if (run.length) out.push(run);
    return out;
  };
  const ticks = [0.75, 0.5, 0.25].map((f) => f * windowMs);
  return (
    <figure className="live-chart" aria-label={label}>
      <div className="live-chart-plot">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
          <line className="grid" x1={0} x2={W} y1={y(top)} y2={y(top)} />
          <line className="grid" x1={0} x2={W} y1={y(top / 2)} y2={y(top / 2)} />
          {series.map((s) =>
            runs(s.values).map((run, i) => {
              const points = run.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(' ');
              return (
                <g key={s.name + i} className={'series ' + s.tone}>
                  {s.area && run.length > 1 && (
                    <polygon
                      className="area"
                      points={`${run[0]![0].toFixed(1)},${H} ${points} ${run.at(-1)![0].toFixed(1)},${H}`}
                    />
                  )}
                  <polyline points={points} vectorEffect="non-scaling-stroke" />
                </g>
              );
            }),
          )}
        </svg>
        <span className="axis-y" style={{ top: `${(100 * y(top)) / H}%` }}>
          {format(top)}
        </span>
        <span className="axis-y" style={{ top: `${(100 * y(top / 2)) / H}%` }}>
          {format(top / 2)}
        </span>
        {!at.length && <span className="live-chart-empty">Reading…</span>}
      </div>
      <div className="axis-x">
        {ticks.map((t) => (
          <span key={t} style={{ left: `${100 * (1 - t / windowMs)}%` }}>
            {agoText(t)}
          </span>
        ))}
      </div>
    </figure>
  );
}
