import { useState } from 'react';

import { useAllQueries, useCan } from '@/app/data';
import { copyText, Empty, Field, Loading, useFeedback } from '@/app/feedback';
import { SideTabs } from '@/components/SideTabs';
import { Time } from '@/components/Time';

import { useQueryMetrics, useQueryActions, type Query, type QueryVersion } from './api';
import { PartIcon } from './partIcon';
import { daysBetween, inDays, lifecycleHeaders } from './queryTabs';

// A query's Lifecycle tab, in sections down the left: its versions - which one is served, which are drafts and which
// came before - retiring it (deprecated, a sunset, a successor), with the headers its callers will get, and who calls
// it, so they can be told first.

type LifecyclePart = 'versions' | 'retire' | 'callers';

const PARTS: { id: LifecyclePart; label: string; d: string }[] = [
  {
    id: 'versions',
    label: 'Versions',
    d: 'M6 3v12M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6M18 9a9 9 0 0 1-9 9',
  },
  { id: 'retire', label: 'Retire', d: 'M12 8v5l3 2M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18' },
  {
    id: 'callers',
    label: 'Who calls it',
    d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8',
  },
];

const STATUS: Record<QueryVersion['status'], string> = {
  published: 'Published',
  draft: 'Draft',
  previous: 'Previous',
};

const today = () => new Date().toISOString().slice(0, 10);

export function LifecycleTab({
  query,
  v,
  etag,
  onVersion,
}: {
  query: Query;
  v: QueryVersion;
  etag: string | null;
  /** Shows a version in the panel - the version switcher's. */
  onVersion: (version: number) => void;
}) {
  const [shown, setShown] = useState<LifecyclePart>('versions');
  return (
    <div className="vtabbed qt-tabbed">
      <SideTabs
        label="Lifecycle sections"
        prefix="lifecycle"
        tabs={PARTS.map((x) => ({
          id: x.id,
          label: x.label,
          icon: <PartIcon d={x.d} />,
          count: x.id === 'versions' ? query.versions.length : undefined,
        }))}
        active={shown}
        onSelect={setShown}
      />
      <section
        className="access-panel"
        id={`lifecycle-${shown}`}
        role="tabpanel"
        aria-labelledby={`lifecycle-tab-${shown}`}
      >
        {shown === 'versions' && <Versions query={query} v={v} onVersion={onVersion} />}
        {shown === 'retire' && <LifecycleForm key={v.version} query={query} v={v} etag={etag} />}
        {shown === 'callers' && <Callers query={query} />}
      </section>
    </div>
  );
}

/** Every version, newest first: its status, when and by whom it was saved, its runs, and what it changes about how it
 * is served - a click shows it in the panel. */
function Versions({
  query,
  v,
  onVersion,
}: {
  query: Query;
  v: QueryVersion;
  onVersion: (version: number) => void;
}) {
  const published = query.versions.find((x) => x.status === 'published');
  const drafts = query.versions.filter((x) => x.status === 'draft').length;
  return (
    <>
      <h4 className="access-h">
        Versions <span className="count">{query.versions.length}</span>
      </h4>
      <p className="qt-note" id="lifecycle-served">
        {published ? (
          <>
            <strong>v{published.version}</strong> is served at <span className="mono">{query.endpoint}</span>
          </>
        ) : (
          'No version is served: callers get 404 until one is published'
        )}
        {drafts ? `; ${drafts} draft${drafts === 1 ? '' : 's'} waiting` : ''}. Any other version still runs
        with <span className="mono">?version=</span>, for the admin key alone when it’s a draft.
      </p>
      <ol className="qt-versions" id="lifecycle-versions">
        {[...query.versions].reverse().map((x) => {
          const marks = [
            x.cache_ttl ? `cached ${x.cache_ttl}s` : null,
            x.rate_limit || x.max_concurrent ? 'limited' : null,
            x.mcp ? 'MCP tool' : null,
            x.deprecated ? (x.sunset ? `sunset ${x.sunset}` : 'deprecated') : null,
          ].filter(Boolean);
          return (
            <li key={x.version} className={x.version === v.version ? 'on' : undefined}>
              <span className={`qt-vdot ${x.status}`} aria-hidden="true" />
              <div className="qt-vmain">
                <div className="qt-vline">
                  <strong className="mono">v{x.version}</strong>
                  <span className={`qt-vstatus ${x.status}`}>{STATUS[x.status]}</span>
                  {marks.map((m) => (
                    <span key={m} className="qt-tag">
                      {m}
                    </span>
                  ))}
                </div>
                <div className="dim qt-vmeta">
                  Saved <Time value={x.created_at} seconds={false} />
                  {x.author ? ` by ${x.author}` : ''} · {(x.run_count ?? 0).toLocaleString()} run
                  {x.run_count === 1 ? '' : 's'}
                  {x.connection_name && x.connection_name !== v.connection_name
                    ? ` · on ${x.connection_name}`
                    : ''}
                </div>
              </div>
              {x.version === v.version ? (
                <span className="dim qt-viewing">Showing</span>
              ) : (
                <button type="button" className="btn ghost sm" onClick={() => onVersion(x.version)}>
                  Show v{x.version}
                </button>
              )}
            </li>
          );
        })}
      </ol>
      <p className="dim qt-text">
        Publish, roll back or unpublish from the buttons at the top; New version starts from the version
        shown.
      </p>
    </>
  );
}

/** Retiring the query: deprecated (every answer says so), a sunset (from then, 410) and its successor - changed in
 * place, kept by a new version. The headers it will answer with, worked out as the form changes, and who called it in
 * the last 7 days - who to tell. */
function LifecycleForm({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  const { showError, toast } = useFeedback();
  const can = useCan();
  const all = useAllQueries();
  const actions = useQueryActions(query.name);
  const now = today();
  const [deprecated, setDeprecated] = useState(Boolean(v.deprecated));
  const [since, setSince] = useState(v.deprecated ?? now);
  const [sunset, setSunset] = useState(v.sunset ?? '');
  const [successor, setSuccessor] = useState(v.successor ?? '');
  const writer = can('queries.write');
  const callers = v.status === 'published' ? (query.lifecycle?.callers ?? []) : [];
  const next = successor.trim();
  const names = (all.data ?? []).map((q) => q.name).filter((n) => n !== query.name);
  const unknown =
    Boolean(next) && !/^(https?:\/\/|\/)/.test(next) && all.data !== undefined && !names.includes(next);
  const save = () =>
    actions.setLifecycle.mutate(
      {
        version: v.version,
        lifecycle: deprecated
          ? { deprecated: since || now, sunset: sunset || null, successor: next || null }
          : { deprecated: null, sunset: null, successor: null },
        etag,
      },
      {
        onSuccess: () => {
          showError('');
          toast(deprecated ? `v${v.version} is deprecated` : `v${v.version} is no longer deprecated`);
        },
        onError: (e) => showError((e as Error).message),
      },
    );
  const headers = deprecated ? lifecycleHeaders(since || now, sunset || null, next || null) : [];
  const headerText = headers.map(([k, value]) => `${k}: ${value}`).join('\n');
  const left = sunset ? daysBetween(now, sunset) : null;
  return (
    <section className="qt-form" aria-label="Retire this query">
      <h3 id="lifecycle-title" className="access-h">
        Retire this query{' '}
        <span className={v.deprecated ? 'qt-state warn' : 'qt-state'}>
          {!v.deprecated
            ? 'Active'
            : v.sunset && v.sunset <= now
              ? `Retired ${v.sunset}`
              : v.sunset
                ? `Deprecated · sunset ${inDays(daysBetween(now, v.sunset))}`
                : 'Deprecated'}
        </span>
      </h3>
      <p className="dim qt-text">
        Deprecated, every answer says so (a Deprecation header), generated clients warn where it’s called and
        its MCP tool says so first. From its sunset it answers 410 Gone, naming its successor. Changes v
        {v.version} in place.
      </p>
      <label className="switch">
        <input
          id="lifecycle-deprecated"
          type="checkbox"
          checked={deprecated}
          disabled={!writer}
          onChange={(e) => setDeprecated(e.target.checked)}
        />
        Deprecated
      </label>
      {deprecated && (
        <>
          <div className="grant-limits">
            <Field id="lifecycle-since" label="Since">
              <input
                id="lifecycle-since"
                type="date"
                value={since}
                disabled={!writer}
                onChange={(e) => setSince(e.target.value)}
              />
            </Field>
            <Field
              id="lifecycle-sunset"
              label="Sunset"
              hint={
                left === null
                  ? 'Stops answering from this day. Blank: no date yet.'
                  : left <= 0
                    ? 'Answers 410 Gone from now on.'
                    : `Stops answering ${inDays(left)}, at 00:00 UTC.`
              }
            >
              <input
                id="lifecycle-sunset"
                type="date"
                min={since}
                value={sunset}
                disabled={!writer}
                onChange={(e) => setSunset(e.target.value)}
              />
            </Field>
            <Field
              id="lifecycle-successor"
              label="Use instead"
              hint={
                unknown
                  ? `No saved query is called “${next}” - yet.`
                  : 'A saved query’s name, a path or a URL.'
              }
            >
              <input
                id="lifecycle-successor"
                value={successor}
                placeholder="e.g. films_v2"
                autoComplete="off"
                spellCheck={false}
                list="lifecycle-successors"
                disabled={!writer}
                onChange={(e) => setSuccessor(e.target.value)}
              />
              <datalist id="lifecycle-successors">
                {names.map((n) => (
                  <option key={n} value={n} />
                ))}
              </datalist>
            </Field>
          </div>
          <div className="qt-headers">
            <div className="qt-head">
              <span className="dim">Every answer will carry</span>
              <span className="spacer" />
              <button type="button" className="btn ghost sm" onClick={() => copyText(headerText, toast)}>
                Copy
              </button>
            </div>
            <pre className="curlbox" id="lifecycle-headers" aria-label="Response headers">
              {headerText}
            </pre>
          </div>
        </>
      )}
      {v.deprecated && v.status === 'published' && (
        <p className="hint" id="lifecycle-callers">
          {callers.length
            ? `Called in the last 7 days by: ${callers.join(', ')} — tell them before the sunset.`
            : 'Nobody called it in the last 7 days.'}
        </p>
      )}
      <div className="qt-actions">
        <button
          type="button"
          id="lifecycle-save"
          className="btn primary"
          hidden={!writer}
          disabled={actions.setLifecycle.isPending}
          onClick={save}
        >
          Save
        </button>
      </div>
    </section>
  );
}

/** Who called the query, every version - the 20 with the most runs over 7 or 30 days: who to tell before it goes. */
function Callers({ query }: { query: Query }) {
  const [span, setSpan] = useState<'7d' | '30d'>('7d');
  const metrics = useQueryMetrics(query.name, undefined, { window: span });
  return (
    <>
      <div className="qt-head">
        <h4 className="access-h">
          Who calls it{' '}
          {metrics.data ? (
            <span className="count">{metrics.data.callers.length + metrics.data.other_callers.callers}</span>
          ) : null}
        </h4>
        <span className="spacer" />
        <div className="seg" role="group" aria-label="Window">
          {(['7d', '30d'] as const).map((w) => (
            <button
              key={w}
              type="button"
              className={span === w ? 'on' : undefined}
              aria-pressed={span === w}
              onClick={() => setSpan(w)}
            >
              {w === '7d' ? '7 days' : '30 days'}
            </button>
          ))}
        </div>
      </div>
      <p className="dim qt-text">
        Before deprecating it, tell these callers what to use instead; after, the ones still here are who to
        remind before the sunset.
      </p>
      {metrics.isPending ? (
        <Loading />
      ) : metrics.isError ? (
        <Empty title="Couldn’t load its callers">{metrics.error.message}</Empty>
      ) : metrics.data.callers.length ? (
        <div style={{ overflowX: 'auto' }}>
          <table className="grid" id="lifecycle-who">
            <thead>
              <tr>
                <th>Caller</th>
                <th className="num">Runs</th>
                <th className="num">Errors</th>
                <th>Last run</th>
              </tr>
            </thead>
            <tbody>
              {metrics.data.callers.map((c) => (
                <tr key={c.caller ?? '-'}>
                  <td className="mono">{c.caller ?? <span className="dim">no caller (open access)</span>}</td>
                  <td className="num mono">{c.runs.toLocaleString()}</td>
                  <td className="num mono">
                    {c.errors ? c.errors.toLocaleString() : <span className="dim">0</span>}
                  </td>
                  <td className="mono dim">
                    <Time value={c.last_run_at} fallback="—" seconds={false} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {metrics.data.other_callers.callers ? (
            <p className="dim qt-text">
              And {metrics.data.other_callers.callers} more, with{' '}
              {metrics.data.other_callers.runs.toLocaleString()} runs.
            </p>
          ) : null}
        </div>
      ) : (
        <Empty>Nobody called it in the last {span === '7d' ? '7' : '30'} days.</Empty>
      )}
    </>
  );
}
