import { useState, type ReactNode } from 'react';

import { useHealth } from '@/app/data';
import { Time } from '@/components/Time';
import { parseOffset } from '@/lib/time';

import type { QueryStats } from './api';
import { dailyCounts, lastDays } from './runDays';

// A query's runs at a glance. Under its header, one borderless strip: total runs, success, average and slowest
// duration, average rows and the last run, with a seven-day sparkline of requests per day. The Metrics tab has the
// full requests-per-day chart (RequestsPerDay), and runs by caller. All of it from the server's counts of every run
// (QueryStats) - history keeps only each version's newest runs, or a sample of them, so totals read from it were
// capped at its limit (50 by default) and a sampled success rate read too low.

/** Today in the server's time zone - as of when the query was opened, which is close enough for a sparkline. */
function useServerToday() {
  const [now] = useState(() => Date.now());
  const offset = useHealth().data?.utc_offset ?? '+00:00';
  return new Date(now + parseOffset(offset) * 60_000).toISOString().slice(0, 10);
}

const formatPercent = (p: number) => (Number.isInteger(p) ? `${p}%` : `${p.toFixed(1)}%`);

export function StatStrip({ stats }: { stats: QueryStats | undefined }): ReactNode {
  const today = useServerToday();
  if (!stats?.runs) return null;
  const success = (100 * (stats.runs - stats.errors)) / stats.runs;
  const avg = stats.avg_duration_ms === null ? null : Math.round(stats.avg_duration_ms);
  const slowest = stats.max_duration_ms === null ? null : Math.round(stats.max_duration_ms);
  const avgRows = stats.avg_rows === null ? null : Math.round(stats.avg_rows);
  const week = lastDays(stats.days, today);
  const max = Math.max(1, ...week.map((d) => d.count));
  const total = week.reduce((a, d) => a + d.count, 0);
  const since = stats.since ? `Every run since ${stats.since.slice(0, 10)}` : undefined;
  return (
    <div className="stat-strip">
      {/* each label before its value, for a screen reader; shown value first (CSS) */}
      <dl className="stat-strip-figures">
        <div title={since}>
          <dt>Total runs</dt>
          <dd>{stats.runs.toLocaleString()}</dd>
        </div>
        <div title={`${stats.errors.toLocaleString()} failed`}>
          <dt>Success</dt>
          <dd className={success <= 95 ? 'warn' : undefined}>
            {formatPercent(Math.round(success * 10) / 10)}
          </dd>
        </div>
        <div>
          <dt>Avg duration</dt>
          <dd>{avg === null ? '—' : `${avg} ms`}</dd>
        </div>
        <div>
          <dt>Slowest run</dt>
          <dd>{slowest === null ? '—' : `${slowest} ms`}</dd>
        </div>
        <div>
          <dt>Avg rows</dt>
          <dd>{avgRows === null ? '—' : avgRows}</dd>
        </div>
        <div>
          <dt>Last run</dt>
          <dd>
            <Time value={stats.last_run_at} seconds={false} />
          </dd>
        </div>
      </dl>
      <div className="sparkline-wrap">
        <div
          className="sparkline"
          role="img"
          aria-label={`Requests per day over the last 7 days: ${week.map((d) => d.count).join(', ')}`}
        >
          {week.map((d) => (
            <span
              key={d.date}
              className={d.count ? 'spark-bar' : 'spark-bar zero'}
              style={{ height: `${(100 * d.count) / max}%` }}
              title={`${d.date} — ${d.count}${d.count === 1 ? ' request' : ' requests'}`}
            />
          ))}
        </div>
        <span className="sparkline-label" title={`${total} in the last 7 days`}>
          Requests per day, 7 days
        </span>
      </div>
    </div>
  );
}

/** The full chart, on the Metrics tab: every day from the first run counted to the last. */
export function RequestsPerDay({ stats }: { stats: QueryStats | undefined }): ReactNode {
  const days = dailyCounts(stats?.days ?? []);
  if (!days.length) return null;
  const max = days.reduce((m, d) => Math.max(m, d.count), 0);
  return (
    <div className="req-day-chart">
      <div className="req-day-head">
        <h3>Requests per day</h3>
        <span className="hint">{days.length === 1 ? '1 day' : `${days.length} days`}</span>
      </div>
      <div className="req-day-cols">
        {days.map((d) => (
          <div
            key={d.date}
            className="req-day-col"
            title={`${d.date} — ${d.count}${d.count === 1 ? ' request' : ' requests'}`}
          >
            {d.count === max && max > 0 ? <div className="req-day-label">{d.count}</div> : null}
            <div
              className={d.count ? 'req-day-bar' : 'req-day-bar zero'}
              style={{ height: `${max ? (100 * d.count) / max : 0}%` }}
            />
          </div>
        ))}
      </div>
      <div className="req-day-axis">
        <span>{days[0]!.date}</span>
        {days.length > 1 ? <span>{days[days.length - 1]!.date}</span> : null}
      </div>
    </div>
  );
}
