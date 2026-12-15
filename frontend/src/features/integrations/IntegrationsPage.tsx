import { Fragment, useState } from 'react';
import { useNavigate, useParams } from 'react-router';

import { useCan, useSettings } from '@/app/data';
import { Loading, useFeedback } from '@/app/feedback';
import { ExperimentalTag } from '@/components/Experimental';
import { SourceForm } from '@/features/cdcsources/CdcSourcesPage';
import { ConnectionForm } from '@/features/connections/ConnectionsPage';
import type { ReturnTo } from '@/lib/returnTo';

import { CATALOG, REPO, needsRestart, type Action, type Category, type Integration } from './catalog';
import { useConnected, type Connected } from './connected';
import { ConnectApp } from './ConnectApp';
import { ConnectedDetails } from './Details';
import { Logo } from './Logo';
import { AgentConnect } from './AgentConnect';
import { SetupForm } from './SetupForm';

// Integrations: everything QueryAPIGate connects to. The first tab is what is connected now, each with its details
// (connected.ts, Details.tsx); the second, how an app connects to this server (ConnectApp.tsx); then a tab per kind (catalog.ts) of what can be, each with a Connect button - the form the
// Console already has for it, or the lines to add to the server's environment - and the ones connected already, by name.
// The search looks in every tab. A role sees the buttons it may use; the integrations set in the server's environment,
// only who may read its settings.

const NEEDS: Record<Action['type'], string | null> = {
  connection: 'connections.write',
  destination: 'destinations.write',
  cdc: 'connections.write',
  webhook: 'webhooks.write',
  mcp: 'observe',
  app: null, // Connect an app is everyone's
  setup: 'settings.read',
};

/** Names shown on a card; the rest are in the Connected tab. */
const ON_CARD = 3;

const buttonLabel = (action: Action, again: boolean) =>
  action.type === 'setup'
    ? again
      ? 'Change'
      : 'Set up'
    : action.type === 'connection' && action.label
      ? action.label
      : again && action.type !== 'mcp'
        ? 'Add another'
        : 'Connect';

export function IntegrationsPage() {
  const can = useCan();
  const navigate = useNavigate();
  const { openDrawer } = useFeedback();
  const settings = useSettings();
  const { list, pending } = useConnected();
  const { tab: given, part } = useParams();
  // Sign-in and secrets were one tab, /integrations/security, before they were split: its links open Sign-in
  const asked = given === 'security' ? 'sign-in' : given;
  const [q, setQ] = useState('');

  const rows = settings.data?.flatMap((s) => s.rows) ?? [];
  const tabs = CATALOG.map((c) => ({
    ...c,
    sections: c.sections
      .map((s) => ({ ...s, items: s.items.filter((i) => !needsRestart(i) || can('settings.read')) }))
      .filter((s) => s.items.length),
  })).filter((c) => c.sections.length);
  // with nothing connected, what there is to connect
  const known = asked === 'connected' || asked === 'app' || tabs.some((t) => t.id === asked);
  const tab = known ? asked! : list.length || pending ? 'connected' : tabs[0]!.id;

  const show = (c: Connected) =>
    openDrawer({
      title: c.name,
      kicker: c.name === c.item.name ? undefined : c.item.name,
      content: <ConnectedDetails key={c.key} connected={c} />,
    });

  const backHere: ReturnTo = { back: `/integrations/${tab}`, backLabel: 'Integrations' };
  const open = (item: Integration, action: Action) => {
    switch (action.type) {
      case 'connection':
        return openDrawer({
          title: `Connect ${item.name}`,
          kicker: 'POST /api/v1/connections',
          content: <ConnectionForm key={item.id} preset={action.preset} />,
        });
      case 'destination': // the Delivery screen, coming back here
        return navigate('/destinations/new', { state: backHere });
      case 'cdc':
        return openDrawer({ title: 'New CDC source', content: <SourceForm key="new" /> });
      case 'webhook':
        return navigate('/webhooks/new', { state: backHere });
      case 'mcp': // the AI agents tab's panel, with this client picked
        setQ('');
        navigate(`/integrations/agents?client=${action.client}`);
        document.getElementById('agent-connect')?.scrollIntoView?.({ block: 'nearest' });
        return;
      case 'app': // Connect an app, at this one's card
        setQ('');
        return navigate(`/integrations/app#${action.card}`);
      case 'setup':
        return openDrawer({
          title: `Set up ${item.name}`,
          content: <SetupForm key={item.id} item={item} setup={action} rows={rows} />,
        });
    }
  };

  /** What is connected through an entry: a chip each, opening its details, up to ON_CARD. */
  const chips = (item: Integration) => {
    const connected = list.filter((c) => c.item.id === item.id);
    return (
      <>
        {connected.length > 0 && (
          <ul className="ig-chips" aria-label="Connected">
            {connected.slice(0, ON_CARD).map((c) => (
              <li key={c.key}>
                <button type="button" title={c.where} onClick={() => show(c)}>
                  <span className={`dot ${c.state}`} /> {c.name === item.name ? c.stateText : c.name}
                </button>
              </li>
            ))}
            {connected.length > ON_CARD && (
              <li>
                <button type="button" onClick={() => navigate('/integrations/connected')}>
                  {connected.length - ON_CARD} more
                </button>
              </li>
            )}
          </ul>
        )}
      </>
    );
  };

  const card = (item: Integration) => {
    const connected = list.filter((c) => c.item.id === item.id);
    const actions = item.actions.filter((a) => {
      const needs = NEEDS[a.type];
      return needs === null || can(needs);
    });
    return (
      <article
        key={item.id}
        className={connected.length ? 'ig-card on' : 'ig-card'}
        data-integration={item.id}
        aria-label={item.name}
      >
        <div className="ig-head">
          <Logo name={item.name} logo={item.logo} />
          <h3>{item.name}</h3>
          {item.experimental && <ExperimentalTag />}
        </div>
        <p>{item.line}</p>
        {chips(item)}
        <div className="ig-actions">
          {actions.map((a, i) => {
            const label = buttonLabel(a, connected.length > 0);
            return (
              <button
                key={a.type + i}
                type="button"
                className="btn sm"
                aria-label={`${label}: ${item.name}`}
                onClick={() => open(item, a)}
              >
                {label}
              </button>
            );
          })}
          <a
            className="btn sm ghost"
            href={`${REPO}/${item.doc}`}
            target="_blank"
            rel="noreferrer"
            aria-label={`Guide: ${item.name}`}
          >
            Guide
          </a>
        </div>
      </article>
    );
  };

  const needle = q.trim().toLowerCase();
  const matches = (item: Integration) =>
    [
      item.name,
      item.line,
      item.also ?? '',
      ...list.filter((c) => c.item.id === item.id).flatMap((c) => [c.name, c.where]),
    ]
      .join(' ')
      .toLowerCase()
      .includes(needle);
  const section = (key: string, title: string, items: Integration[]) => (
    <section key={key} className="ig-section">
      <h2>{title}</h2>
      <div className="ig-grid">{items.map(card)}</div>
    </section>
  );

  let body;
  if (needle) {
    const found = tabs
      .map((t) => ({ ...t, items: t.sections.flatMap((s) => s.items).filter(matches) }))
      .filter((t) => t.items.length);
    body = found.length ? (
      found.map((t) => section(t.id, t.title, t.items))
    ) : (
      <div className="empty">
        <strong>{`Nothing matches “${q.trim()}”`}</strong>
        <button type="button" className="btn sm" onClick={() => setQ('')}>
          Clear the search
        </button>
      </div>
    );
  } else if (tab === 'connected') {
    body = pending ? (
      <Loading text="Loading what’s connected…" />
    ) : list.length ? (
      <ConnectedTable list={list} show={show} />
    ) : (
      <div className="empty">
        <strong>Nothing connected yet</strong>
        <span>Start with a database, or a folder of files.</span>
        <button type="button" className="btn primary" onClick={() => navigate('/integrations/data')}>
          Connect a data source
        </button>
      </div>
    );
  } else if (tab === 'app') {
    body = <ConnectApp settings={rows} />;
  } else {
    const current = tabs.find((t) => t.id === tab)!;
    // a tab with kinds shows All (every section, as without them) or one kind's section
    const kind = current.kinds ? current.sections.find((s) => s.id === part) : undefined;
    const shown = kind ? [kind] : current.sections;
    // AI agents: the clients are the choice in Connect an AI agent, not cards of their own
    const agentClients =
      current.id === 'agents' && can('observe')
        ? current.sections.flatMap((s) => s.items).filter(isClient)
        : [];
    body = (
      <>
        <p className="ig-line">
          {current.line}
          {current.sections.some((s) => s.items.some(needsRestart)) &&
            ' “Set up” writes settings for you to add to the server, which reads them when it starts.'}
        </p>
        {current.kinds ? (
          <KindTabs
            category={current}
            active={kind?.id}
            onSelect={(id) => navigate(`/integrations/${current.id}${id ? `/${id}` : ''}`)}
          />
        ) : null}
        {agentClients.length ? (
          <AgentConnect
            port={rows.find((r) => r.env === 'QUERYAPIGATE_MCP_PORT')?.value || '5001'}
            clients={agentClients}
            connected={chips}
          />
        ) : null}
        {shown
          .filter((s) => !agentClients.length || !s.items.every(isClient))
          .map((s) => section(s.title, s.title, s.items))}
      </>
    );
  }

  const tabButton = (id: string, label: string, n?: number) => (
    <button
      key={id}
      type="button"
      role="tab"
      aria-selected={!needle && tab === id}
      className={!needle && tab === id ? 'on' : undefined}
      onClick={() => {
        setQ('');
        navigate(`/integrations/${id}`);
      }}
    >
      {label}
      {n === undefined ? null : <span className="count">{n}</span>}
    </button>
  );
  return (
    <>
      <div className="page-head">
        <div className="titles">
          <h1>Integrations</h1>
          <span className="sub">
            What this gateway is connected to, what it can be, and how your apps connect to it.
          </span>
        </div>
      </div>
      <div className="settings-tabbar">
        <div className="subtabs" role="tablist" aria-label="Integrations">
          {tabButton('connected', 'Connected', pending ? undefined : list.length)}
          {tabButton('app', 'Connect an app')}
          {tabs.map((t) => tabButton(t.id, t.title))}
        </div>
        <div className="settings-tools">
          <input
            type="search"
            className="search"
            aria-label="Search integrations"
            placeholder="Search integrations…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQ('');
            }}
          />
        </div>
      </div>
      <div role="tabpanel" aria-label={needle ? 'Search results' : undefined}>
        {body}
      </div>
    </>
  );
}

/** An AI client: an entry connected by pasting what the MCP server needs into it. */
const isClient = (item: Integration) => item.actions.some((a) => a.type === 'mcp');

/** A tab's kinds, as a segmented row: All, then a button each, with how many entries it holds. */
function KindTabs({
  category,
  active,
  onSelect,
}: {
  category: Category;
  active: string | undefined;
  onSelect: (id: string | undefined) => void;
}) {
  const all = category.sections.reduce((n, s) => n + s.items.length, 0);
  const kinds = [
    { id: undefined, title: 'All', n: all, hint: `Every ${category.title.toLowerCase()} entry` },
    ...category.sections.map((s) => ({ id: s.id, title: s.title, n: s.items.length, hint: s.hint })),
  ];
  return (
    <div className="seg ig-kinds" role="tablist" aria-label={`${category.title} by kind`}>
      {kinds.map((k) => (
        <button
          key={k.id ?? 'all'}
          type="button"
          role="tab"
          aria-selected={active === k.id}
          className={active === k.id ? 'on' : undefined}
          title={k.hint}
          onClick={() => onSelect(k.id)}
        >
          {k.title} <span className="n">{k.n}</span>
        </button>
      ))}
    </div>
  );
}

/** What is connected, under its kind: a row each, opening its details. */
function ConnectedTable({ list, show }: { list: Connected[]; show: (c: Connected) => void }) {
  const groups = CATALOG.map((c) => ({
    title: c.title,
    rows: list.filter((x) => c.sections.some((s) => s.items.includes(x.item))),
  })).filter((g) => g.rows.length);
  return (
    <div className="panel ig-connected">
      <div style={{ overflowX: 'auto' }}>
        <table className="grid" id="connected-table">
          <thead>
            <tr>
              {['Name', 'Integration', 'Where', 'Status', 'Activity', ''].map((t) => (
                <th key={t}>{t}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <Fragment key={g.title}>
                <tr className="ig-group">
                  <th colSpan={6} scope="colgroup">
                    {g.title} <span className="count">{g.rows.length}</span>
                  </th>
                </tr>
                {g.rows.map((c) => (
                  <tr key={c.key}>
                    <td>
                      <button type="button" className="ig-name" onClick={() => show(c)}>
                        <Logo name={c.item.name} logo={c.item.logo} /> {c.name}
                      </button>
                    </td>
                    <td>{c.item.name}</td>
                    <td className="mono ig-where" title={c.where}>
                      {c.where || <span className="dim">—</span>}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <span className={`dot ${c.state}`} /> {c.stateText}
                    </td>
                    <td className="dim">{c.activity || '—'}</td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="btn sm"
                        aria-label={`Details: ${c.name}`}
                        onClick={() => show(c)}
                      >
                        Details
                      </button>
                    </td>
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
