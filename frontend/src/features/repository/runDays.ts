import type { QueryStats } from './api';

// Runs by day, for the stat strip's sparkline and the Metrics tab's chart (stats.tsx): the server's counts of every
// run per day (GET /api/v1/queries/{name}/stats), in its time zone - not the runs history happens to keep.

export type DayCount = QueryStats['days'][number];

function addDays(day: string, n: number) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function countByDay(days: DayCount[]) {
  const counts: Record<string, number> = {};
  days.forEach((d) => {
    counts[d.date] = (counts[d.date] ?? 0) + d.runs;
  });
  return counts;
}

/** Daily run counts, zero-filled from the first to the last day counted. */
export function dailyCounts(days: DayCount[]) {
  const counts = countByDay(days);
  const dates = Object.keys(counts).sort();
  if (!dates.length) return [];
  const out: { date: string; count: number }[] = [];
  for (let day = dates[0]!; day <= dates[dates.length - 1]!; day = addDays(day, 1)) {
    out.push({ date: day, count: counts[day] ?? 0 });
  }
  return out;
}

/** The last `n` days' counts, zero-filled, ending today in the server's time zone (or on the last day counted, when
 * that is later - a clock ahead of this computer's). */
export function lastDays(days: DayCount[], today: string, n = 7) {
  const counts = countByDay(days);
  const latest = Object.keys(counts).reduce((a, d) => (d > a ? d : a), '');
  const end = latest > today ? latest : today;
  return Array.from({ length: n }, (_, i) => {
    const date = addDays(end, i - (n - 1));
    return { date, count: counts[date] ?? 0 };
  });
}
