import { useCallback, useEffect, useRef, useState } from 'react';

import { useRunEvents, type RunEvent } from '@/app/events';
import type { LiveEdge } from '@/components/LiveLines';
import { dotsFor } from '@/lib/live';

// A query's Flow Diagram tab, live (flow.tsx): the ways its runs go, as lines - thick as the last 24 hours' runs on them - with
// dots while runs travel them now, from the shared /events stream. A line is named by its boxes, `from|to`.

/** The 24 hours' runs on each line: by key and way in, by way in, by destination, and in all. */
export function trafficCounts(r: {
  byPath: Record<string, number>;
  byTransport: Record<string, number>;
  byDestination: Record<string, number>;
  total: number;
  feeds: { name: string; destination: string }[];
  connection: boolean;
}) {
  const counts: Record<string, number> = {};
  for (const [path, n] of Object.entries(r.byPath)) {
    const [key, way] = path.split('|') as [string, string];
    counts[`key:${key}|${way}`] = n;
  }
  for (const [way, n] of Object.entries(r.byTransport)) if (way !== 'export') counts[`${way}|applies`] = n;
  for (const e of r.feeds) counts[`export:${e.name}|applies`] = r.byDestination[e.destination] ?? 0;
  counts['applies|query'] = r.total;
  // a run went through the cache lane - missing it, or not cached - to the database
  counts['query|cache'] = r.total;
  if (r.connection) counts['cache|conn'] = r.total;
  for (const d of new Set(r.feeds.map((e) => e.destination)))
    counts[`query|dest:${d}`] = r.byDestination[d] ?? 0;
  return counts;
}

/** What applies is a lane the traffic passes through, level with the API. */
export const PASS_THROUGH = { applies: 'query' };

/** How long a run's dots stay on its path. */
const LIVE_WINDOW = 10_000;

type Seen = { at: number; failed: boolean };

/** The lines a run took, by their `from|to`: its key to its way in, the way in (or its export) into what applies (the
 * lane, `applies`) and out to the API, through its cache to its connection - a run is a call the cache didn't answer -
 * and to a destination it wrote to. */
export function pathOf(event: RunEvent, exports: { name: string; destination: string }[]) {
  const way = event.entry.transport ?? event.source ?? 'rest';
  const destination = event.entry.destination ?? null;
  const exported = destination ? exports.find((e) => e.destination === destination) : undefined;
  const lines = [] as string[];
  if (event.entry.key_name) lines.push(`key:${event.entry.key_name}|${way}`);
  lines.push(exported ? `export:${exported.name}|applies` : `${way}|applies`);
  lines.push('applies|query', 'query|cache', 'cache|conn');
  if (destination) lines.push(`query|dest:${destination}`);
  return lines;
}

/** This query's runs as they happen (the shared /events stream, app/events.ts): by line, how many a second over the
 * last LIVE_WINDOW and whether any failed - worked out on each run (twice a second at most) and every 2 seconds - and
 * whether the stream is down. */
export function useLiveRunsOf(name: string, exports: { name: string; destination: string }[]) {
  const seen = useRef<Record<string, Seen[]>>({});
  const worked = useRef(0);
  const [lines, setLines] = useState<Record<string, { perSecond: number; failed: boolean }>>({});
  const [down, setDown] = useState(false);
  const workOut = useCallback(() => {
    const now = Date.now();
    worked.current = now;
    const out: Record<string, { perSecond: number; failed: boolean }> = {};
    for (const [line, runs] of Object.entries(seen.current)) {
      const recent = runs.filter((r) => now - r.at <= LIVE_WINDOW);
      if (!recent.length) {
        delete seen.current[line];
        continue;
      }
      seen.current[line] = recent;
      out[line] = { perSecond: (1000 * recent.length) / LIVE_WINDOW, failed: recent.some((r) => r.failed) };
    }
    setLines(out);
  }, []);
  useRunEvents((event) => {
    if (event.query !== name) return;
    const at = Date.now();
    for (const line of pathOf(event, exports))
      (seen.current[line] ??= []).push({ at, failed: event.entry.status !== 'success' });
    if (at - worked.current >= 500) workOut();
  }, setDown);
  useEffect(() => {
    const tick = setInterval(workOut, 2000);
    return () => clearInterval(tick);
  }, [workOut]);
  return { lines, down };
}

/** The traffic lines: those with runs in the last 24 hours or now, between boxes that are drawn. */
export function trafficEdges(
  counts: Record<string, number>,
  live: { lines: Record<string, { perSecond: number; failed: boolean }> },
  drawn: Set<string>,
): LiveEdge[] {
  const ids = new Set([...Object.keys(counts).filter((k) => counts[k]! > 0), ...Object.keys(live.lines)]);
  const top = Math.max(1, ...Object.values(counts));
  return [...ids].flatMap((id) => {
    const [from, to] = id.split('|') as [string, string];
    if (!drawn.has(from) || !drawn.has(to)) return [];
    const now = live.lines[id];
    return [
      {
        id: 'flow-' + id,
        from,
        to,
        weight: Math.sqrt((counts[id] ?? 0) / top),
        dots: dotsFor(now?.perSecond ?? 0),
        tone: now?.failed ? ('bad' as const) : undefined,
      },
    ];
  });
}
