import { useState } from 'react';

import { useLive } from '@/app/live';
import { Empty, Loading } from '@/app/feedback';
import { FullViewButton } from '@/components/FullViewButton';
import {
  ActivityCard,
  AvailabilityCard,
  Callers,
  DetailNote,
  DoorsTable,
  PerformanceCard,
  SectionHead,
  SectionIcon,
  ShareBars,
  ShareSub,
  RangePicker,
  WindowRange,
} from '@/components/RunCharts';
import { SideTabs } from '@/components/SideTabs';
import { useFullViewHere } from '@/lib/flowFull';
import { rangeText, runsText, useMetricsRange, ZoomContext } from '@/lib/runMetrics';

import { useQueryMetrics, type Query, type QueryMetrics, type QueryVersion } from './api';

// A query's Metrics tab: a vertical list of tabs on the left (SideTabs) - Performance, Availability, Activity, Callers, Served
// by - each showing its section alone, over a window of 24 hours, 7, 30 or 90 days or a custom range (kept in the
// address: ?window=, ?from=&to=), for this version or every version. All of it from the server's counts of every run by
// the hour (runcounts.metrics()), not from history, which keeps only each
// version's newest runs or a sample of them. Times are the server's: a point is an hour or a day on its clock. No
// tiles: the stat strip above the tabs has the query's totals. The charts are components/RunCharts.tsx, which
// Observability's Metrics draws every query's with.

const SECTIONS = [
  { id: 'performance', label: 'Performance' },
  { id: 'availability', label: 'Availability' },
  { id: 'activity', label: 'Activity' },
  { id: 'callers', label: 'Callers' },
  { id: 'served', label: 'Served by' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];

export function QueryMetricsTab({ query, v }: { query: Query; v: QueryVersion }) {
  const [range, setRange] = useMetricsRange();
  const [every, setEvery] = useState(false);
  const metrics = useQueryMetrics(query.name, every ? undefined : v.version, range);
  const [active, setActive] = useState<SectionId>('performance');
  // full view, as the Flow Diagram tab has: ends with Esc, and when the tab goes
  const full = useFullViewHere();
  const data = metrics.data;

  return (
    <div className="qm vtabbed">
      <SideTabs
        label="Metrics sections"
        prefix="qm"
        tabs={SECTIONS.map((x) => ({ ...x, icon: <SectionIcon id={x.id} /> }))}
        active={active}
        onSelect={setActive}
      />
      <div className="qm-body">
        <div className="qm-toolbar">
          <RangePicker value={range} onChange={setRange} data={data} />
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
          {data ? <WindowRange data={data} /> : null}
          <FullViewButton full={full} what="every chart at full width" />
        </div>
        {metrics.isError ? (
          <Empty title="Metrics could not be read">{String(metrics.error)}</Empty>
        ) : !data ? (
          <Loading />
        ) : (
          <ZoomContext.Provider value={(zoomed) => setRange(zoomed, true)}>
            <Sections data={data} query={query} long={rangeText(data)} every={every} shown={active} />
          </ZoomContext.Provider>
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
  const s = data.summary;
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
            How long runs took in the database, by percentile: p75 is the time 75% of runs finished within.
            Read from latency buckets - within a quarter of the true value.
          </SectionHead>
          <DetailNote data={data} />
          <PerformanceCard data={data} />
        </section>
      )}

      {shown === 'availability' && (
        <section id="qm-availability" role="tabpanel" aria-labelledby="qm-tab-availability">
          <SectionHead id="availability" title="Availability">
            The share of runs that succeeded. A run fails when the database or QueryAPIGate errs - not when a
            call is refused before it runs (bad parameters, a rate limit, no access).
          </SectionHead>
          <AvailabilityCard data={data} long={long} />
        </section>
      )}

      {shown === 'activity' && (
        <section id="qm-activity" role="tabpanel" aria-labelledby="qm-tab-activity">
          <SectionHead id="activity" title="Activity">
            Runs by {data.step}, those that failed on top, and the rows a run returned.
          </SectionHead>
          <ActivityCard data={data}>
            {every && data.versions.length > 1 ? (
              <ShareSub
                title="Runs by version"
                rows={data.versions.map((x) => ({
                  label: `v${x.version}`,
                  value: x.runs.reduce((a, b) => a + b, 0),
                }))}
              />
            ) : null}
          </ActivityCard>
        </section>
      )}

      {shown === 'callers' && (
        <section id="qm-callers" role="tabpanel" aria-labelledby="qm-tab-callers">
          <SectionHead id="callers" title="Callers">
            Who ran it: an API key by name, or a signed-in person as jwt:&lt;subject&gt;. Forgetting a caller
            (Settings → Data protection) erases theirs.
          </SectionHead>
          <DetailNote data={data} />
          <Callers data={data} />
        </section>
      )}

      {shown === 'served' && (
        <section id="qm-served" role="tabpanel" aria-labelledby="qm-tab-served">
          <SectionHead id="served" title="Served by">
            The door each run came through: REST (/q/), MCP, an export, or the data plane.
          </SectionHead>
          <DetailNote data={data} />
          <ServedBy data={data} query={query} />
        </section>
      )}
    </>
  );
}

function ServedBy({ data, query }: { data: QueryMetrics; query: Query }) {
  const live = useLive(5000);
  const snaps = live.data?.snaps;
  const tally = snaps?.length ? snaps[snaps.length - 1]!.byQuery[query.name] : undefined;
  const cached = Boolean(query.versions.some((x) => x.cache_ttl));
  return (
    <div className="qm-card">
      <DoorsTable data={data} />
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
