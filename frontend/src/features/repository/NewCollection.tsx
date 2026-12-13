import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';

import { api, apiJson, unwrap, type Schemas } from '@/api/client';
import { useAllQueries, useApiKeys, useCan, useCollections, useRoles } from '@/app/data';
import { Field, useFeedback } from '@/app/feedback';
import { Cautions, Section, SummaryFacts } from '@/features/access/newForm';

import { Impact, useBlockedByAccess, type Moves } from './forms';
import { COLLECTION_RE, reportError } from './shared';

// New collection, a screen of its own (/queries/new/collection). A collection is a name its queries carry - it exists
// while a query is in it - so the screen chooses its first queries (a table to search, filter and pick from), and,
// for a caller who may change access, the API keys and roles to grant it, so it can be called the moment it exists.
// Create moves the queries first (that makes the collection), then grants it - the server refuses a grant of a
// collection that isn't there yet.

type QueryRow = Schemas['QuerySummary'];
type Show = 'all' | 'loose' | 'chosen';

const SHOWS: { id: Show; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'loose', label: 'In no collection' },
  { id: 'chosen', label: 'Chosen' },
];

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** The first few names, then how many more. */
function someOf(names: string[], max = 5) {
  const sorted = [...names].sort();
  return sorted.length <= max
    ? sorted.join(', ')
    : `${sorted.slice(0, max).join(', ')} and ${sorted.length - max} more`;
}

function toggled(set: Set<string>, name: string, on: boolean) {
  const next = new Set(set);
  if (on) next.add(name);
  else next.delete(name);
  return next;
}

export function NewCollectionForm() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { showError, toast } = useFeedback();
  const can = useCan();
  const mayGrant = can('access.write');
  const queries = useAllQueries();
  const info = useCollections();
  const keys = useApiKeys();
  const roles = useRoles();
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [keyGrants, setKeyGrants] = useState<Set<string>>(new Set());
  const [roleGrants, setRoleGrants] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [find, setFind] = useState('');
  const [show, setShow] = useState<Show>('all');

  const all = [...(queries.data ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1));
  const byName = new Map(all.map((q) => [q.name, q]));
  const trimmed = name.trim();
  const named = COLLECTION_RE.test(trimmed);
  const current = info.data?.collections[trimmed];
  const existing = Boolean(current);
  const chosen = [...picked].filter((q) => byName.has(q)).sort();
  const valid = named && chosen.length > 0;
  const moves: Moves = valid ? chosen.map((q) => [byName.get(q)?.collection ?? null, trimmed]) : [];
  const blocked = useBlockedByAccess(moves, info.data);
  // a key or role granted the collection already (adding to one that exists) has nothing to add
  const hasIt = (grants: { collections?: string[] } | undefined) =>
    Boolean(named && grants?.collections?.includes(trimmed));
  const keyList = Object.values(keys.data ?? {}).sort((a, b) => (a.name < b.name ? -1 : 1));
  const roleList = Object.entries(roles.data ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  const newKeys = [...keyGrants].filter((k) => keys.data?.[k] && !hasIt(keys.data[k]));
  const newRoles = [...roleGrants].filter((r) => roles.data?.[r] && !hasIt(roles.data[r]));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid || blocked) return;
    setBusy(true);
    let moved = 0;
    for (const q of chosen) {
      try {
        await apiJson(`/api/v1/queries/${encodeURIComponent(q)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ collection: trimmed }),
        });
        moved++;
      } catch (err) {
        reportError(showError, err);
        break;
      }
    }
    // then the grants: each adds the collection to what the key or role has
    const granted: string[] = [];
    let grantFailed = false;
    if (moved === chosen.length && mayGrant) {
      const add = (have: string[] | undefined) => [...new Set([...(have ?? []), trimmed])];
      try {
        for (const k of newKeys) {
          unwrap(
            await api.PATCH('/api/v1/api-keys/{name}', {
              params: { path: { name: k } },
              body: { collections: add(keys.data?.[k]?.collections) },
            }),
          );
          granted.push(k);
        }
        for (const r of newRoles) {
          unwrap(
            await api.PATCH('/api/v1/roles/{name}', {
              params: { path: { name: r } },
              body: { collections: add(roles.data?.[r]?.collections) },
            }),
          );
          granted.push(r);
        }
      } catch (err) {
        reportError(showError, err);
        grantFailed = true;
      }
    }
    setBusy(false);
    if (moved) {
      void client.invalidateQueries({ queryKey: ['queries'] });
      void client.invalidateQueries({ queryKey: ['collections'] });
    }
    if (granted.length) {
      void client.invalidateQueries({ queryKey: ['apikeys'] });
      void client.invalidateQueries({ queryKey: ['roles'] });
    }
    if (moved === chosen.length && !grantFailed) {
      showError('');
      const grants = granted.length
        ? `, granted to ${plural(granted.length, 'key or role', 'keys and roles')}`
        : '';
      toast(`Created ${trimmed} with ${plural(moved, 'query', 'queries')}${grants}`);
      navigate(`/queries/${encodeURIComponent(chosen[0]!)}`);
    } else if (moved === chosen.length) {
      showError(
        `Created ${trimmed}, but granting it stopped after ${plural(granted.length, 'key or role', 'keys and roles')} - grant the rest from API Keys or Roles.`,
      );
    } else if (moved) {
      showError(
        `Moved ${moved} of ${chosen.length} queries into ${trimmed} before it stopped — the rest are unchanged.`,
      );
    }
  };

  // ---- the name ----
  const others = Object.keys(info.data?.collections ?? {}).sort();
  const nameHint = !trimmed ? (
    'Lowercase letters, digits, “.”, “_” and “-”, starting with a letter or digit.'
  ) : !named ? (
    <span className="nc-bad">
      Not a valid name - use lowercase letters, digits, “.”, “_” and “-”, starting with a letter or digit.
    </span>
  ) : existing ? (
    <span className="nc-warn">
      {`${trimmed} exists, with ${plural(current!.queries.length, 'query', 'queries')}: the ones you choose are added to it.`}
    </span>
  ) : (
    'Its queries keep their URLs (/q/<name>): a collection groups them for grants and exports.'
  );

  // ---- the queries ----
  const needle = find.trim().toLowerCase();
  const matches = (q: QueryRow) =>
    !needle ||
    [q.name, q.description, q.collection, q.connection_name, ...q.tags]
      .filter(Boolean)
      .some((t) => String(t).toLowerCase().includes(needle));
  const shown = all.filter(
    (q) =>
      matches(q) &&
      (show === 'all' || (show === 'loose' ? !q.collection : picked.has(q.name))) &&
      !(named && q.collection === trimmed),
  );
  const alreadyIn = named ? all.filter((q) => q.collection === trimmed) : [];
  const allShownPicked = shown.length > 0 && shown.every((q) => picked.has(q.name));

  const queryTable = (
    <>
      <div className="nc-toolbar">
        <input
          className="grant-filter"
          type="search"
          aria-label="Filter queries"
          placeholder={`Search ${plural(all.length, 'saved query', 'saved queries')}: name, description, tag…`}
          autoComplete="off"
          spellCheck={false}
          value={find}
          onChange={(e) => setFind(e.target.value)}
        />
        <div className="seg" role="radiogroup" aria-label="Show">
          {SHOWS.map((s) => (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={show === s.id}
              className={show === s.id ? 'on' : undefined}
              onClick={() => setShow(s.id)}
            >
              {s.label}
              {s.id === 'chosen' && chosen.length ? <span className="n">{chosen.length}</span> : null}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <span className="hint" aria-live="polite">
          {`${chosen.length} of ${all.length} chosen`}
        </span>
      </div>
      {!all.length ? (
        <div className="hint">
          No saved queries yet - create one first; a collection exists only while a query is in it.
        </div>
      ) : (
        <div className="panel nc-table">
          <table className="grid">
            <thead>
              <tr>
                <th className="nc-pick">
                  <input
                    type="checkbox"
                    aria-label={allShownPicked ? 'Clear the queries shown' : 'Choose the queries shown'}
                    checked={allShownPicked}
                    disabled={!shown.length}
                    onChange={(e) =>
                      setPicked((p) => {
                        const next = new Set(p);
                        shown.forEach((q) => (e.target.checked ? next.add(q.name) : next.delete(q.name)));
                        return next;
                      })
                    }
                  />
                </th>
                <th>Query</th>
                <th>Connection</th>
                <th>Now in</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((q) => (
                <tr key={q.name} className={picked.has(q.name) ? 'on' : undefined}>
                  <td className="nc-pick">
                    <input
                      id={`nc-q-${q.name}`}
                      type="checkbox"
                      aria-label={q.name}
                      checked={picked.has(q.name)}
                      onChange={(e) => setPicked((p) => toggled(p, q.name, e.target.checked))}
                    />
                  </td>
                  <td>
                    {/* the name and description pick the row too */}
                    <label htmlFor={`nc-q-${q.name}`} className="nc-query">
                      <span className="mono">{q.name}</span>
                      {q.description ? <span className="hint nc-desc">{q.description}</span> : null}
                    </label>
                  </td>
                  <td className="mono dim">{q.connection_name ?? '—'}</td>
                  <td>{q.collection ?? <span className="dim">none</span>}</td>
                  <td>
                    {q.published_version === null ? (
                      <span className="cat-status draft">Draft</span>
                    ) : (
                      <span className="cat-status ok">Published</span>
                    )}
                  </td>
                </tr>
              ))}
              {!shown.length && (
                <tr>
                  <td colSpan={5} className="hint">
                    {show === 'chosen'
                      ? 'None chosen yet.'
                      : needle
                        ? `No saved query matches “${find}”.`
                        : 'Every saved query is in a collection.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {alreadyIn.length ? (
        <div className="hint">{`Already in ${trimmed}: ${someOf(alreadyIn.map((q) => q.name))}.`}</div>
      ) : null}
    </>
  );

  // ---- who can call it ----
  const grantBox = (
    kind: 'key' | 'role',
    entryName: string,
    detail: ReactNode,
    on: boolean,
    has: boolean,
    set: (on: boolean) => void,
    off = false,
  ) => (
    <label key={entryName} className={'nc-grant' + (has || off ? ' dim' : '')}>
      <input
        type="checkbox"
        aria-label={`Grant ${kind} ${entryName}`}
        checked={has || on}
        disabled={has || off}
        onChange={(e) => set(e.target.checked)}
      />
      <span className="mono">{entryName}</span>
      <span className="hint">{has ? 'granted it already' : detail}</span>
    </label>
  );
  const collectionsText = (c: string[] | undefined) =>
    c?.length ? `${plural(c.length, 'collection')}: ${someOf(c, 3)}` : 'no collections';
  const grants = !mayGrant ? (
    <div className="hint">
      Granting it needs access.write: once it exists, an owner or admin can grant it from API Keys or Roles.
    </div>
  ) : (
    <div className="nc-grants">
      <div role="group" aria-labelledby="nc-keys-h">
        <h3 id="nc-keys-h">API keys</h3>
        <div className="nc-grant-list">
          {keyList.length ? (
            keyList.map((k) =>
              grantBox(
                'key',
                k.name,
                k.active ? collectionsText(k.collections) : 'revoked',
                keyGrants.has(k.name),
                hasIt(k),
                (on) => setKeyGrants((s) => toggled(s, k.name, on)),
                !k.active,
              ),
            )
          ) : (
            <span className="hint">No API keys yet.</span>
          )}
        </div>
      </div>
      <div role="group" aria-labelledby="nc-roles-h">
        <h3 id="nc-roles-h">Roles</h3>
        <div className="nc-grant-list">
          {roleList.length ? (
            roleList.map(([r, g]) =>
              grantBox('role', r, collectionsText(g.collections), roleGrants.has(r), hasIt(g), (on) =>
                setRoleGrants((s) => toggled(s, r, on)),
              ),
            )
          ) : (
            <span className="hint">No roles yet.</span>
          )}
        </div>
      </div>
    </div>
  );

  // ---- the summary ----
  const leaving = [
    ...new Set(
      chosen.map((q) => byName.get(q)?.collection).filter((c): c is string => Boolean(c) && c !== trimmed),
    ),
  ].sort();
  const connections = [
    ...new Set(chosen.map((q) => byName.get(q)?.connection_name).filter((c): c is string => Boolean(c))),
  ].sort();
  const drafts = chosen.filter((q) => byName.get(q)?.published_version === null);
  const grantedTo = [...newKeys.map((k) => `key ${k}`), ...newRoles.map((r) => `role ${r}`)];
  const facts: [string, ReactNode][] = [
    ['Name', trimmed ? <span className="mono">{trimmed}</span> : '—'],
    ['Queries', chosen.length ? `${chosen.length}: ${someOf(chosen)}` : 'None chosen yet'],
    ['Connections', connections.length ? connections.join(', ') : '—'],
    ['Moved from', leaving.length ? leaving.join(', ') : 'No other collection'],
    [
      'Granted to',
      grantedTo.length
        ? someOf(grantedTo, 4)
        : current && (current.keys.length || current.roles.length)
          ? `Already: ${someOf([...current.keys, ...current.roles], 4)}`
          : 'No one yet',
    ],
  ];
  const cautions: string[] = [];
  if (existing) cautions.push(`${trimmed} exists already: the chosen queries are added to it.`);
  if (leaving.length) cautions.push('Keys granted the collections they leave lose these queries.');
  if (drafts.length)
    cautions.push(
      `${plural(drafts.length, 'query is a draft', 'queries are drafts')}: not served until published.`,
    );
  if (valid && mayGrant && !grantedTo.length && !(current?.keys.length || current?.roles.length))
    cautions.push('No key or role is granted it: only administrators can call it until one is.');

  return (
    <form className="newkey" noValidate onSubmit={submit} aria-label="New collection">
      <div className="newkey-main">
        <Section title="Collection" sub="A collection exists only while a query is in it.">
          <Field id="nc-name" label="Name">
            <input
              id="nc-name"
              placeholder="e.g. reporting"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              aria-invalid={Boolean(trimmed) && !named}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <div className="hint">{nameHint}</div>
          {others.length ? (
            <div className="nc-existing">
              <span className="hint">Or add to one that exists:</span>
              {others.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={'nc-chip' + (c === trimmed ? ' on' : '')}
                  aria-pressed={c === trimmed}
                  title={`${plural(info.data!.collections[c]!.queries.length, 'query', 'queries')}`}
                  onClick={() => setName(c)}
                >
                  {c}
                </button>
              ))}
            </div>
          ) : null}
        </Section>
        <Section
          title="Queries"
          sub="Choose what to file under it. Moving a query into it is not a new version."
        >
          {queryTable}
        </Section>
        <Section title="Who can call it" sub="Keys and roles granted a collection reach every query in it.">
          {grants}
        </Section>
        {valid && (
          <Section
            title="Who gains or loses access"
            sub="From moving the queries; the grants above come on top."
          >
            <Impact moves={moves} info={info.data} />
          </Section>
        )}
      </div>
      <aside className="panel newkey-side" aria-label="Summary">
        <div className="panel-bar">
          <h2>Summary</h2>
        </div>
        <dl className="newkey-facts" id="newcollection-summary">
          <SummaryFacts lines={facts} />
        </dl>
        <Cautions cautions={cautions} />
        <div className="newkey-actions">
          <Link to="/queries" className="btn ghost">
            Cancel
          </Link>
          <button type="submit" className="btn primary" disabled={busy || !valid || blocked}>
            {existing ? 'Add to collection' : 'Create collection'}
          </button>
        </div>
      </aside>
    </form>
  );
}
