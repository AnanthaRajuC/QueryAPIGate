import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';

import { api, unwrap, type Schemas } from '@/api/client';
import { Loading } from '@/app/feedback';
import { PageTitle } from '@/components/PageTitle';
import { Time } from '@/components/Time';

// Security posture (GET /api/v1/security/posture, posture.py): what could be safer, check by check, each with what it
// found and what to change - and a score. Read from what the server holds, never a database, so it answers at once.
// Failed checks first, then what only its operator can check, then the passing ones, folded away.

type Check = Schemas['PostureCheck'];
type Item = Check['items'][number];

const SEVERITY_LABEL: Record<Check['severity'], string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

/** Where an item the check found is changed. */
function itemPath(item: Item) {
  switch (item.type) {
    case 'key':
      return `/api-keys/${encodeURIComponent(item.name)}`;
    case 'query':
      return `/queries/${encodeURIComponent(item.name)}`;
    case 'role':
      return '/roles';
    case 'connection':
      return '/connections';
    case 'admin':
      return '/administrators';
    default:
      return null; // a setting: an environment variable, changed where the server runs
  }
}

function Items({ items }: { items: Item[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, 8);
  return (
    <ul className="posture-items">
      {shown.map((item, i) => {
        const path = itemPath(item);
        return (
          <li key={`${item.type}:${item.name}:${i}`}>
            {path ? (
              <Link to={path} className="mono">
                {item.name}
              </Link>
            ) : (
              <code>{item.name}</code>
            )}
            {item.note ? <span className="dim"> · {item.note}</span> : null}
          </li>
        );
      })}
      {items.length > shown.length && (
        <li>
          <button type="button" className="btn ghost sm" onClick={() => setAll(true)}>
            {items.length - shown.length} more
          </button>
        </li>
      )}
    </ul>
  );
}

function CheckRow({ check }: { check: Check }) {
  return (
    <div className={'posture-row ' + check.status} data-check={check.id}>
      {check.status === 'pass' ? (
        <span className="sev pass" aria-label="Passed">
          Pass
        </span>
      ) : (
        <span className={'sev ' + check.severity}>{SEVERITY_LABEL[check.severity]}</span>
      )}
      <div className="posture-what">
        <strong>{check.title}</strong>
        <span className="posture-summary">{check.summary}</span>
        {check.status !== 'pass' && check.items.length > 0 && <Items items={check.items} />}
        {check.status !== 'pass' && check.fix && (
          <span className="posture-fix">
            <b>{check.status === 'manual' ? 'Check: ' : 'Fix: '}</b>
            {check.fix}
          </span>
        )}
      </div>
      {check.scope === 'server' ? <span className="posture-scope">server</span> : <span />}
    </div>
  );
}

function Group({ id, title, checks }: { id: string; title: string; checks: Check[] }) {
  if (!checks.length) return null;
  return (
    <div className="panel posture-group" id={'posture-' + id}>
      <h2>
        {title} <span className="count">{checks.length}</span>
      </h2>
      {checks.map((c) => (
        <CheckRow key={c.id} check={c} />
      ))}
    </div>
  );
}

export function SecurityPosturePage() {
  const query = useQuery({
    queryKey: ['security-posture'],
    queryFn: async () => unwrap(await api.GET('/api/v1/security/posture')),
  });
  const [showPassing, setShowPassing] = useState(false);
  const data = query.data;

  let body: React.ReactNode;
  if (query.isPending) {
    body = <Loading text="Checking…" />;
  } else if (query.isError) {
    body = (
      <div className="panel">
        <div className="empty">
          <strong>Couldn’t check the security posture</strong>
          <span>{query.error.message}</span>
          <button type="button" className="btn sm" onClick={() => void query.refetch()}>
            Retry
          </button>
        </div>
      </div>
    );
  } else {
    const of = (status: Check['status']) => data!.checks.filter((c) => c.status === status);
    const passing = of('pass');
    body = (
      <>
        <div className={'panel posture-score grade-' + data!.grade} id="posture-score">
          <div className="posture-grade" aria-label={`Grade ${data!.grade}`}>
            {data!.grade}
          </div>
          <div className="posture-number">
            <span className="mono">{data!.score}</span>
            <span className="dim">/100</span>
          </div>
          <div className="posture-counts">
            <span>
              <b>{data!.counts.fail}</b> to fix
            </span>
            <span>
              <b>{data!.counts.manual}</b> to check yourself
            </span>
            <span>
              <b>{data!.counts.pass}</b> passing
            </span>
          </div>
        </div>
        {data!.counts.fail === 0 && (
          <div className="panel" id="posture-clear">
            <div className="empty">
              <strong>Nothing to fix</strong>
              <span>Every check this server can make passes.</span>
            </div>
          </div>
        )}
        <Group id="fail" title="To fix" checks={of('fail')} />
        <Group id="manual" title="Check yourself" checks={of('manual')} />
        {passing.length > 0 && (
          <div className="posture-passing">
            <button type="button" className="btn ghost sm" onClick={() => setShowPassing((s) => !s)}>
              {`${passing.length} passing · ${showPassing ? 'Hide' : 'Show'}`}
            </button>
            {showPassing && <Group id="pass" title="Passing" checks={passing} />}
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <PageTitle tab>Security posture</PageTitle>
          <span className="sub">
            What could be safer, check by check, with what to change - read from what this server holds, never
            a database.
            {data ? (
              <>
                {' Last checked '}
                <Time value={data.checked_at} />.
              </>
            ) : null}
          </span>
        </div>
        <span className="spacer" />
        <button id="refresh-posture" type="button" className="btn" onClick={() => void query.refetch()}>
          Check again
        </button>
      </div>
      {body}
    </>
  );
}
