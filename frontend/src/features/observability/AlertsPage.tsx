import { useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';

import { ALERT_TABS, alertTab, dismissAlert, restoreAlert, useAlertFeed, type Alert } from '@/app/alerts';
import { Loading } from '@/app/feedback';
import { Time } from '@/components/Time';
import { PageTitle } from '@/components/PageTitle';

// What needs attention now (GET /api/v1/alerts): expiring keys, failing connections, failing or slow queries, rate
// limits being hit, an open server. Live conditions, checked every minute - each clears by itself once its cause
// does. Dismissing hides one in this browser until it clears (see app/alerts.ts).
//
// One table, grouped by severity (a tbody each), narrowed by:
//   - severity, in the row above it: All, Critical, Warning, For your information, Dismissed - each with its count;
//     at ?severity= so a link can name one
//   - the check (one of ALERT_TABS), a tab each with its count, at its own address (/alerts/slow-queries) so Home and
//     the bell can open it
//   - what it affects (API keys, queries, connections, ...) and a text search, both kept on this screen only

type Severity = Alert['severity'];
type TargetType = NonNullable<Alert['target']>['type'];

const SEVERITIES: { id: Severity; label: string }[] = [
  { id: 'critical', label: 'Critical' },
  { id: 'warning', label: 'Warning' },
  { id: 'info', label: 'For your information' },
];

const OPEN_LABEL: Record<TargetType, string> = {
  key: 'Open API keys',
  query: 'Open query',
  connection: 'Open connections',
  settings: 'Open settings',
  export: 'Open exports',
  webhook: 'Open webhooks',
  agent: 'Open agents',
  approvals: 'Open approvals',
  audit: 'Open audit log',
};

// What an alert affects, as the Affects filter and column name it.
const AFFECTS: Record<TargetType, { one: string; many: string }> = {
  key: { one: 'API key', many: 'API keys' },
  query: { one: 'Query', many: 'Queries' },
  connection: { one: 'Connection', many: 'Connections' },
  export: { one: 'Export', many: 'Exports' },
  webhook: { one: 'Webhook', many: 'Webhooks' },
  agent: { one: 'Agent', many: 'Agents' },
  approvals: { one: 'Approvals', many: 'Approvals' },
  audit: { one: 'Audit log', many: 'Audit log' },
  settings: { one: 'Settings', many: 'Settings' },
};
const SERVER = 'server'; // the Affects choice for an alert about no one thing (an open server, instances, ...)

const COLUMNS = 5;

function useOpen() {
  const navigate = useNavigate();
  return (target: NonNullable<Alert['target']>) => {
    if (target.type === 'query') navigate(`/queries/${encodeURIComponent(target.name)}`);
    else if (target.type === 'key') navigate('/api-keys');
    else if (target.type === 'connection') navigate('/connections');
    else if (target.type === 'export') navigate('/exports');
    else if (target.type === 'webhook') navigate('/webhooks');
    else if (target.type === 'agent') navigate('/agents');
    else if (target.type === 'approvals') navigate('/approvals');
    else if (target.type === 'audit') navigate('/audit-log');
    else navigate(`/settings/${encodeURIComponent(target.name)}`); // a section: Settings opens the tab it's under
  };
}

const checkLabel = (a: Alert) => ALERT_TABS.find((t) => t.id === alertTab(a.kind))?.label ?? '';

function AlertRow({ alert, dismissed }: { alert: Alert; dismissed?: boolean }) {
  const open = useOpen();
  const target = alert.target;
  // a target named after its kind ("approvals", "audit") says nothing more than the type does
  const named = target && target.name && target.name !== target.type;
  return (
    <tr className={'alert-row ' + alert.severity} data-alert={alert.id}>
      <td className="alert-what">
        <strong>{alert.title}</strong>
        <span className="alert-detail">{alert.detail}</span>
      </td>
      <td className="alert-check">{checkLabel(alert)}</td>
      <td className="alert-affects">
        {target ? (
          <>
            {named && <code>{target.name}</code>}
            <span className="dim">{AFFECTS[target.type]?.one ?? target.type}</span>
          </>
        ) : (
          <span className="dim">Server</span>
        )}
      </td>
      <td className="alert-since">
        {alert.since ? (
          <>
            {alert.kind === 'key_expiring' && <span className="dim">Expires </span>}
            <Time value={alert.since} />
          </>
        ) : (
          <span className="dim">—</span>
        )}
      </td>
      <td className="alert-actions">
        {target && (
          <button type="button" className="btn sm outlined" onClick={() => open(target)}>
            {OPEN_LABEL[target.type] ?? 'Open'}
          </button>
        )}
        {dismissed ? (
          <button type="button" className="btn ghost sm" onClick={() => restoreAlert(alert.id)}>
            Restore
          </button>
        ) : (
          <button
            type="button"
            className="btn ghost sm"
            title="Hide it in this browser until it clears"
            onClick={() => dismissAlert(alert.id)}
          >
            Dismiss
          </button>
        )}
      </td>
    </tr>
  );
}

function AlertTable({
  alerts,
  dismissed,
  onClear,
}: {
  alerts: Alert[];
  dismissed?: boolean;
  onClear?: () => void;
}) {
  return (
    <div className="panel alerts-table" id={dismissed ? 'alerts-dismissed' : 'alerts-list'}>
      <div style={{ overflowX: 'auto' }}>
        <table className="grid">
          <thead>
            <tr>
              <th>Alert</th>
              <th>Check</th>
              <th>Affects</th>
              <th>Since</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          {SEVERITIES.map(({ id, label }) => {
            const items = alerts.filter((a) => a.severity === id);
            if (!items.length) return null;
            return (
              <tbody key={id} id={dismissed ? undefined : 'alerts-' + id} data-severity={id}>
                <tr className="alerts-group">
                  <th colSpan={COLUMNS} scope="colgroup">
                    <span className={'sev ' + id}>{label}</span> <span className="count">{items.length}</span>
                  </th>
                </tr>
                {items.map((a) => (
                  <AlertRow key={a.id} alert={a} dismissed={dismissed} />
                ))}
              </tbody>
            );
          })}
          {!alerts.length && (
            <tbody>
              <tr className="no-matches">
                <td colSpan={COLUMNS}>
                  No alerts match these filters.{' '}
                  {onClear && (
                    <button type="button" className="btn ghost sm" onClick={onClear}>
                      Clear filters
                    </button>
                  )}
                </td>
              </tr>
            </tbody>
          )}
        </table>
      </div>
    </div>
  );
}

export function AlertsPage() {
  const navigate = useNavigate();
  const params = useParams();
  const [search, setSearch] = useSearchParams();
  const tab = ALERT_TABS.find((t) => t.id === params.tab);
  const { query, active: everything, dismissed: allDismissed } = useAlertFeed();
  const [text, setText] = useState('');
  const [affects, setAffects] = useState('');

  const shown = search.get('severity') ?? '';
  const showing: Severity | 'dismissed' | '' =
    shown === 'dismissed' || SEVERITIES.some((s) => s.id === shown) ? (shown as Severity | 'dismissed') : '';
  const setShowing = (next: string) =>
    setSearch(
      (p) => {
        if (next) p.set('severity', next);
        else p.delete('severity');
        return p;
      },
      { replace: true },
    );

  const inCheck = (a: Alert) => !tab || (tab.kinds as string[]).includes(a.kind);
  const needle = text.trim().toLowerCase();
  const matches = (a: Alert) =>
    (!affects || (a.target ? a.target.type === affects : affects === SERVER)) &&
    (!needle ||
      [a.title, a.detail, a.target?.name ?? '', checkLabel(a)].some((s) => s.toLowerCase().includes(needle)));
  // everything but the severity row narrows these, so each count says what picking it would show
  const active = everything.filter(inCheck).filter(matches);
  const dismissed = allDismissed.filter(inCheck).filter(matches);
  const rows =
    showing === 'dismissed' ? dismissed : showing ? active.filter((a) => a.severity === showing) : active;
  const filtered = needle !== '' || affects !== '' || showing !== '';
  const clear = () => {
    setText('');
    setAffects('');
    setShowing('');
  };

  // the Affects choices: only what something in this check is about
  const scope = [...everything, ...allDismissed].filter(inCheck);
  const types = (Object.keys(AFFECTS) as TargetType[]).filter((t) => scope.some((a) => a.target?.type === t));
  const aboutServer = scope.some((a) => !a.target);

  const of = (kinds?: string[]) => everything.filter((a) => !kinds || kinds.includes(a.kind));

  // a tab per check, each with its count - highlighted while it has something to report, red while any is critical
  const checkTab = (id: string, label: string, alerts: Alert[]) => (
    <button
      key={id || 'all'}
      type="button"
      role="tab"
      aria-selected={(tab?.id ?? '') === id}
      className={'minitab' + ((tab?.id ?? '') === id ? ' active' : '')}
      onClick={() => {
        setAffects('');
        navigate({ pathname: id ? '/alerts/' + id : '/alerts', search: '?' + search });
      }}
    >
      {label}
      {query.data ? (
        <span
          className={
            'n' +
            (alerts.length ? ' on' : '') +
            (alerts.some((a) => a.severity === 'critical') ? ' critical' : '')
          }
        >
          {alerts.length}
        </span>
      ) : null}
    </button>
  );

  const segButton = (id: string, label: string, n: number, tone?: string) => (
    <button
      key={id || 'all'}
      type="button"
      aria-pressed={showing === id}
      className={(showing === id ? 'on' : '') + (tone ? ' ' + tone : '')}
      onClick={() => setShowing(id)}
    >
      {label}
      {query.data ? <span className={'n' + (n && tone ? ' on' : '')}>{n}</span> : null}
    </button>
  );

  let body: React.ReactNode;
  if (query.isPending) {
    body = <Loading text="Checking…" />;
  } else if (query.isError) {
    body = (
      <div className="panel">
        <div className="empty">
          <strong>Couldn’t check for alerts</strong>
          <span>{query.error.message}</span>
          <button type="button" className="btn sm" onClick={() => void query.refetch()}>
            Retry
          </button>
        </div>
      </div>
    );
  } else if (!everything.filter(inCheck).length && !allDismissed.filter(inCheck).length) {
    body = (
      <div className="panel" id="alerts-clear">
        <div className="empty">
          <strong>All clear</strong>
          <span>
            {tab ? 'Nothing to report from this check right now.' : 'Nothing needs your attention right now.'}
          </span>
        </div>
      </div>
    );
  } else if (!filtered && !active.length) {
    body = (
      <div className="panel" id="alerts-clear">
        <div className="empty">
          <strong>All clear</strong>
          <span>
            {`Nothing ${tab ? 'from this check ' : ''}needs your attention right now - ${dismissed.length} dismissed in this browser.`}
          </span>
          <button type="button" className="btn sm" onClick={() => setShowing('dismissed')}>
            Show dismissed
          </button>
        </div>
      </div>
    );
  } else {
    body = (
      <AlertTable alerts={rows} dismissed={showing === 'dismissed'} onClear={filtered ? clear : undefined} />
    );
  }

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <PageTitle tab>Alerts</PageTitle>
          <span className="sub">
            What needs attention now, checked every minute. Each clears by itself once its cause does.
            {query.data ? (
              <>
                {' Last checked '}
                <Time value={query.data.checked_at} />.
              </>
            ) : null}
          </span>
        </div>
        <span className="spacer" />
        <button id="refresh-alerts" type="button" className="btn" onClick={() => void query.refetch()}>
          Check now
        </button>
      </div>
      <div className="minitabs alerts-tabs" role="tablist" aria-label="Checks">
        {checkTab('', 'All', of())}
        {ALERT_TABS.map((t) => checkTab(t.id, t.label, of(t.kinds)))}
      </div>
      <div className="alerts-bar" role="group" aria-label="Filter alerts">
        <div className="seg alerts-severity" role="group" aria-label="Severity">
          {segButton('', 'All', active.length)}
          {SEVERITIES.map((s) =>
            segButton(s.id, s.label, active.filter((a) => a.severity === s.id).length, s.id),
          )}
          {(dismissed.length > 0 || showing === 'dismissed') &&
            segButton('dismissed', 'Dismissed', dismissed.length)}
        </div>
        <input
          id="alerts-search"
          className="search"
          type="search"
          placeholder="Search alerts…"
          aria-label="Search alerts"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <select
          id="alerts-affects"
          aria-label="Affects"
          value={affects}
          onChange={(e) => setAffects(e.target.value)}
        >
          <option value="">Affects anything</option>
          {types.map((t) => (
            <option key={t} value={t}>
              {AFFECTS[t].many}
            </option>
          ))}
          {aboutServer && <option value={SERVER}>The server</option>}
          {affects && !types.includes(affects as TargetType) && affects !== SERVER && (
            <option value={affects}>{AFFECTS[affects as TargetType]?.many ?? affects}</option>
          )}
        </select>
        {filtered && (
          <button type="button" className="btn ghost sm" onClick={clear}>
            Clear filters
          </button>
        )}
        <span className="spacer" />
        {query.data && (
          <span className="table-count" aria-live="polite">
            {`${rows.length} ${rows.length === 1 ? 'alert' : 'alerts'}`}
          </span>
        )}
      </div>
      {tab && <p className="alerts-about">{tab.about}</p>}
      {body}
    </>
  );
}
