import { useState } from 'react';
import { Link } from 'react-router';

import type { ApiKeyEntry, RoleEntry } from '@/app/data';
import { useCan, useSettings } from '@/app/data';
import { Empty, Field, Loading, useFeedback } from '@/app/feedback';
import { useLive } from '@/app/live';
import { SideTabs } from '@/components/SideTabs';
import { StatTile } from '@/components/StatTile';
import { useAccessDrawers } from '@/features/access/forms';
import { NO_CALLS } from '@/lib/live';

import { useQueryActions, useQueryMetrics, type Query, type QueryVersion } from './api';
import { PartIcon } from './partIcon';
import { parseRate, rateWords, RATE_UNITS } from './queryTabs';
import { ReachDot, type Reach } from './reach';

// A query's Limits tab, in sections down the left: the query's own limits, for every caller (changed in place); the
// limits of each key and role that reaches it, which a call must pass as well; and its traffic beside its limits - the
// busiest hour of the last 7 days and the calls a limit refused.

type LimitsPart = 'query' | 'callers' | 'traffic';

const PARTS: { id: LimitsPart; label: string; d: string }[] = [
  { id: 'query', label: 'This query', d: 'M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7zM9 12l2 2 4-4' },
  {
    id: 'callers',
    label: 'Per caller',
    d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8',
  },
  { id: 'traffic', label: 'Traffic', d: 'M3 12h4l3-8 4 16 3-8h4' },
];

const RATE_PRESETS = ['10/second', '100/minute', '1000/hour'];

export function LimitsTab({
  query,
  v,
  etag,
  reach,
  keys,
  roles,
}: {
  query: Query;
  v: QueryVersion;
  etag: string | null;
  reach: Reach;
  keys: Record<string, ApiKeyEntry>;
  roles: Record<string, RoleEntry>;
}) {
  const [shown, setShown] = useState<LimitsPart>('query');
  const callers = reach.keys.length + reach.roles.length;
  return (
    <div className="vtabbed qt-tabbed">
      <SideTabs
        label="Limits sections"
        prefix="limits"
        tabs={PARTS.map((x) => ({
          id: x.id,
          label: x.label,
          icon: <PartIcon d={x.d} />,
          count: x.id === 'callers' ? callers : undefined,
        }))}
        active={shown}
        onSelect={setShown}
      />
      <section
        className="access-panel"
        id={`limits-${shown}`}
        role="tabpanel"
        aria-labelledby={`limits-tab-${shown}`}
      >
        {shown === 'query' && <LimitsForm key={v.version} query={query} v={v} etag={etag} />}
        {shown === 'callers' && <CallerLimits reach={reach} keys={keys} roles={roles} />}
        {shown === 'traffic' && <Traffic query={query} v={v} />}
      </section>
    </div>
  );
}

/** The query's own limits, for every caller - administrators too: runs at once, and a rate limit with its burst.
 * They protect the database behind the query whoever calls; a cached answer never counts. Changed in place. */
function LimitsForm({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  const { showError, toast } = useFeedback();
  const can = useCan();
  const actions = useQueryActions(query.name);
  const [maxConcurrent, setMaxConcurrent] = useState(v.max_concurrent?.toString() ?? '');
  const [rateLimit, setRateLimit] = useState(v.rate_limit ?? '');
  const [burst, setBurst] = useState(v.rate_limit_burst?.toString() ?? '');
  const writer = can('queries.write');
  const num = (text: string) => (text.trim() ? Number(text) : null);
  const rate = rateLimit.trim() ? parseRate(rateLimit) : null;
  const badRate = Boolean(rateLimit.trim()) && !rate;
  const burstN = num(burst);
  const badBurst =
    rate !== null && burstN !== null && (!Number.isInteger(burstN) || burstN < 1 || burstN > rate.count);
  const changed =
    num(maxConcurrent) !== (v.max_concurrent ?? null) ||
    (rateLimit.trim() || null) !== (v.rate_limit ?? null) ||
    (rateLimit.trim() ? burstN : null) !== (v.rate_limit_burst ?? null);
  const save = () =>
    actions.setLimits.mutate(
      {
        version: v.version,
        limits: {
          max_concurrent: num(maxConcurrent),
          rate_limit: rateLimit.trim() || null,
          rate_limit_burst: rateLimit.trim() ? burstN : null,
        },
        etag,
      },
      {
        onSuccess: () => {
          showError('');
          toast(`Limits saved for v${v.version}`);
        },
        onError: (e) => showError((e as Error).message),
      },
    );
  const reading = [
    rate &&
      `at most ${rate.count.toLocaleString()} runs a ${rate.unit} (${rateWords(rate.perSecond)})` +
        (burstN && !badBurst ? `, ${burstN} of them back to back` : ''),
    num(maxConcurrent) && `${num(maxConcurrent)} running at once`,
  ].filter(Boolean);
  return (
    <section className="qt-form" aria-label="Limits, for every caller">
      <h4 className="access-h" id="limits-title">
        Limits, for every caller{' '}
        <span className={v.rate_limit || v.max_concurrent ? 'qt-state on' : 'qt-state'}>
          {v.rate_limit || v.max_concurrent ? 'Limited' : 'No limits of its own'}
        </span>
      </h4>
      <p className="dim qt-text">
        Protect the database behind this query, whoever calls it — administrators too. A cached answer never
        counts. Over a limit, a call gets 429 with a Retry-After header. Blank: no limit of its own. Each
        version has its own: these are v{v.version}’s.
      </p>
      <div className="grant-limits">
        <Field id="limit-concurrent" label="Runs at once" hint="Across every caller and instance.">
          <input
            id="limit-concurrent"
            type="number"
            min={1}
            max={1000}
            step={1}
            value={maxConcurrent}
            disabled={!writer}
            onChange={(e) => setMaxConcurrent(e.target.value)}
          />
        </Field>
        <Field
          id="limit-rate"
          label="Rate limit"
          hint={
            badRate
              ? 'A number, a slash and second, minute, hour or day: "100/minute".'
              : 'Runs across every caller, e.g. "100/minute".'
          }
        >
          <input
            id="limit-rate"
            value={rateLimit}
            placeholder="e.g. 100/minute"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={badRate || undefined}
            disabled={!writer}
            onChange={(e) => setRateLimit(e.target.value)}
          />
        </Field>
        <Field
          id="limit-burst"
          label="Burst"
          hint={
            badBurst
              ? `A whole number from 1 to ${rate?.count ?? ''}.`
              : 'Runs back to back within the rate limit. Blank: the whole limit.'
          }
        >
          <input
            id="limit-burst"
            type="number"
            min={1}
            step={1}
            value={burst}
            disabled={!writer || !rateLimit.trim()}
            aria-invalid={badBurst || undefined}
            placeholder={rateLimit.trim() ? 'whole limit' : 'needs a rate limit'}
            onChange={(e) => setBurst(e.target.value)}
          />
        </Field>
      </div>
      <div className="qt-presets" role="group" aria-label="Rate limit presets">
        {RATE_PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            className={rateLimit.trim() === p ? 'qt-chip on' : 'qt-chip'}
            aria-pressed={rateLimit.trim() === p}
            disabled={!writer}
            onClick={() => setRateLimit(p)}
          >
            {p}
          </button>
        ))}
      </div>
      <p className="qt-note" id="limits-reading">
        {reading.length
          ? `Every caller together: ${reading.join('; ')}.`
          : 'No limits of its own: only its callers’ apply.'}
      </p>
      <div className="qt-actions">
        <button
          type="button"
          id="limits-save"
          className="btn primary"
          hidden={!writer}
          disabled={actions.setLimits.isPending || badRate || badBurst || !changed}
          onClick={save}
        >
          Save limits
        </button>
        {writer && changed && <span className="dim">Not saved yet</span>}
      </div>
    </section>
  );
}

/** The limits of each key and role that reaches the query - a call has to pass its caller's as well as the query's. A
 * key made from a role has the role's copied in; a role's apply to the people signed in with it. */
function CallerLimits({
  reach,
  keys,
  roles,
}: {
  reach: Reach;
  keys: Record<string, ApiKeyEntry>;
  roles: Record<string, RoleEntry>;
}) {
  const drawers = useAccessDrawers();
  const can = useCan();
  const settings = useSettings();
  const serverValue = settings.data
    ?.flatMap((s) => s.rows)
    .find((r) => r.env === 'QUERYAPIGATE_RATE_LIMIT')?.value;
  // "off" (or nothing) when the server sets no rate limit of its own for keys without one
  const serverRate = serverValue && parseRate(serverValue) ? serverValue : null;
  const rows = [
    ...reach.keys.map((k) => ({
      kind: 'key' as const,
      reacher: k,
      entry: keys[k.name] as Partial<RoleEntry> | undefined,
    })),
    ...reach.roles.map((r) => ({
      kind: 'role' as const,
      reacher: r,
      entry: roles[r.name] as Partial<RoleEntry> | undefined,
    })),
  ];
  const cell = (value: string | number | null | undefined, unit = '') =>
    value === null || value === undefined ? <span className="dim">—</span> : `${value}${unit}`;
  return (
    <>
      <h4 className="access-h">
        Per caller <span className="count">{rows.length}</span>
      </h4>
      <p className="dim qt-text">
        A call has to pass its caller’s limits as well as the query’s own. A key made from a role has the
        role’s copied in; a role’s apply to the people who sign in with it.
        {serverRate ? (
          <>
            {' '}
            A key without a rate limit has the server’s: <span className="mono">{serverRate}</span>.
          </>
        ) : serverValue !== undefined ? (
          ' The server sets no rate limit for keys without one.'
        ) : null}
      </p>
      {rows.length ? (
        <div style={{ overflowX: 'auto' }}>
          <table className="grid" id="caller-limits">
            <thead>
              <tr>
                {['Caller', 'Reach', 'Rate limit', 'Burst', 'At once', 'Timeout', 'Rows', ''].map((t, i) => (
                  <th key={i} className={i >= 3 && i <= 6 ? 'num' : undefined}>
                    {t}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ kind, reacher, entry }) => (
                <tr key={`${kind}:${reacher.name}`} data-name={reacher.name}>
                  <td>
                    <span className="name">{reacher.name}</span> <span className="qt-tag">{kind}</span>
                  </td>
                  <td>
                    <ReachDot via={reacher.via} role={kind === 'role'} />
                  </td>
                  <td className="mono">
                    {entry?.rate_limit || (
                      <span className="dim">{kind === 'key' && serverRate ? 'server’s' : '—'}</span>
                    )}
                  </td>
                  <td className="num mono">{cell(entry?.rate_limit_burst)}</td>
                  <td className="num mono">{cell(entry?.max_concurrent)}</td>
                  <td className="num mono">{cell(entry?.query_timeout, ' s')}</td>
                  <td className="num mono">{cell(entry?.max_rows?.toLocaleString())}</td>
                  <td>
                    <button
                      type="button"
                      className="btn ghost sm"
                      hidden={!can('access.write')}
                      onClick={() =>
                        kind === 'key' ? drawers.editKey(reacher.name) : drawers.editRole(reacher.name)
                      }
                    >
                      Edit
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty>No API key or role reaches this query yet - only administrators can run it.</Empty>
      )}
    </>
  );
}

/** Its runs beside its limits: the busiest hour of the last 7 days (this version's), what share of the rate limit
 * that is, and the calls a limit refused - this instance's, since it started. */
function Traffic({ query, v }: { query: Query; v: QueryVersion }) {
  const metrics = useQueryMetrics(query.name, v.version, { window: '7d' });
  const live = useLive(5000);
  const snaps = live.data?.snaps ?? [];
  const refused = snaps.length ? (snaps[snaps.length - 1]!.byQuery[query.name] ?? NO_CALLS).limited : null;
  if (metrics.isPending) return <Loading />;
  if (metrics.isError) return <Empty title="Couldn’t load its runs">{metrics.error.message}</Empty>;
  const data = metrics.data;
  const busiest = data.series.reduce<(typeof data.series)[number] | null>(
    (top, slot) => (slot.runs > (top?.runs ?? 0) ? slot : top),
    null,
  );
  const rate = v.rate_limit ? parseRate(v.rate_limit) : null;
  const perHour = rate ? rate.perSecond * RATE_UNITS.hour : null;
  const used = busiest && perHour ? busiest.runs / perHour : null;
  const state = used === null ? '' : used >= 1 ? 'throttled' : used >= 0.8 ? 'near' : '';
  return (
    <>
      <h4 className="access-h">Traffic, the last 7 days</h4>
      <div className="stat-tiles" id="limits-traffic">
        <StatTile label="Runs" value={data.summary.runs.toLocaleString()} sub={`v${v.version}, 7 days`} />
        <StatTile
          label="Busiest hour"
          value={busiest ? busiest.runs.toLocaleString() : '—'}
          sub={busiest ? `runs, from ${busiest.at.slice(0, 16)}` : 'no runs'}
        />
        <StatTile
          label="Refused by a limit"
          value={refused === null ? '—' : refused.toLocaleString()}
          warn={Boolean(refused)}
          live={refused !== null}
          sub={refused === null ? 'needs /metrics' : 'this instance, since it started'}
        />
        <StatTile
          label="At p95"
          value={data.summary.p95 === null ? '—' : Math.round(data.summary.p95)}
          unit="ms"
        />
      </div>
      {rate && perHour ? (
        <ul className="limit-list" id="limits-usage">
          <li>
            <div className="limit-head">
              <span>
                Busiest hour against the rate limit, <span className="mono">{v.rate_limit}</span>
              </span>
              <span className="mono">{used === null ? '—' : `${Math.round(used * 100)}%`}</span>
            </div>
            <span className="limit-bar">
              <span
                className={'fill ' + state}
                style={{ width: `${Math.min(100, Math.round((used ?? 0) * 100))}%` }}
              />
            </span>
            <span className="dim qt-text">
              An hour holds {Math.round(perHour).toLocaleString()} runs at this limit; spread evenly, the
              busiest hour would have used {used === null ? 'none' : `${Math.round(used * 100)}%`} of it.
              Bursts within the hour can still be refused.
            </span>
          </li>
        </ul>
      ) : (
        <p className="qt-note">
          No rate limit of its own: nothing stops a burst of calls reaching its database but its callers’
          limits. Set one under This query.
        </p>
      )}
      <p className="dim qt-text">
        Runs by the hour and each caller’s share are on the Metrics tab; every key’s limits on{' '}
        <Link to="/api-keys">API Keys</Link>.
      </p>
    </>
  );
}
