import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';

import { api, unwrapEmpty } from '@/api/client';
import { useCan, useSettings } from '@/app/data';
import { Empty, Field, Loading, useFeedback } from '@/app/feedback';
import { useLive } from '@/app/live';
import { SideTabs } from '@/components/SideTabs';
import { StatTile } from '@/components/StatTile';
import { Time } from '@/components/Time';
import { useCacheEntries } from '@/features/caching/api';
import { EntryBody } from '@/features/caching/CachingPage';
import { writes } from '@/features/integrations/callSnippet';
import { hitShare, NO_CALLS } from '@/lib/live';

import { useQueryActions, type Query, type QueryVersion } from './api';
import { PartIcon } from './partIcon';
import { duration, size } from './queryTabs';

// A query's Cache tab, in sections down the left as SQL, Metrics and Access have: the version's cache_ttl and what it
// means, how often the cache answers (live, from /metrics), what it holds for the query now - each entry viewable and
// evictable - and where the server keeps it.

type CachePart = 'settings' | 'hits' | 'entries' | 'store';

const PARTS: { id: CachePart; label: string; d: string }[] = [
  { id: 'settings', label: 'Settings', d: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M14 4v4M8 10v4M16 16v4' },
  { id: 'hits', label: 'Hit rate', d: 'M3 20h18M6 16v-4M11 16V8M16 16v-6M21 4l-5 4-4-2-6 5' },
  {
    id: 'entries',
    label: 'Cached now',
    d: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6',
  },
  { id: 'store', label: 'Where it’s kept', d: 'M3 5h18v6H3zM3 13h18v6H3zM7 8h.01M7 16h.01' },
];

/** TTLs a click away. */
const PRESETS = [30, 60, 300, 900, 3600];

export function CacheTab({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  const [shown, setShown] = useState<CachePart>('settings');
  const can = useCan();
  const entries = useCacheEntries(can('cache.read'));
  const mine = (entries.data ?? []).filter((e) => e.meta?.name === query.name);
  return (
    <div className="vtabbed qt-tabbed">
      <SideTabs
        label="Cache sections"
        prefix="cache"
        tabs={PARTS.map((x) => ({
          id: x.id,
          label: x.label,
          icon: <PartIcon d={x.d} />,
          count: x.id === 'entries' && entries.data ? mine.length : undefined,
        }))}
        active={shown}
        onSelect={setShown}
      />
      <section
        className="access-panel"
        id={`cache-${shown}`}
        role="tabpanel"
        aria-labelledby={`cache-tab-${shown}`}
      >
        {shown === 'settings' && <CacheSettings query={query} v={v} etag={etag} />}
        {shown === 'hits' && <CacheHits query={query} v={v} />}
        {shown === 'entries' && <CacheEntries query={query} />}
        {shown === 'store' && (
          <>
            <h4 className="access-h">Where it’s kept</h4>
            <CacheStore />
            <p className="dim qt-text">
              A cached response is kept per version, connection, parameter values, format and page - so each
              different call has its own entry.
            </p>
          </>
        )}
      </section>
    </div>
  );
}

function CacheSettings({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  const { showError, toast } = useFeedback();
  const can = useCan();
  const actions = useQueryActions(query.name);
  const [enabled, setEnabled] = useState(Boolean(v.cache_ttl));
  const [ttl, setTtl] = useState(String(v.cache_ttl || 60));
  const seconds = Number(ttl);
  const valid = Number.isInteger(seconds) && seconds >= 1;
  const changed = enabled ? !v.cache_ttl || seconds !== v.cache_ttl : Boolean(v.cache_ttl);
  const writer = can('queries.write');
  const writing = v.query_type === 'sql' && writes(v.sql ?? '');
  const save = () => {
    if (enabled && !valid) {
      showError('TTL must be a whole number of seconds, at least 1.');
      return;
    }
    const value = enabled ? seconds : 0;
    actions.setCacheTtl.mutate(
      { version: v.version, ttl: value || null, etag },
      {
        onSuccess: () => {
          showError('');
          toast(
            value ? `Caching enabled for v${v.version} (${value}s)` : `Caching disabled for v${v.version}`,
          );
        },
        onError: (e) => showError((e as Error).message),
      },
    );
  };
  return (
    <div className="qt-form">
      <h4 className="access-h">
        Response cache{' '}
        <span className={v.cache_ttl ? 'qt-state on' : 'qt-state'}>
          {v.cache_ttl ? `On · ${duration(v.cache_ttl)}` : 'Off'}
        </span>
      </h4>
      <p className="dim qt-text">
        A cached response is served again, without running the query, until its TTL runs out; the next call
        then runs the query for real and keeps the new answer. Each version has its own setting: this is v
        {v.version}’s.
      </p>
      {writing && (
        <p className="qt-note warn" id="cache-writes">
          This version writes to its database, so it is never cached, whatever is set here.
        </p>
      )}
      <label className="switch">
        <input
          id="cache-on"
          type="checkbox"
          checked={enabled}
          disabled={!writer}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        Cache this version’s responses
        <span className="hint">
          — only takes effect for read-only SQL; a query that writes is never cached.
        </span>
      </label>
      {enabled && (
        <>
          <div className="qt-presets" role="group" aria-label="TTL presets">
            {PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                className={seconds === p ? 'qt-chip on' : 'qt-chip'}
                aria-pressed={seconds === p}
                disabled={!writer}
                onClick={() => setTtl(String(p))}
              >
                {duration(p)}
              </button>
            ))}
          </div>
          <div className="qt-narrow">
            <Field
              id="cache-ttl"
              label="TTL (seconds)"
              hint={
                valid
                  ? `A response is reused for ${duration(seconds)} after the run that made it.`
                  : 'A whole number of seconds, at least 1.'
              }
            >
              <input
                id="cache-ttl"
                type="number"
                min="1"
                step="1"
                value={ttl}
                disabled={!writer}
                onChange={(e) => setTtl(e.target.value)}
              />
            </Field>
          </div>
        </>
      )}
      <div className="qt-actions">
        <button
          type="button"
          id="cache-save"
          className="btn primary"
          hidden={!writer}
          disabled={actions.setCacheTtl.isPending || !changed || (enabled && !valid)}
          onClick={save}
        >
          Save
        </button>
        {writer && changed && <span className="dim">Not saved yet</span>}
      </div>
    </div>
  );
}

/** How often the cache answers this query: this instance's counts since it started, and over the last few minutes -
 * from /metrics (queryapigate_saved_query_calls_total's cache label), every version together. */
function CacheHits({ query, v }: { query: Query; v: QueryVersion }) {
  const live = useLive(5000);
  if (live.isPending && live.fetchStatus !== 'idle') return <Loading />;
  const snaps = live.data?.snaps ?? [];
  const last = snaps[snaps.length - 1];
  if (!last)
    return (
      <>
        <h4 className="access-h">Hit rate</h4>
        <Empty>Hit counts come from the server’s /metrics, which this role can’t read.</Empty>
      </>
    );
  const now = last.byQuery[query.name] ?? NO_CALLS;
  const first = snaps[0]!;
  const before = first.started === last.started ? (first.byQuery[query.name] ?? NO_CALLS) : NO_CALLS;
  const recent = { hits: now.hits - before.hits, misses: now.misses - before.misses };
  const share = hitShare(now);
  const recentShare = hitShare({ ...NO_CALLS, ...recent });
  const pct = (x: number | null) => (x === null ? '—' : `${Math.round(x * 100)}%`);
  const minutes = Math.max(1, Math.round((last.at - first.at) / 60_000));
  return (
    <>
      <h4 className="access-h">
        Hit rate <span className="live-dot" title="Live: read every 5 seconds" />
      </h4>
      {!v.cache_ttl && (
        <p className="qt-note" id="cache-off-note">
          Caching is off for v{v.version}: every call runs the query. Turn it on in Settings.
        </p>
      )}
      <div className="stat-tiles" id="cache-hits">
        <StatTile
          label="Hit share"
          value={pct(share)}
          title="Calls the cache answered, of those that went through it"
        />
        <StatTile label="Hits" value={now.hits.toLocaleString()} sub="answered from the cache" />
        <StatTile label="Misses" value={now.misses.toLocaleString()} sub="ran the query, then kept" />
        <StatTile
          label={`Last ${minutes} min`}
          value={pct(recentShare)}
          sub={`${recent.hits.toLocaleString()} hits · ${recent.misses.toLocaleString()} misses`}
        />
      </div>
      <p className="dim qt-text">
        This instance’s counts, every version together, since it started
        {live.data?.started ? (
          <>
            {' '}
            (<Time value={new Date(live.data.started).toISOString()} seconds={false} />)
          </>
        ) : null}
        . A call that isn’t cached - caching off, or a query that writes - counts as neither.
      </p>
    </>
  );
}

/** What the cache holds for this query now, soonest to expire first: each entry's version, format, size and time
 * left - viewable as a caller receives it, and evictable, one or all. */
function CacheEntries({ query }: { query: Query }) {
  const can = useCan();
  const client = useQueryClient();
  const { openDrawer, showError, toast } = useFeedback();
  const entries = useCacheEntries(can('cache.read'));
  if (!can('cache.read'))
    return (
      <>
        <h4 className="access-h">Cached now</h4>
        <Empty>Reading the cache needs the cache.read capability.</Empty>
      </>
    );
  if (entries.isPending) return <Loading />;
  if (entries.isError) return <Empty title="Couldn’t read the cache">{entries.error.message}</Empty>;
  const mine = entries.data.filter((e) => e.meta?.name === query.name);
  const reload = () => void client.invalidateQueries({ queryKey: ['cache', 'entries'] });
  const evict = async (keys: string[]) => {
    try {
      for (const key of keys)
        unwrapEmpty(await api.DELETE('/api/v1/cache/entries/{key}', { params: { path: { key } } }));
      toast(keys.length === 1 ? 'Entry evicted' : `${keys.length} entries evicted`);
    } catch (error) {
      showError((error as Error).message);
    }
    reload();
  };
  const writer = can('cache.write');
  return (
    <>
      <div className="qt-head">
        <h4 className="access-h">
          Cached now <span className="count">{mine.length}</span>
        </h4>
        <span className="spacer" />
        <button type="button" className="btn sm ghost" onClick={reload}>
          Refresh
        </button>
        <button
          type="button"
          className="btn sm"
          hidden={!writer}
          disabled={!mine.length}
          onClick={() => {
            if (window.confirm(`Evict all ${mine.length} of ${query.name}’s cached responses?`))
              void evict(mine.map((e) => e.key));
          }}
        >
          Evict all
        </button>
      </div>
      {mine.length ? (
        <div style={{ overflowX: 'auto' }}>
          <table className="grid" id="cache-entries">
            <thead>
              <tr>
                {['Version', 'Format', 'Page', 'Size', 'Expires in', ''].map((t, i) => (
                  <th key={i} className={i === 3 || i === 4 ? 'num' : undefined}>
                    {t}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {mine.map((e) => (
                <tr key={e.key}>
                  <td className="mono">{e.meta?.version !== undefined ? `v${e.meta.version}` : '—'}</td>
                  <td className="mono">{e.meta?.format || 'json'}</td>
                  <td className="mono">{typeof e.meta?.page === 'number' ? String(e.meta.page) : '—'}</td>
                  <td className="num mono">{size(e.size_bytes)}</td>
                  <td className="num mono">{duration(Math.max(0, Math.round(e.ttl_remaining_s)))}</td>
                  <td className="qt-row-actions">
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() =>
                        openDrawer({
                          title: query.name,
                          kicker: `Cached v${e.meta?.version ?? '?'} · ${e.meta?.format || 'json'}`,
                          content: <EntryBody entry={e} />,
                        })
                      }
                    >
                      View
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm"
                      hidden={!writer}
                      onClick={() => void evict([e.key])}
                    >
                      Evict
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty>Nothing cached for {query.name} right now.</Empty>
      )}
      <p className="dim qt-text">
        Every query’s cached responses are on <Link to="/caching">Caching</Link>.
      </p>
    </>
  );
}

/** Where cached responses are kept: one place for the whole server, QUERYAPIGATE_REDIS_URL's (Settings' Cache backend
 * row: "in-process", "Valkey 8.1.12 (redis://...)" or "... - not reachable now"). Nothing for a role that can't read
 * the server's settings. */
function CacheStore() {
  const can = useCan();
  const settings = useSettings();
  const row = settings.data?.flatMap((s) => s.rows).find((r) => r.env === 'QUERYAPIGATE_REDIS_URL');
  if (!row) return null;
  const setUp = can('settings.read') && (
    <Link className="btn-text" to="/integrations/data/cache">
      {row.source === 'default' ? 'Set up a cache server' : 'Cache servers'}
    </Link>
  );
  if (row.source === 'default')
    return (
      <p className="dim" id="cache-store">
        Cached responses are kept in this process&rsquo;s memory: a restart empties it, and each instance
        keeps its own. To keep them in Redis, Valkey, Dragonfly or Garnet for every instance: {setUp}.
      </p>
    );
  const unreachable = row.value.endsWith(' - not reachable now');
  return (
    <p className="dim" id="cache-store">
      Cached responses are kept in <strong>{row.value.replace(/ - not reachable now$/, '')}</strong>, shared
      by every instance and kept through a restart.{' '}
      {unreachable && 'It isn’t reachable now: until it is, every call runs the query. '}
      {setUp}
    </p>
  );
}
