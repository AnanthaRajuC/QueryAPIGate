import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';

import { ApiError, api, unwrap } from '@/api/client';
import { useCan } from '@/app/data';
import { Loading, useFeedback } from '@/app/feedback';
import { Time } from '@/components/Time';
import { SourceForm } from '@/features/cdcsources/CdcSourcesPage';
import { ConnectionForm } from '@/features/connections/ConnectionsPage';
import { DestinationForm } from '@/features/exports/DestinationsPage';
import { WebhookForm } from '@/features/webhooks/WebhooksPage';

import { AGENT_DAYS, plural, useConnectionDetail, type Connected, type SettingRow } from './connected';
import { SetupForm } from './SetupForm';

// One connected thing, in full: what it points at, how it's doing and what uses it - with a test, and its form to change
// it. Never a secret: a password is "stored", or the ${VAR} it's read from.

type Of<K extends Connected['detail']['kind']> = Extract<Connected['detail'], { kind: K }>;
type Fact = [label: string, value: ReactNode] | null | false | undefined | '';

const MASK = '********';
const secret = (value: string | null | undefined) =>
  !value ? 'None' : value === MASK ? 'Stored, not shown' : <code>{value}</code>;

function Facts({ facts }: { facts: Fact[] }) {
  return (
    <dl className="ig-facts">
      {facts
        .filter((f): f is [string, ReactNode] => Boolean(f))
        .map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
    </dl>
  );
}

function Names({ names, to }: { names: string[]; to: (name: string) => string }) {
  const { closeDrawer } = useFeedback();
  const [all, setAll] = useState(false);
  if (!names.length) return <span className="dim">Nothing yet</span>;
  const shown = all ? names : names.slice(0, 10);
  return (
    <ul className="ig-names">
      {shown.map((name) => (
        <li key={name}>
          <Link to={to(name)} onClick={closeDrawer}>
            {name}
          </Link>
        </li>
      ))}
      {names.length > shown.length && (
        <li>
          <button type="button" className="btn ghost sm" onClick={() => setAll(true)}>
            {names.length - shown.length} more
          </button>
        </li>
      )}
    </ul>
  );
}

/** The drawer's foot: a test, where there is one to run, what manages it, and its form. */
function Foot({
  test,
  page,
  edit,
}: {
  test?: () => Promise<string>;
  page: { to: string; label: string };
  edit?: { label: string; title: string; kicker?: string; form: ReactNode };
}) {
  const { closeDrawer, openDrawer } = useFeedback();
  const run = useMutation({ mutationFn: async () => test!() });
  return (
    <>
      {(run.isSuccess || run.isError) && (
        <p role="status" className={run.isSuccess ? 'test-ok' : 'test-fail'}>
          {run.isSuccess
            ? `✓ ${run.data}`
            : '✗ ' +
              run.error.message +
              (run.error instanceof ApiError && run.error.detail ? `: ${run.error.detail}` : '')}
        </p>
      )}
      <div className="form-actions">
        <Link className="btn ghost" to={page.to} onClick={closeDrawer}>
          {page.label}
        </Link>
        {test && (
          <button type="button" className="btn" disabled={run.isPending} onClick={() => run.mutate()}>
            {run.isPending ? 'Testing…' : 'Test'}
          </button>
        )}
        {edit && (
          <button
            type="button"
            className="btn primary"
            onClick={() => openDrawer({ title: edit.title, kicker: edit.kicker, content: edit.form })}
          >
            {edit.label}
          </button>
        )}
      </div>
    </>
  );
}

// The driver options shown, a secret in one masked by the server (a JDBC URL's password); any other is only named.
const SHOWN_OPTIONS: Record<string, string> = {
  allowed_paths: 'May read',
  storage: 'Storage',
  region: 'Region',
  endpoint: 'Endpoint',
  account_id: 'Account ID',
  url_style: 'URL style',
  use_ssl: 'HTTPS',
  auto_views: 'A view per file',
  views: 'Views',
  sslmode: 'TLS mode',
  auth_source: 'Auth database',
  schema: 'Schema',
  jdbc_url: 'JDBC URL',
  jar: 'Driver jar',
  driver_class: 'Driver class',
};

function option(name: string, value: unknown): ReactNode {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (name === 'views' && value && typeof value === 'object') return Object.keys(value).join(', ');
  if (Array.isArray(value))
    return value.map((v) => (
      <div key={String(v)} className="mono">
        {String(v)}
      </div>
    ));
  return <span className="mono">{String(value)}</span>;
}

function ConnectionDetails({ detail }: { detail: Of<'connection'> }) {
  const can = useCan();
  const c = detail.connection;
  const saved = useConnectionDetail(c.name);
  if (saved.isPending) return <Loading />;
  const full = saved.data?.data;
  const options = Object.entries(full?.options ?? {}).filter(([, v]) => v !== null && v !== '');
  const others = options.filter(([k]) => !(k in SHOWN_OPTIONS)).map(([k]) => k);
  const u = c.usage;
  return (
    <div className="form">
      {saved.isError && <div className="hint">{saved.error.message}</div>}
      <Facts
        facts={[
          ['Status', c.active ? 'Active' : 'Inactive: queries on it are refused'],
          ['Type', <span className="tag">{c.db}</span>],
          c.host ? ['Host', <span className="mono">{c.host}</span>] : null,
          c.port != null && c.port !== '' ? ['Port', <span className="mono">{c.port}</span>] : null,
          c.database && c.database !== ':memory:'
            ? ['Database', <span className="mono">{c.database}</span>]
            : null,
          c.user ? ['User', <span className="mono">{c.user}</span>] : null,
          full && (c.host || full.password) ? ['Password', secret(full.password)] : null,
          ...options
            .filter(([k]) => k in SHOWN_OPTIONS)
            .map(([k, v]): Fact => [SHOWN_OPTIONS[k]!, option(k, v)]),
          others.length > 0 && ['Other options', <span className="mono">{others.join(', ')}</span>],
          ['Created', <Time value={c.created_at} />],
          ['Last modified', <Time value={c.updated_at} />],
          [
            'Since the server started',
            u.queries
              ? [
                  plural(u.queries, 'query', 'queries'),
                  `${u.errors.toLocaleString()} failed`,
                  u.avg_duration_ms != null && `${u.avg_duration_ms} ms on average`,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : 'Not queried',
          ],
          [
            'Saved queries',
            <Names names={detail.queries} to={(name) => `/queries/${encodeURIComponent(name)}`} />,
          ],
        ]}
      />
      <Foot
        test={
          can('connections.write')
            ? async () => {
                const r = unwrap(await api.POST('/api/v1/connections/test', { body: { name: c.name } }));
                return 'Connected' + (r.elapsed_ms !== undefined ? ` (${r.elapsed_ms} ms)` : '');
              }
            : undefined
        }
        page={{ to: '/connections', label: 'All connections' }}
        edit={
          can('connections.write')
            ? {
                label: 'Edit',
                title: 'Edit connection',
                kicker: c.name,
                form: <ConnectionForm key={c.name} name={c.name} />,
              }
            : undefined
        }
      />
    </div>
  );
}

function DestinationDetails({ detail }: { detail: Of<'destination'> }) {
  const can = useCan();
  const d = detail.destination;
  return (
    <div className="form">
      <Facts
        facts={[
          ['Writes under', <span className="mono">{d.url}</span>],
          d.region && ['Region', d.region],
          d.endpoint && ['Endpoint', <span className="mono">{d.endpoint}</span>],
          d.account_id && ['Account ID', <span className="mono">{d.account_id}</span>],
          d.user && ['Access key ID', <span className="mono">{d.user}</span>],
          d.user && ['Secret access key', secret(d.password)],
          ['Created', <Time value={d.created_at} />],
          ['Last modified', <Time value={d.updated_at} />],
          ['Exports', <Names names={detail.exports} to={() => '/exports'} />],
        ]}
      />
      <Foot
        test={
          can('destinations.write')
            ? async () => {
                const r = unwrap(
                  await api.POST('/api/v1/destinations/{name}/test', { params: { path: { name: d.name } } }),
                );
                return `Wrote ${r.object} (${r.elapsed_ms} ms)`;
              }
            : undefined
        }
        page={{ to: '/destinations', label: 'All destinations' }}
        edit={
          can('destinations.write')
            ? {
                label: 'Edit',
                title: 'Edit destination',
                kicker: d.name,
                form: <DestinationForm key={d.name} name={d.name} />,
              }
            : undefined
        }
      />
    </div>
  );
}

function WebhookDetails({ detail }: { detail: Of<'webhook'> }) {
  const can = useCan();
  const w = detail.webhook;
  const d = w.delivery;
  return (
    <div className="form">
      <Facts
        facts={[
          ['Status', !w.active ? 'Paused' : d.failing ? 'Failing' : 'Active'],
          ['Sends to', <span className="mono">{w.url}</span>],
          w.description && ['Description', w.description],
          ['Events', w.types.join(', ')],
          w.as_key && ['Sees what this key sees', <span className="mono">{w.as_key}</span>],
          ['Delivered', (d.delivered ?? 0).toLocaleString()],
          ['Last delivered', <Time value={d.last_delivered_at} />],
          d.last_error && ['Last error', d.last_error],
          ['Created', <Time value={w.created_at} />],
        ]}
      />
      <Foot
        page={{ to: '/webhooks', label: 'All webhooks' }}
        edit={
          can('webhooks.write')
            ? {
                label: 'Edit',
                title: 'Edit webhook',
                kicker: w.name,
                form: <WebhookForm key={w.name} name={w.name} />,
              }
            : undefined
        }
      />
    </div>
  );
}

function CdcDetails({ detail }: { detail: Of<'cdc'> }) {
  const can = useCan();
  const s = detail.source;
  return (
    <div className="form">
      <Facts
        facts={[
          ['Connection', <span className="mono">{s.connection}</span>],
          ['Debezium server name', <span className="mono">{s.server_name}</span>],
          ['Posts to', <span className="mono">{s.ingest_path}</span>],
          ['Last post', <Time value={s.last_received_at} fallback="Never reached" />],
          s.managed_by && ['Set in', <code>{s.managed_by}</code>],
          s.created_at && ['Created', <Time value={s.created_at} />],
        ]}
      />
      <Foot
        page={{ to: '/cdc-sources', label: 'All CDC sources' }}
        edit={
          can('connections.write') && !s.managed_by
            ? {
                label: 'Edit',
                title: 'Edit CDC source',
                kicker: s.name,
                form: <SourceForm key={s.name} name={s.name} />,
              }
            : undefined
        }
      />
    </div>
  );
}

function AgentDetails({ detail }: { detail: Of<'agent'> }) {
  const a = detail.agent;
  return (
    <div className="form">
      <p className="d-desc">What this caller did over MCP in the last {AGENT_DAYS} days.</p>
      <Facts
        facts={[
          ['Calls', a.calls.toLocaleString()],
          ['Failed or refused', a.errors.toLocaleString()],
          ['Rows read', a.rows.toLocaleString()],
          ['Last seen', <Time value={a.last_seen} />],
          ['Connections', a.connections.join(', ') || '—'],
          [
            'Saved queries',
            <Names names={Object.keys(a.queries)} to={(name) => `/queries/${encodeURIComponent(name)}`} />,
          ],
        ]}
      />
      <Foot page={{ to: '/agents', label: 'All agents' }} />
    </div>
  );
}

/** How the audit log's stream to the SIEM is doing. */
function SiemDelivery() {
  const delivery = useQuery({
    queryKey: ['audit', 'delivery'],
    queryFn: async () => unwrap(await api.GET('/api/v1/audit/delivery')).items,
    retry: false,
  });
  const syslog = delivery.data?.find((d) => d.output === 'syslog');
  if (!syslog) return null;
  return (
    <Facts
      facts={[
        ['Waiting to be sent', plural(syslog.behind ?? 0, 'entry', 'entries')],
        ['Last delivered', <Time value={syslog.last_delivered_at} fallback="Nothing yet" />],
        syslog.last_error && ['Last error', syslog.last_error],
      ]}
    />
  );
}

function SettingDetails({ connected, detail }: { connected: Connected; detail: Of<'setting'> }) {
  const can = useCan();
  const setup = connected.item.actions.find((a) => a.type === 'setup')!;
  const value = (r: SettingRow) =>
    r.source === 'default' ? <span className="dim">{r.value} (default)</span> : r.value;
  const used = detail.instances;
  return (
    <div className="form">
      <p className="d-desc">
        Set in the server’s environment, and read when it starts.
        {used && !used.some((i) => i.this) && ' Another instance on this store uses it; this one doesn’t.'}
      </p>
      <Facts
        facts={[
          ...detail.rows.map((r): Fact => [
            r.label,
            <>
              {value(r)} <code className="dim">{r.env}</code>
            </>,
          ]),
          used && !detail.rows.length && ['URL', <code>{connected.where}</code>],
          used && [
            `Used by ${plural(used.length, 'instance')}`,
            <>
              {used.map((i) => (
                <div key={i.id}>
                  {i.role} on {i.host} · pid {i.pid} · {i.version}
                  {i.this && <span className="dim"> · this one</span>}
                </div>
              ))}
            </>,
          ],
        ]}
      />
      {connected.item.id === 'siem' && can('observe') && <SiemDelivery />}
      <Foot
        page={{ to: '/settings', label: 'All settings' }}
        edit={{
          label: 'Change',
          title: `Set up ${connected.item.name}`,
          form: <SetupForm key={connected.item.id} item={connected.item} setup={setup} rows={detail.rows} />,
        }}
      />
    </div>
  );
}

export function ConnectedDetails({ connected }: { connected: Connected }) {
  const { detail } = connected;
  switch (detail.kind) {
    case 'connection':
      return <ConnectionDetails detail={detail} />;
    case 'destination':
      return <DestinationDetails detail={detail} />;
    case 'webhook':
      return <WebhookDetails detail={detail} />;
    case 'cdc':
      return <CdcDetails detail={detail} />;
    case 'agent':
      return <AgentDetails detail={detail} />;
    case 'setting':
      return <SettingDetails connected={connected} detail={detail} />;
  }
}
