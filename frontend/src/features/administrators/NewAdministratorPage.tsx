import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';

import { ApiError, api, apiJson, unwrap, type Schemas } from '@/api/client';
import { useMe, useWorkspaces } from '@/app/data';
import { Field, Loading, useFeedback } from '@/app/feedback';
import { useSession } from '@/auth/session';
import { PageTitle } from '@/components/PageTitle';
import { SecretReveal } from '@/features/access/forms';
import { Cautions, FormTabs, SummaryFacts } from '@/features/access/newForm';
import { useFormTabs } from '@/features/access/newFormTabs';

import { ADMIN_ROLES, AREAS, DATA_ROLES, levelIn, roleName, type AdminRole } from './roleReach';

// New administrator, as a screen of its own (/administrators/new) - the drawer held a name, a role and an email; this
// sets up the whole of an administrator's access at once, in tabs: who they are, their server-wide role (or none), a
// role in each workspace, what that lets them do, which databases it reaches, and their first token. Beside the tabs,
// a summary kept up to date as the form changes, with Create under it. Create makes the administrator, issues their
// first token (shown here, once), then gives them their workspace roles - one call each, as the Workspaces screen
// does; if one fails, the screen says which, and the rest stand.

type Administrator = Schemas['Administrator'];
type Token = Schemas['AdminTokenCreated'];
type Connection = { name: string; db?: string | null; active?: boolean };

const NAME_HINT = 'A person (alice) or a pipeline (ci-deploy). Shown in the audit log.';
const TOKEN_HINT =
  'Store this now — it cannot be shown again. Paste it into the API key box at the bottom of the sidebar, or send ' +
  'it as the X-API-Key header.';
const TOKEN_DAYS = [
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: 180, label: '180 days' },
  { days: 365, label: 'A year' },
  { days: 0, label: 'Never - not advised' },
];
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** Every workspace's connections, for the Data access tab - each asked in its own workspace, /w/<name>/... */
function useWorkspaceConnections(names: string[]) {
  return useQueries({
    queries: names.map((ws) => ({
      queryKey: ['workspaces', ws, 'connections'],
      queryFn: async () =>
        (await apiJson<{ items: Connection[] }>(`/w/${encodeURIComponent(ws)}/api/v1/connections`)).items,
      retry: false,
    })),
  });
}

interface Created {
  admin: Administrator;
  token: Token | null;
  failures: string[];
}

export function NewAdministratorPage() {
  const navigate = useNavigate();
  const client = useQueryClient();
  const { showError } = useFeedback();
  const me = useMe();
  const session = useSession();
  const workspaces = useWorkspaces(Boolean(me.data));
  const names = (workspaces.data ?? []).map((w) => w.name);
  const connections = useWorkspaceConnections(names);

  const [adminName, setAdminName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<AdminRole | ''>('developer');
  const [memberships, setMemberships] = useState<Record<string, AdminRole>>({});
  const [linkSso, setLinkSso] = useState(false);
  const [tokenDays, setTokenDays] = useState(90);
  const [tokenLabel, setTokenLabel] = useState('first token');
  const [issueToken, setIssueToken] = useState(true);
  const [created, setCreated] = useState<Created | null>(null);
  const { tab, setTab, reveal } = useFormTabs('account');

  const serverWide = role !== '';
  // with a server-wide role, it applies in every workspace; memberships matter only without one (admins.py
  // permission_for), so they're neither shown as chosen nor sent
  const chosen = serverWide ? {} : memberships;
  const reach: [string, AdminRole | null][] = serverWide
    ? names.map((ws) => [ws, role])
    : names.map((ws) => [ws, chosen[ws] ?? null]);
  const dataIn = reach.filter(([, r]) => r !== null && DATA_ROLES.has(r)).map(([ws]) => ws);

  const save = useMutation({
    mutationFn: async (): Promise<Created> => {
      const name = adminName.trim();
      const admin = unwrap(
        await api.POST('/api/v1/administrators', {
          body: { name, role: serverWide ? role : null, email: email.trim() || null },
        }),
      );
      const failures: string[] = [];
      const fail = (what: string, error: unknown) =>
        failures.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
      for (const [ws, as] of Object.entries(chosen)) {
        try {
          unwrap(
            await api.PUT('/api/v1/workspaces/{name}/members/{admin}', {
              params: { path: { name: ws, admin: name } },
              body: { role: as },
            }),
          );
        } catch (e) {
          fail(`Role in ${ws}`, e);
        }
      }
      if (linkSso) {
        try {
          unwrap(
            await api.PATCH('/api/v1/administrators/{name}', {
              params: { path: { name }, header: {} },
              body: { sso: 'pending' },
            }),
          );
        } catch (e) {
          fail('Link at their next SSO sign-in', e);
        }
      }
      let token: Token | null = null;
      if (issueToken) {
        try {
          token = unwrap(
            await api.POST('/api/v1/administrators/{name}/tokens', {
              params: { path: { name } },
              body: {
                label: tokenLabel.trim() || 'first token',
                expires_at: tokenDays ? inDays(tokenDays) : null,
              },
            }),
          );
        } catch (e) {
          fail('First token', e);
        }
      }
      return { admin, token, failures };
    },
    onSuccess: (result) => {
      showError('');
      void client.invalidateQueries({ queryKey: ['administrators'] });
      void client.invalidateQueries({ queryKey: ['workspaces'] });
      setCreated(result);
      window.scrollTo?.(0, 0);
    },
    onError: (error) => {
      if (error instanceof ApiError) showError(error.message, { status: error.status });
      else showError((error as Error).message);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!adminName.trim()) {
      showError('A name is required.', { errors: { name: 'This field is required' } });
      reveal('a-name');
      return;
    }
    if (linkSso && !email.trim()) {
      showError('Linking their SSO sign-in needs their email.', { errors: { email: 'Required to link' } });
      reveal('a-email');
      return;
    }
    save.mutate();
  };

  const head = (
    <div className="page-head">
      <div className="titles">
        <Link to="/administrators" className="sub">
          ← Administrators
        </Link>
        <PageTitle>New administrator</PageTitle>
        <span className="sub">
          Someone who manages this server: their role here, a role in each workspace, and their first admin
          token.
        </span>
      </div>
    </div>
  );

  if (created) {
    const done = () => navigate('/administrators');
    return (
      <>
        {head}
        <section className="panel newkey-created" aria-label="Administrator created">
          <div className="panel-bar">
            <h2>
              Created <span className="mono">{created.admin.name}</span>
            </h2>
          </div>
          {created.failures.length > 0 && (
            <ul className="newkey-cautions newadm-failed" aria-label="Not done">
              {created.failures.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          )}
          {created.token ? (
            <SecretReveal
              secret={created.token.secret}
              label={`Admin token for ${created.token.admin}${created.token.expires_at ? ` (expires ${created.token.expires_at})` : ''}`}
              hint={TOKEN_HINT}
              onDone={done}
            />
          ) : (
            <div className="form">
              <p className="hint">
                No token issued{linkSso ? ': they sign in through SSO' : ''}. Issue one from their row on
                Administrators when they need it.
              </p>
              <div className="form-actions">
                <button type="button" className="btn primary" onClick={done}>
                  Done
                </button>
              </div>
            </div>
          )}
        </section>
      </>
    );
  }

  const setMembership = (ws: string, value: string) =>
    setMemberships((prev) => {
      const next = { ...prev };
      if (value) next[ws] = value as AdminRole;
      else delete next[ws];
      return next;
    });

  const roleChoice = (value: AdminRole | '', label: string, text: string) => (
    <label key={value || 'none'} className={'newadm-role' + (role === value ? ' on' : '')}>
      <input
        type="radio"
        name="a-role"
        value={value}
        checked={role === value}
        onChange={() => setRole(value)}
      />
      <span>
        <strong>{label}</strong>
        <span className="hint">{text}</span>
      </span>
    </label>
  );

  const scopes: { scope: string; role: AdminRole; serverWide: boolean }[] = serverWide
    ? [{ scope: 'Server-wide, every workspace', role: role, serverWide: true }]
    : Object.entries(chosen)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([ws, r]) => ({ scope: ws, role: r, serverWide: false }));

  const tabs = [
    {
      id: 'account',
      title: 'Account',
      sub: 'Who they are. Their name is what the audit log shows for everything they do.',
      body: (
        <>
          <div className="newkey-row">
            <Field id="a-name" label="Name" hint={NAME_HINT}>
              <input
                id="a-name"
                value={adminName}
                placeholder="alice"
                autoComplete="off"
                spellCheck={false}
                autoFocus
                onChange={(e) => setAdminName(e.target.value)}
              />
            </Field>
            <Field id="a-email" label="Email" hint="Optional - needed to link an SSO sign-in.">
              <input
                id="a-email"
                type="email"
                value={email}
                autoComplete="off"
                onChange={(e) => setEmail(e.target.value)}
              />
            </Field>
          </div>
        </>
      ),
    },
    {
      id: 'role',
      title: 'Server-wide role',
      sub: 'A server-wide role applies in every workspace, now and later. None: only the workspace roles you give them next.',
      badge: serverWide ? roleName(role) : 'None',
      body: (
        <fieldset className="newadm-roles">
          <legend>Server-wide role</legend>
          {ADMIN_ROLES.map((r) => roleChoice(r.value, r.label, r.text))}
          {roleChoice(
            '',
            'None - workspaces only',
            'nothing outside the workspaces they are given a role in - the least they need',
          )}
        </fieldset>
      ),
    },
    {
      id: 'workspaces',
      title: 'Workspaces',
      sub: serverWide
        ? `As a server-wide ${roleName(role)} they are ${roleName(role)} in every workspace: a role in one would change nothing. Choose None on Server-wide role to give them roles workspace by workspace.`
        : 'A role in a workspace reaches that workspace alone: its connections, queries, keys and exports.',
      badge: serverWide ? 'all' : Object.keys(chosen).length,
      body: workspaces.isPending ? (
        <Loading text="Loading workspaces…" />
      ) : workspaces.isError ? (
        <p className="hint">{workspaces.error.message}</p>
      ) : (
        <table className="grid newadm-ws" aria-label="Their role in each workspace">
          <thead>
            <tr>
              <th>Workspace</th>
              <th>Description</th>
              <th>Their role</th>
            </tr>
          </thead>
          <tbody>
            {(workspaces.data ?? []).map((w) => (
              <tr key={w.name} data-name={w.name}>
                <td className="mono">{w.name}</td>
                <td className={w.description ? undefined : 'dim'}>{w.description || '—'}</td>
                <td>
                  <select
                    aria-label={`Role in ${w.name}`}
                    value={serverWide ? role : (memberships[w.name] ?? '')}
                    disabled={serverWide}
                    onChange={(e) => setMembership(w.name, e.target.value)}
                  >
                    <option value="">No access</option>
                    {ADMIN_ROLES.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ),
    },
    {
      id: 'can',
      title: 'What they can do',
      sub: 'What their roles allow, area by area. A workspace role never reaches the server’s own settings, administrators or workspaces.',
      body: scopes.length ? (
        <table className="grid newadm-can" aria-label="What they can do">
          <thead>
            <tr>
              <th>Area</th>
              {scopes.map((s) => (
                <th key={s.scope}>
                  <span className={s.serverWide ? undefined : 'mono'}>{s.scope}</span>
                  <span className="dim"> · {roleName(s.role)}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {AREAS.map((a) => (
              <tr key={a.area}>
                <td>{a.area}</td>
                {scopes.map((s) => {
                  const level = levelIn(a, s.role, s.serverWide);
                  return (
                    <td key={s.scope} className={level ? undefined : 'dim'}>
                      {level ?? '—'}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="hint">Nothing yet: give them a server-wide role, or a role in a workspace.</p>
      ),
    },
    {
      id: 'data',
      title: 'Data access',
      sub: 'The databases their roles let them run SQL on - ad-hoc in SQL Studio, and any saved query.',
      badge: dataIn.length || undefined,
      body: (
        <>
          {dataIn.length ? (
            <table className="grid newadm-data" aria-label="Databases they can query">
              <thead>
                <tr>
                  <th>Workspace</th>
                  <th>Connections they can run SQL on</th>
                  <th>Tables</th>
                </tr>
              </thead>
              <tbody>
                {dataIn.map((ws) => {
                  const q = connections[names.indexOf(ws)];
                  let cell: ReactNode;
                  if (!q || q.isPending) cell = <span className="dim">Loading…</span>;
                  else if (q.isError) cell = <span className="dim">{q.error.message}</span>;
                  else if (!q.data.length) cell = <span className="dim">None yet - and any added later</span>;
                  else
                    cell = (
                      <>
                        <span className="mono">{q.data.map((c) => c.name).join(', ')}</span>
                        <span className="dim"> - and any added later</span>
                      </>
                    );
                  return (
                    <tr key={ws}>
                      <td className="mono">{ws}</td>
                      <td>{cell}</td>
                      <td>Every table each connection’s database user can read</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <p className="hint">
              None:{' '}
              {scopes.length ? 'an auditor reads what happened, never rows.' : 'no role gives them any yet.'}
            </p>
          )}
          <div className="newadm-note" role="note">
            <strong>To keep someone to some databases</strong>
            <p>
              An administrator’s data role reaches every connection of each workspace it’s held in - there is
              no per-connection or per-table limit for administrators. Put the connections they may use in a
              workspace of their own and give them a role there alone, or narrow what each connection’s
              database user can read. API keys and roles, for apps and partners, can be limited to connections
              and tables.
            </p>
          </div>
        </>
      ),
    },
    {
      id: 'signin',
      title: 'Sign-in',
      sub: 'How they sign in: an admin token, shown once after they are created - and, with SSO on, their identity provider.',
      body: (
        <>
          <label className="switch">
            <input
              id="a-token"
              type="checkbox"
              checked={issueToken}
              onChange={(e) => setIssueToken(e.target.checked)}
            />
            Issue their first admin token
          </label>
          {issueToken && (
            <div className="newkey-row">
              <Field
                id="a-token-label"
                label="Token label"
                hint="Says what the token is for, in their token list."
              >
                <input
                  id="a-token-label"
                  value={tokenLabel}
                  autoComplete="off"
                  onChange={(e) => setTokenLabel(e.target.value)}
                />
              </Field>
              <Field id="a-token-days" label="Expires after">
                <select
                  id="a-token-days"
                  value={tokenDays}
                  onChange={(e) => setTokenDays(Number(e.target.value))}
                >
                  {TOKEN_DAYS.map((d) => (
                    <option key={d.days} value={d.days}>
                      {d.label}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          )}
          {session.data?.sso && (
            <label className="switch">
              <input
                id="a-sso"
                type="checkbox"
                checked={linkSso}
                onChange={(e) => setLinkSso(e.target.checked)}
              />
              Link at their next SSO sign-in
              <span className="hint">
                — their next sign-in through the identity provider, with a verified email matching theirs, is
                bound to this account, once
              </span>
            </label>
          )}
        </>
      ),
    },
  ];

  const facts: [string, ReactNode][] = [
    ['Name', <span className="mono">{adminName.trim() || '—'}</span>],
    ['Email', email.trim() || '—'],
    ['Server-wide', serverWide ? roleName(role) : 'None'],
    [
      'Workspaces',
      serverWide
        ? `Every one, as ${roleName(role)}`
        : Object.keys(chosen).length
          ? Object.entries(chosen)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([ws, r]) => `${ws} (${roleName(r)})`)
              .join(', ')
          : 'None',
    ],
    ['Runs SQL in', dataIn.length ? dataIn.join(', ') : 'Nowhere'],
    ['Token', issueToken ? (tokenDays ? `Expires in ${tokenDays} days` : 'Never expires') : 'None yet'],
  ];
  const cautions: string[] = [];
  if (role === 'owner') cautions.push('An owner can do everything, including add and remove administrators.');
  if (role === 'admin' || role === 'developer')
    cautions.push(`A server-wide ${roleName(role)} runs SQL on every connection of every workspace.`);
  if (!serverWide && !Object.keys(chosen).length)
    cautions.push('They can do nothing yet: give them a server-wide role, or a role in a workspace.');
  if (issueToken && !tokenDays) cautions.push('A token that never expires stays valid until it is revoked.');
  if (!issueToken && !linkSso) cautions.push('No token and no SSO link: they can’t sign in until given one.');

  return (
    <>
      {head}
      <form className="newkey" noValidate onSubmit={submit} aria-label="New administrator">
        <div className="newkey-main">
          <FormTabs label="New administrator" tabs={tabs} active={tab} onSelect={setTab} />
        </div>
        <aside className="panel newkey-side" aria-label="Summary">
          <div className="panel-bar">
            <h2>Summary</h2>
          </div>
          <dl className="newkey-facts" id="newadmin-summary">
            <SummaryFacts lines={facts} />
          </dl>
          <Cautions cautions={cautions} />
          <div className="newkey-actions">
            <Link to="/administrators" className="btn ghost">
              Cancel
            </Link>
            <button type="submit" className="btn primary" disabled={save.isPending}>
              {save.isPending ? 'Creating…' : 'Create administrator'}
            </button>
          </div>
        </aside>
      </form>
    </>
  );
}
