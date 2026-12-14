import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Fragment, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';

import { api, unwrap } from '@/api/client';
import { useMe } from '@/app/data';
import { Loading, useFeedback } from '@/app/feedback';
import { PageTitle } from '@/components/PageTitle';
import { StatTile } from '@/components/StatTile';
import { Time } from '@/components/Time';

import { useInstant, useNow } from './approvalsModel';
import {
  AREAS,
  areaOf,
  dayLabel,
  fields,
  targetLink,
  toCsv,
  tone,
  VIA,
  windowOf,
  WINDOWS,
  type Area,
  type Entry,
} from './auditModel';

// Every administrative change (GET /api/v1/audit), newest first, grouped by day. Over a window, narrowed by area,
// action, actor, how they signed in, one target and text - all kept in the URL (?q= is what an administrator's "All in
// the audit log" opens). Tiles count what an auditor looks for first; for a server-wide role, a strip says whether the
// hash chain (ADR 0012) is intact and where the log is streamed. An entry opens to each field before and after, its
// place in the chain, and links to everything on its target or by its actor. Export writes what is shown, as JSON or
// CSV.

const n = (value: number) => value.toLocaleString();
const plural = (count: number, one: string, many = one + 's') => `${n(count)} ${count === 1 ? one : many}`;

function download(text: string, name: string, type: string) {
  const blob = new Blob([text], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 0);
}

/** A change in a line or three: `field: from → to` for an update, `field: value` for a snapshot. */
function Summary({ changes }: { changes: unknown }) {
  const { shown, empty, kind } = fields(changes);
  if (!shown.length) return <span className="dim">{kind === 'none' ? '—' : 'no other fields set'}</span>;
  const first = shown.slice(0, 3);
  return (
    <div className="audit-summary">
      {first.map((f) => (
        <div key={f.name} className="mono">
          {f.value === undefined ? `${f.name}: ${f.from} → ${f.to}` : `${f.name}: ${f.value}`}
        </div>
      ))}
      {shown.length > first.length || empty ? (
        <div className="dim">
          {shown.length > first.length ? `+${shown.length - first.length} more` : ''}
          {shown.length > first.length && empty ? ' · ' : ''}
          {empty ? `${empty} empty` : ''}
        </div>
      ) : null}
    </div>
  );
}

/** An entry opened: every field, before and after; its place in the chain; where to go from it. */
function Detail({ entry, onNarrow }: { entry: Entry; onNarrow: (changes: Record<string, string>) => void }) {
  const [raw, setRaw] = useState(false);
  const { shown, empty, kind } = fields(entry.changes);
  const via = entry.via ? VIA[entry.via] : undefined;
  return (
    <div className="audit-detail">
      <div className="audit-detail-main">
        {kind === 'none' ? (
          <p className="dim">No fields recorded with this action.</p>
        ) : (
          <table className="grid audit-fields">
            <thead>
              <tr>
                <th>Field</th>
                {kind === 'diff' ? (
                  <>
                    <th>Before</th>
                    <th>After</th>
                  </>
                ) : (
                  <th>{/^delete|^remove/.test(entry.action) ? 'As it was' : 'Value'}</th>
                )}
              </tr>
            </thead>
            <tbody>
              {shown.map((f) => (
                <tr key={f.name}>
                  <td className="mono">{f.name}</td>
                  {kind === 'diff' ? (
                    f.value === undefined ? (
                      <>
                        <td className="mono audit-from">{f.from}</td>
                        <td className="mono audit-to">{f.to}</td>
                      </>
                    ) : (
                      <td className="mono" colSpan={2}>
                        {f.value}
                      </td>
                    )
                  ) : (
                    <td className="mono">{f.value}</td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {empty ? <p className="hint">{plural(empty, 'empty field')} not shown.</p> : null}
        {raw ? <pre className="audit-raw">{JSON.stringify(entry, null, 2)}</pre> : null}
      </div>
      <dl className="audit-meta">
        <div>
          <dt>When</dt>
          <dd className="mono">
            <Time value={entry.timestamp} />
          </dd>
        </div>
        <div>
          <dt>Who</dt>
          <dd>
            <span className="mono">{entry.actor || '-'}</span>
            {via ? <span className="dim"> · {via.label}</span> : null}
            {via?.warn ? <div className="audit-warn">⚠ {via.warn}</div> : null}
          </dd>
        </div>
        {entry.workspace !== undefined ? (
          <div>
            <dt>Workspace</dt>
            <dd>{entry.workspace ?? <span className="dim">the server’s own</span>}</dd>
          </div>
        ) : null}
        {entry.seq ? (
          <div>
            <dt>In the hash chain</dt>
            <dd>
              <span className="mono">#{entry.seq}</span>
              {entry.hash ? (
                <div className="mono dim audit-hash" title={entry.hash}>
                  {entry.hash.slice(0, 26)}…
                </div>
              ) : null}
            </dd>
          </div>
        ) : null}
        <div className="audit-actions">
          {entry.target ? (
            <button type="button" className="btn sm" onClick={() => onNarrow({ target: entry.target! })}>
              Everything on {entry.target}
            </button>
          ) : null}
          {entry.actor ? (
            <button type="button" className="btn sm" onClick={() => onNarrow({ actor: entry.actor! })}>
              Everything by {entry.actor}
            </button>
          ) : null}
          <button type="button" className="btn sm ghost" aria-pressed={raw} onClick={() => setRaw(!raw)}>
            {raw ? 'Hide JSON' : 'JSON'}
          </button>
        </div>
      </dl>
    </div>
  );
}

/** For a server-wide role: whether the hash chain is intact, and where the log is streamed. */
function Integrity() {
  const verify = useQuery({
    queryKey: ['audit', 'verify'],
    queryFn: async () => unwrap(await api.GET('/api/v1/audit/verify')),
    retry: false,
  });
  const delivery = useQuery({
    queryKey: ['audit', 'delivery'],
    queryFn: async () => unwrap(await api.GET('/api/v1/audit/delivery')).items,
    retry: false,
  });
  const v = verify.data;
  let chain: ReactNode;
  if (verify.isPending) chain = <span className="dim">Checking the hash chain…</span>;
  else if (verify.isError)
    chain = <span className="dim">Couldn’t check the hash chain: {verify.error.message}</span>;
  else if (v && v.intact)
    chain = (
      <>
        <strong>Hash chain intact</strong>
        <span className="dim">
          {' '}
          · {plural(v.checked ?? v.entries ?? 0, 'entry', 'entries')} checked
          {v.first_seq ? `, #${v.first_seq}–#${v.last_seq}` : ''} ·{' '}
          {v.keyed
            ? 'signed with QUERYAPIGATE_AUDIT_KEY'
            : 'not signed - set QUERYAPIGATE_AUDIT_KEY to sign it'}
          {v.unchecked_without_key
            ? ` · ${n(v.unchecked_without_key)} signed entries not checked: no key set`
            : ''}
        </span>
      </>
    );
  else
    chain = (
      <>
        <strong>Hash chain broken</strong>
        {v?.break ? (
          <span>
            {' '}
            at #{v.break.seq ?? v.break.expected_seq} ({v.break.problem?.replace(/_/g, ' ')}
            {v.break.action ? `, ${v.break.action}` : ''}) - an entry was changed, removed or put out of order
            after it was written.
          </span>
        ) : null}
      </>
    );
  const outputs = delivery.data ?? [];
  return (
    <div
      className={'audit-integrity' + (v && !v.intact ? ' broken' : '')}
      role="status"
      aria-label="Integrity"
    >
      <div>
        {chain}{' '}
        <button type="button" className="btn-text" onClick={() => void verify.refetch()}>
          Check again
        </button>
      </div>
      <div className="dim">
        {delivery.isPending ? null : outputs.length ? (
          outputs.map((o) => (
            <span
              key={`${o.output}-${o.target}`}
              className={o.last_error || o.behind ? 'audit-warn' : undefined}
            >
              Streamed to {o.output} ({o.target}):{' '}
              {o.behind
                ? `${plural(o.behind, 'entry', 'entries')} behind`
                : o.delivered_seq
                  ? `up to date, #${o.delivered_seq}`
                  : 'nothing sent yet'}
              {o.last_error ? ` - last error: ${o.last_error}` : ''}{' '}
            </span>
          ))
        ) : (
          <>
            Kept on this server only - stream it to a SIEM with QUERYAPIGATE_AUDIT_SYSLOG_URL or
            QUERYAPIGATE_AUDIT_OTLP.
          </>
        )}
      </div>
    </div>
  );
}

/** An entry as the server gave it - without what this screen added (its instant and row key). */
const bare = (row: Entry & { at: number; key: string }): Entry =>
  Object.fromEntries(Object.entries(row).filter(([k]) => k !== 'at' && k !== 'key')) as Entry;

const FILTER_KEYS = ['area', 'action', 'actor', 'via', 'target', 'q'] as const;

export function AuditLogPage() {
  const { toast } = useFeedback();
  const me = useMe();
  const [params, setParams] = useSearchParams();
  const [open, setOpen] = useState<string | null>(null);
  const now = useNow(60_000);
  const instant = useInstant();
  const log = useInfiniteQuery({
    queryKey: ['audit', 'log'],
    queryFn: async ({ pageParam }) =>
      unwrap(await api.GET('/api/v1/audit', { params: { query: pageParam ? { cursor: pageParam } : {} } })),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    retry: false,
  });

  const span = windowOf(params.get('window'));
  const area = (AREAS.some((a) => a.id === params.get('area')) ? params.get('area') : '') as Area | '';
  const action = params.get('action') ?? '';
  const actor = params.get('actor') ?? '';
  const via = params.get('via') ?? '';
  const target = params.get('target') ?? '';
  const q = params.get('q') ?? '';
  const set = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
  };
  const narrow = (changes: Record<string, string>) => {
    setOpen(null);
    set(changes);
  };

  const first = log.data?.pages[0];
  const all: (Entry & { at: number; key: string })[] = (log.data?.pages ?? []).flatMap((p, pi) =>
    p.items.map((e, i) => ({ ...e, at: instant(e.timestamp) ?? 0, key: `${e.seq ?? `${pi}-${i}`}` })),
  );
  const since = span.hours === null ? null : now - span.hours * 3_600_000;
  const inWindow = all.filter((e) => since === null || e.at >= since);
  const needle = q.trim().toLowerCase();
  const filtered = inWindow.filter(
    (e) =>
      (!area || areaOf(e.action) === area) &&
      (!action || e.action === action) &&
      (!actor || e.actor === actor) &&
      (!via || e.via === via) &&
      (!target || e.target === target) &&
      (!needle ||
        [e.timestamp, e.actor, e.target, e.action, e.workspace].join(' ').toLowerCase().includes(needle)),
  );
  const actions = (first?.actions ?? []).filter((a) => !area || areaOf(a) === area);
  const actors = [...new Set(all.map((e) => e.actor).filter((a): a is string => Boolean(a)))].sort();
  const vias = [...new Set(all.map((e) => e.via).filter((v): v is NonNullable<typeof v> => Boolean(v)))];
  const workspaces = new Set(all.map((e) => e.workspace ?? null));
  const showWorkspace = Boolean(me.data?.server_wide) && workspaces.size > 1;
  const columns = showWorkspace ? 6 : 5;
  const filtering = FILTER_KEYS.some((k) => params.get(k));

  const breakGlass = inWindow.filter((e) => e.via === 'break-glass' || e.via === 'open').length;
  const deletions = inWindow.filter((e) => /^(delete|remove|revoke|unload)_/.test(e.action)).length;
  const refused = inWindow.filter((e) => e.action === 'sign_in_refused').length;
  const people = new Set(inWindow.map((e) => e.actor).filter(Boolean)).size;

  let body: ReactNode;
  let count = '';
  if (log.isPending) body = <Loading text="Loading audit log…" />;
  else if (log.isError)
    body = (
      <div className="empty">
        <strong>Couldn’t load the audit log</strong>
        <span>{log.error.message}</span>
        <button type="button" className="btn sm" onClick={() => void log.refetch()}>
          Retry
        </button>
      </div>
    );
  else if (!all.length)
    body = (
      <div className="empty">
        <strong>No administrative changes recorded yet</strong>
        <span>Creating or changing a connection, saved query or API key will appear here.</span>
      </div>
    );
  else {
    count =
      filtered.length === all.length
        ? plural(all.length, 'entry', 'entries')
        : `${n(filtered.length)} of ${plural(all.length, 'entry', 'entries')}`;
    const days = filtered.map((e) => (e.at ? dayLabel(e.at, now) : ''));
    body = !filtered.length ? (
      <div className="empty">
        <span>No entries match this filter.</span>
        <button
          type="button"
          className="btn sm"
          onClick={() => set(Object.fromEntries([...FILTER_KEYS, 'window'].map((k) => [k, null])))}
        >
          Show every entry
        </button>
      </div>
    ) : (
      <div style={{ overflowX: 'auto' }}>
        <table className="grid audit-table">
          <thead>
            <tr>
              <th>Time</th>
              <th>Who</th>
              <th>Action</th>
              <th>Target</th>
              {showWorkspace ? <th>Workspace</th> : null}
              <th>Changes</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((e, i) => {
              const label = days[i]!;
              const heading =
                i === 0 || label !== days[i - 1] ? (
                  <tr className="audit-day">
                    <th colSpan={columns} scope="colgroup">
                      {label}
                    </th>
                  </tr>
                ) : null;
              const shown = open === e.key;
              const link = targetLink(e.action, e.target);
              const v = e.via ? VIA[e.via] : undefined;
              return (
                <Fragment key={e.key}>
                  {heading}
                  <tr className={shown ? 'audit-open' : undefined} data-seq={e.seq ?? undefined}>
                    <td className="mono dim" style={{ whiteSpace: 'nowrap' }}>
                      <button
                        type="button"
                        className="audit-toggle"
                        aria-expanded={shown}
                        aria-label={`${shown ? 'Close' : 'Open'} ${e.action} ${e.target ?? ''}`.trim()}
                        onClick={() => setOpen(shown ? null : e.key)}
                      >
                        {shown ? '▾' : '▸'}
                      </button>{' '}
                      <Time value={e.timestamp} fallback="" />
                    </td>
                    <td>
                      <span className="mono">{e.actor || '-'}</span>
                      {v ? (
                        <div
                          className={v.warn ? 'audit-warn' : 'dim'}
                          title={v.warn}
                          style={{ fontSize: 12, whiteSpace: 'nowrap' }}
                        >
                          {v.warn ? '⚠ ' : ''}
                          {v.label}
                        </div>
                      ) : null}
                    </td>
                    <td>
                      <span className={'tag act ' + tone(e.action)}>{e.action || ''}</span>
                    </td>
                    <td>
                      {link ? (
                        <Link className="name" to={link}>
                          {e.target}
                        </Link>
                      ) : (
                        <span className="name">{e.target || ''}</span>
                      )}
                    </td>
                    {showWorkspace ? (
                      <td className="dim">{e.workspace ?? <span title="The server’s own">server</span>}</td>
                    ) : null}
                    <td>
                      <Summary changes={e.changes} />
                    </td>
                  </tr>
                  {shown ? (
                    <tr className="audit-detail-row">
                      <td colSpan={columns}>
                        <Detail entry={e} onNarrow={narrow} />
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <PageTitle tab>Audit log</PageTitle>
          <span className="sub" id="auditlog-sub">
            {'Administrative actions, newest first.' +
              (first ? ` Keeps the last ${n(first.retention)} entries; ${n(first.total)} stored.` : '')}
          </span>
        </div>
        <span className="spacer" />
        <div className="seg" role="group" aria-label="Window">
          {WINDOWS.map((w) => (
            <button
              key={w.id}
              type="button"
              aria-pressed={w.id === span.id}
              className={w.id === span.id ? 'on' : undefined}
              onClick={() => set({ window: w.id === 'all' ? null : w.id })}
            >
              {w.label}
            </button>
          ))}
        </div>
        <button id="refresh-auditlog" type="button" className="btn" onClick={() => void log.refetch()}>
          Refresh
        </button>
        <button
          id="export-auditlog"
          type="button"
          className="btn"
          title="What is shown, as JSON"
          onClick={() => {
            download(
              JSON.stringify(filtered.map(bare), null, 2) + '\n',
              'queryapigate-audit-log.json',
              'application/json',
            );
            toast('Exported ' + plural(filtered.length, 'entry', 'entries'));
          }}
        >
          Export JSON
        </button>
        <button
          type="button"
          className="btn"
          title="What is shown, as CSV"
          onClick={() => {
            download(toCsv(filtered), 'queryapigate-audit-log.csv', 'text/csv');
            toast('Exported ' + plural(filtered.length, 'entry', 'entries') + ' as CSV');
          }}
        >
          Export CSV
        </button>
      </div>

      {me.data?.server_wide && all.length > 0 ? <Integrity /> : null}

      {all.length > 0 && (
        <div
          className="stat-tiles audit-tiles"
          role="group"
          aria-label={`Audit log, ${span.id === 'all' ? 'all entries' : `last ${span.label}`}`}
        >
          <StatTile
            label="Changes"
            value={n(inWindow.length)}
            sub={span.id === 'all' ? 'in the log' : `in the last ${span.label}`}
          />
          <StatTile label="People and tools" value={n(people)} sub="made them" />
          <StatTile
            label="Shared or no credential"
            value={n(breakGlass)}
            warn={breakGlass > 0}
            sub={breakGlass ? 'the shared admin key, or an open server' : 'each by their own'}
            title="Actions taken with the shared QUERYAPIGATE_API_KEY or on an open server: no one person is named"
          />
          <StatTile label="Removed" value={n(deletions)} sub="deleted, revoked or unloaded" />
          <StatTile
            label="Sign-ins refused"
            value={n(refused)}
            warn={refused > 0}
            sub={refused ? 'look at who tried' : 'none'}
          />
        </div>
      )}

      <div className="panel" style={{ overflow: 'hidden' }}>
        <div className="panel-bar audit-bar">
          <select
            aria-label="Area"
            value={area}
            onChange={(e) => set({ area: e.target.value || null, action: null })}
          >
            <option value="">All areas</option>
            {AREAS.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>
          <select
            id="auditlog-action-filter"
            aria-label="Action"
            value={actions.includes(action) ? action : ''}
            onChange={(e) => set({ action: e.target.value || null })}
          >
            <option value="">All actions</option>
            {actions.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
          <select
            aria-label="Signed in as"
            value={via}
            onChange={(e) => set({ via: e.target.value || null })}
          >
            <option value="">Any sign-in</option>
            {vias.map((v) => (
              <option key={v} value={v}>
                {VIA[v]?.label ?? v}
              </option>
            ))}
          </select>
          <select
            aria-label="Who"
            value={actors.includes(actor) ? actor : ''}
            onChange={(e) => set({ actor: e.target.value || null })}
          >
            <option value="">Anyone</option>
            {actors.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
          <input
            id="auditlog-filter"
            className="search"
            style={{ width: 240 }}
            type="search"
            aria-label="Filter"
            placeholder="Filter by actor, target, time…"
            value={q}
            onChange={(e) => set({ q: e.target.value || null })}
          />
          {target ? (
            <ul className="cat-chips audit-chips" aria-label="Narrowed to">
              <li className="cat-chip">
                On&nbsp;<span className="mono">{target}</span>
                <button
                  type="button"
                  className="btn ghost icon sm"
                  aria-label={`Remove On ${target}`}
                  onClick={() => set({ target: null })}
                >
                  ×
                </button>
              </li>
            </ul>
          ) : null}
          {filtering ? (
            <button
              type="button"
              className="btn-text"
              onClick={() => set(Object.fromEntries(FILTER_KEYS.map((k) => [k, null])))}
            >
              Clear filters
            </button>
          ) : null}
          <span className="spacer" />
          <span className="panel-count" id="auditlog-count">
            {count}
          </span>
        </div>
        <div id="auditlog-table">{body}</div>
        {log.hasNextPage ? (
          <div className="audit-more">
            <button
              type="button"
              className="btn"
              disabled={log.isFetchingNextPage}
              onClick={() => void log.fetchNextPage()}
            >
              {log.isFetchingNextPage ? 'Loading…' : 'Load older entries'}
            </button>
          </div>
        ) : null}
      </div>
    </>
  );
}
