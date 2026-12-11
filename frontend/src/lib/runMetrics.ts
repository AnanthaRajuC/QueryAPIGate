import type { components } from '@/api/schema';

// Figures from every run counted by the hour (runcounts.py), as a query's Metrics tab and Observability's Metrics
// draw them: the windows, how a figure reads, and how a point is named. The charts are components/RunCharts.tsx.

type Schemas = components['schemas'];

/** What the charts read - a query's figures (QueryMetrics) and every query's (RunMetrics) both have it. */
export type MetricsData = Pick<
  Schemas['QueryMetrics'],
  'window' | 'step' | 'from' | 'detail_since' | 'summary' | 'series' | 'callers' | 'other_callers' | 'sources'
>;
export type MetricsPoint = Schemas['QueryMetricsSlot'];
export type MetricsWindow = MetricsData['window'];

export const WINDOWS: { id: MetricsWindow; label: string; long: string }[] = [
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
