import { describe, expect, it } from 'vitest';

import {
  dotsFor,
  hitShare,
  keep,
  KEEP,
  localName,
  msText,
  NO_CALLS,
  parseLimit,
  perSecond,
  quantile,
  snapshot,
  timeline,
  windowOf,
  type Snapshot,
} from './live';
import { parseMetricsText } from './metrics';

const text = (calls: number, failed: number, started = 1000, extra = '') =>
  parseMetricsText(
    `process_start_time_seconds ${started}\n` +
      `queryapigate_requests_total{method="GET",endpoint="api.run_named_query",status="200",key="app"} ${calls}\n` +
      `queryapigate_requests_total{method="POST",endpoint="api.execute_sql_endpoint",status="500",key="app"} ${failed}\n` +
      `queryapigate_requests_total{method="GET",endpoint="api.run_named_query",status="429",key="team-b/app"} 7\n` +
      `queryapigate_requests_total{method="GET",endpoint="api.console_page",status="200",key="-"} 999\n` +
      `queryapigate_saved_query_calls_total{query="films",status="200"} ${calls}\n` +
      `queryapigate_saved_query_calls_total{query="team-b/films",status="200"} 50\n` +
      `queryapigate_queries_total{connection="lite",dialect="sqlite",status="error",key="app"} ${failed}\n` +
      `queryapigate_request_duration_seconds_bucket{method="GET",endpoint="api.run_named_query",le="0.005"} ${calls}\n` +
      `queryapigate_request_duration_seconds_bucket{method="GET",endpoint="api.run_named_query",le="0.01"} ${calls}\n` +
      `queryapigate_request_duration_seconds_bucket{method="GET",endpoint="api.console_page",le="0.01"} 999\n` +
      `queryapigate_request_duration_seconds_bucket{method="GET",endpoint="api.run_named_query",le="+Inf"} ${calls}\n` +
      extra,
  );

const snaps = (...reads: [number, number, number][]) =>
  reads.reduce(
    (all: Snapshot[], [at, calls, failed]) => keep(all, snapshot(text(calls, failed), at, 'default')),
    [],
  );

describe('the server now, from /metrics read every few seconds', () => {
  it("reads a snapshot in the tab's workspace: other workspaces' names left out, the Console's own calls too", () => {
    const s = snapshot(text(10, 2), 5000, 'default');
    expect([s.calls, s.failed, s.refused]).toEqual([19, 2, 7]); // the 429 is an API call; console_page isn't
    expect(s.byQuery).toEqual({ films: { ...NO_CALLS, calls: 10 } });
    expect(s.byKey).toEqual({ app: { ...NO_CALLS, calls: 12, failed: 2 } });
    expect(s.byConnection).toEqual({ lite: { ...NO_CALLS, calls: 2, failed: 2 } });
    expect(s.latency.slice(0, 2)).toEqual([10, 10]);
    const b = snapshot(text(10, 2), 5000, 'team-b');
    expect(b.byQuery).toEqual({ films: { ...NO_CALLS, calls: 50 } });
    expect(b.byKey).toEqual({ app: { ...NO_CALLS, calls: 7, limited: 7 } });
    expect(localName('x/y', 'default')).toBeNull();
    expect(localName('y', 'x')).toBeNull();
  });

  it("counts what a query's cache did: hits, misses, and its hit share over a window", () => {
    const read = (hits: number, misses: number) =>
      parseMetricsText(
        'process_start_time_seconds 1000\n' +
          `queryapigate_saved_query_calls_total{query="films",status="200",cache="hit"} ${hits}\n` +
          `queryapigate_saved_query_calls_total{query="films",status="200",cache="miss"} ${misses}\n` +
          'queryapigate_saved_query_calls_total{query="films",status="404",cache="none"} 1\n',
      );
    const s = snapshot(read(6, 2), 0, 'default');
    expect(s.byQuery.films).toEqual({ ...NO_CALLS, calls: 9, hits: 6, misses: 2 });
    const later = keep([s], snapshot(read(15, 3), 10_000, 'default'));
    const w = windowOf(later, 60_000)!;
    expect(w.byQuery.films).toEqual({ ...NO_CALLS, calls: 10, hits: 9, misses: 1 });
    expect(hitShare(w.byQuery.films)).toBe(0.9);
    expect(hitShare({ ...NO_CALLS, calls: 3 })).toBeNull(); // not cached: no share
  });

  it('gives a window its counts, rates and latency, from one process only', () => {
    const s = snaps([0, 10, 0], [5000, 30, 1], [10_000, 60, 2]);
    const w = windowOf(s, 60_000)!;
    expect([w.seconds, w.calls, w.failed]).toEqual([10, 52, 2]);
    expect(perSecond(w.calls, w)).toBeCloseTo(5.2);
    expect(w.byQuery.films!.calls).toBe(50);
    expect(w.p50).toBeCloseTo(2.5); // all of them in the first bucket: half way up it
    expect(windowOf(s, 6000)!.calls).toBe(31);
    // another instance answered last: its own two reads, or nothing yet
    const other = keep(s, snapshot(text(5, 0, 2000), 12_000, 'default'));
    expect(windowOf(other, 60_000)).toBeNull();
    // a server that restarted counts from its start, not across it
    expect(windowOf(keep(other, snapshot(text(9, 0, 2000), 14_000, 'default')), 60_000)!.calls).toBe(4);
  });

  it('keeps five minutes of reads', () => {
    const s = snaps([0, 1, 0], [KEEP, 2, 0], [KEEP + 1, 3, 0]);
    expect(s.map((r) => r.at)).toEqual([KEEP, KEEP + 1]);
  });

  it('reads a quantile as Prometheus does, within its bucket', () => {
    const zero = Array(14).fill(0);
    const to = [0, 0, 0, 0, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
    expect(quantile(0.5, zero, to)).toBeCloseTo(75); // in 50-100 ms, half way
    expect(quantile(0.95, zero, to)).toBeCloseTo(97.5);
    expect(quantile(0.5, zero, zero)).toBeNull();
    const slow = [...Array(13).fill(0), 4];
    expect(quantile(0.5, zero, slow)).toBe(60_000); // past the last edge: at least it
  });

  it('draws a timeline averaged over ten seconds, with a gap where another process answered', () => {
    const s = snaps([0, 0, 0], [2000, 10, 0], [4000, 30, 1]);
    const points = timeline(s, 60_000);
    expect(points.map((p) => [p.at, p.calls, p.failed])).toEqual([
      [2000, 5, 0],
      [4000, 7.75, 0.25],
    ]);
  });

  it('reads a rate limit, and words a duration', () => {
    expect(parseLimit('300/hour')).toEqual({ count: 300, seconds: 3600 });
    expect(parseLimit('5 per minute')).toEqual({ count: 5, seconds: 60 });
    expect(parseLimit('10/seconds')).toEqual({ count: 10, seconds: 1 });
    expect(parseLimit(null)).toBeNull();
    expect(parseLimit('lots')).toBeNull();
    expect([msText(2.44), msText(38.2), msText(1234), msText(null)]).toEqual([
      '2.4 ms',
      '38 ms',
      '1.2 s',
      '—',
    ]);
  });

  it('puts more dots on a busier line, up to six', () => {
    expect([0, 0.2, 1, 3, 20, 10_000].map(dotsFor)).toEqual([0, 1, 1, 2, 5, 6]);
  });
});
