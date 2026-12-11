import { createContext } from 'react';
import { useSearchParams } from 'react-router';

import type { components } from '@/api/schema';

// Figures from every run counted by the hour (runcounts.py), as a query's Metrics tab and Observability's Metrics
// draw them: the windows, how a figure reads, and how a point is named. The charts are components/RunCharts.tsx.

type Schemas = components['schemas'];

/** What the charts read - a query's figures (QueryMetrics) and every query's (RunMetrics) both have it. */
export type MetricsData = Pick<
  Schemas['QueryMetrics'],
  | 'window'
  | 'step'
  | 'from'
  | 'to'
  | 'detail_since'
  | 'summary'
  | 'series'
  | 'callers'
  | 'other_callers'
  | 'sources'
>;
export type MetricsPoint = Schemas['QueryMetricsSlot'];
export type MetricsWindow = MetricsData['window'];
/** The windows that count back from now - everything but `custom`. */
export type FixedWindow = Exclude<MetricsWindow, 'custom'>;
/** What a metrics read asks for: a window back from now, or a custom range (`YYYY-MM-DDTHH:MM`, the server's clock). */
export type MetricsRange = { window: FixedWindow } | { from: string; to: string };

export const WINDOWS: { id: FixedWindow; label: string; long: string }[] = [
  { id: '24h', label: '24h', long: 'the last 24 hours' },
  { id: '7d', label: '7d', long: 'the last 7 days' },
  { id: '30d', label: '30d', long: 'the last 30 days' },
  { id: '90d', label: '90d', long: 'the last 90 days' },
];

export const PERCENTILES = ['p50', 'p75', 'p90', 'p95', 'p99'] as const;
export type Percentile = (typeof PERCENTILES)[number];

export const DOORS: Record<string, string> = {
  rest: 'REST (/q/)',
  mcp: 'MCP',
  export: 'Export',
  dataplane: 'Data plane',
};

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A point's start, `YYYY-MM-DD HH:MM:SS` on the server's clock, as a Date whose UTC fields are those - for names. */
const clock = (at: string) => new Date(at.slice(0, 10) + 'T' + at.slice(11, 19) + 'Z');
export const dayName = (at: string) => DAYS[clock(at).getUTCDay()]!;
export const dateName = (at: string) => `${MONTHS[clock(at).getUTCMonth()]} ${clock(at).getUTCDate()}`;
export const hourName = (at: string) => at.slice(11, 16);
export const pointName = (at: string, step: MetricsData['step']) =>
  step === 'hour' ? `${dayName(at)} ${dateName(at)}, ${hourName(at)}` : `${dayName(at)} ${dateName(at)}`;

export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)} s`;
  if (ms >= 10) return `${Math.round(ms)} ms`;
  if (ms >= 1) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(2)} ms`;
}

export function formatPercent(p: number | null | undefined): string {
  if (p === null || p === undefined) return '—';
  if (p === 100) return '100%';
  return `${p >= 99.9 ? p.toFixed(2) : p.toFixed(1)}%`;
}

/** How a point's availability reads: no runs, all good, some failed, many failed. */
export function availabilityTone(point: Pick<MetricsPoint, 'runs' | 'availability'>) {
  if (!point.runs || point.availability === null) return 'none';
  if (point.availability >= 99.5) return 'ok';
  if (point.availability >= 95) return 'warn';
  return 'bad';
}

export const runsText = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'run' : 'runs'}`;

/** A point's or a range end's day and hour: `Dec 4 10:00`. */
export const stampName = (at: string) => `${dateName(at)} ${hourName(at)}`;

/** What the figures cover, for a sentence: "the last 7 days", or "Dec 4 10:00 to Dec 6 14:00". */
export function rangeText(data: Pick<MetricsData, 'window' | 'from' | 'to'>) {
  if (data.window === 'custom') return `${stampName(data.from)} to ${stampName(data.to)}`;
  return WINDOWS.find((w) => w.id === data.window)!.long;
}

/** The window's short name, as a figure's label has it: "7d", or "range". */
export const windowShort = (data: Pick<MetricsData, 'window'>) =>
  data.window === 'custom' ? 'range' : data.window;

/** A range as the API's query parameters. */
export const rangeQuery = (range: MetricsRange) =>
  'from' in range ? { from: range.from, to: range.to } : { window: range.window };

/** A range as a cache key's parts. */
export const rangeKey = (range: MetricsRange) =>
  'from' in range ? `${range.from}..${range.to}` : range.window;

/** The range a Metrics screen shows, kept in its address - ?window=7d, or ?from=...&to=... - so a link opens it. */
export function useMetricsRange(): [MetricsRange, (range: MetricsRange, push?: boolean) => void] {
  const [search, setSearch] = useSearchParams();
  const from = search.get('from');
  const to = search.get('to');
  const asked = search.get('window');
  const range: MetricsRange =
    from && to ? { from, to } : { window: WINDOWS.find((w) => w.id === asked)?.id ?? '24h' };
  // `push`: a new history entry, so Back returns to the range before (a zoom); otherwise the address is replaced
  const set = (next: MetricsRange, push = false) =>
    setSearch(
      (p) => {
        p.delete('window');
        p.delete('from');
        p.delete('to');
        if ('from' in next) {
          p.set('from', next.from);
          p.set('to', next.to);
        } else if (next.window !== '24h') p.set('window', next.window);
        return p;
      },
      { replace: !push },
    );
  return [range, set];
}

/** Where a chart's drag-to-zoom goes: a Metrics screen sets it to show a custom range. No zoom without it. */
export const ZoomContext = createContext<((range: { from: string; to: string }) => void) | null>(null);

/** The custom range points `a` to `b` (inclusive) of a series cover: from the first's start to the last's end. */
export function zoomRange(data: Pick<MetricsData, 'series' | 'step'>, a: number, b: number) {
  const start = data.series[a]!.at;
  const end = new Date(`${data.series[b]!.at.slice(0, 13)}:00:00Z`);
  if (data.step === 'hour') end.setUTCHours(end.getUTCHours() + 1);
  else end.setUTCDate(end.getUTCDate() + 1);
  return { from: `${start.slice(0, 10)}T${start.slice(11, 13)}:00`, to: end.toISOString().slice(0, 16) };
}
