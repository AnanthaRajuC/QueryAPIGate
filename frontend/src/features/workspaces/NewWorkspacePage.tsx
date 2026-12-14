import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';

import { ApiError, api, unwrap, type Schemas } from '@/api/client';
import { useAdministrators, useCan, useMe } from '@/app/data';
import { Field, Loading, useFeedback } from '@/app/feedback';
import { setWorkspace } from '@/auth/workspace';
import { PageTitle } from '@/components/PageTitle';
import { Cautions, FormTabs, SummaryFacts } from '@/features/access/newForm';
import { useFormTabs } from '@/features/access/newFormTabs';
import { ADMIN_ROLES, AREAS, levelIn, roleName, type AdminRole } from '@/features/administrators/roleReach';

// New workspace, as a screen of its own (/workspaces/new) - the drawer held a name and a description; this sets a
// team up at once, in tabs: the workspace, who belongs to it and as what, what each role lets them do there, and where
// to go once it's made. Beside the tabs, a summary with Create under it. Create makes the workspace, then gives each
// member their role - one call each, as the Members panel does; if one fails, the screen says which.

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

type Then = 'stay' | 'switch' | 'connect';

interface Created {
  workspace: Schemas['Workspace'];
  failures: string[];
}

export function NewWorkspacePage() {
  const navigate = useNavigate();
  const client = useQueryClient();
  const { showError, toast } = useFeedback();
  const me = useMe();
  const can = useCan();
  const admins = useAdministrators(Boolean(me.data) && can('admins.read'));

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [members, setMembers] = useState<Record<string, AdminRole>>({});
  const [then, setThen] = useState<Then>('stay');
  const [created, setCreated] = useState<Created | null>(null);
  const { tab, setTab, reveal } = useFormTabs('workspace');

  const workspaceOnly = (admins.data ?? []).filter((a) => a.role === null);
  const serverWide = (admins.data ?? []).filter((a) => a.role !== null);

  const finish = (ws: string) => {
    if (then === 'stay') {
      navigate(`/workspaces?workspace=${encodeURIComponent(ws)}`);
      return;
    }
    // into the new workspace: everything shown came from this one, so all of it is asked again
    setWorkspace(ws);
    void client.resetQueries();
    navigate(then === 'connect' ? '/integrations/data' : '/');
  };

  const save = useMutation({
    mutationFn: async (): Promise<Created> => {
      const ws = name.trim();
      const workspace = unwrap(
        await api.POST('/api/v1/workspaces', { body: { name: ws, description: description.trim() || null } }),
      );
      const failures: string[] = [];
      for (const [admin, role] of Object.entries(members)) {
        try {
          unwrap(
            await api.PUT('/api/v1/workspaces/{name}/members/{admin}', {
              params: { path: { name: ws, admin } },
              body: { role },
            }),
          );
        } catch (e) {
          failures.push(`${admin} as ${roleName(role)}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return { workspace, failures };
    },
    onSuccess: (result) => {
      showError('');
      void client.invalidateQueries({ queryKey: ['workspaces'] });
      void client.invalidateQueries({ queryKey: ['administrators'] });
      if (result.failures.length) {
        setCreated(result);
        return;
      }
      toast(`Created workspace ${result.workspace.name}`);
      finish(result.workspace.name);
    },
    onError: (error) => {
      if (error instanceof ApiError) showError(error.message, { status: error.status });
      else showError((error as Error).message);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      showError('A name is required.', { errors: { name: 'This field is required' } });
      reveal('w-name');
      return;
    }
    save.mutate();
  };

  const head = (
    <div className="page-head">
      <div className="titles">
        <Link to="/workspaces" className="sub">
          ← Workspaces
        </Link>
        <PageTitle>New workspace</PageTitle>
        <span className="sub">
          A team’s own connections, queries, keys and exports, on this server - out of every other team’s
          reach.
        </span>
      </div>
    </div>
  );

  if (created) {
    return (
      <>
        {head}
        <section className="panel newkey-created" aria-label="Workspace created">
          <div className="panel-bar">
            <h2>
              Created <span className="mono">{created.workspace.name}</span>
            </h2>
          </div>
          <ul className="newkey-cautions newadm-failed" aria-label="Not done">
            {created.failures.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
          <div className="form">
            <p className="hint">Add them from the workspace’s Members panel once the cause is fixed.</p>
            <div className="form-actions">
              <button type="button" className="btn primary" onClick={() => finish(created.workspace.name)}>
                Continue
              </button>
            </div>
          </div>
        </section>
      </>
    );
  }

  const setMember = (admin: string, value: string) =>
    setMembers((prev) => {
      const next = { ...prev };
      if (value) next[admin] = value as AdminRole;
      else delete next[admin];
      return next;
    });
  const chosen = Object.entries(members).sort(([a], [b]) => (a < b ? -1 : 1));
  const owners = chosen.filter(([, r]) => r === 'owner').map(([a]) => a);
  const ws = name.trim();
  const roles = [...new Set(chosen.map(([, r]) => r))].sort(
    (a, b) => ADMIN_ROLES.findIndex((r) => r.value === a) - ADMIN_ROLES.findIndex((r) => r.value === b),
  );

  const thenChoice = (value: Then, label: string, text: string) => (
    <label key={value} className={'newadm-role' + (then === value ? ' on' : '')}>
      <input
        type="radio"
        name="w-then"
        value={value}
        checked={then === value}
        onChange={() => setThen(value)}
      />
      <span>
        <strong>{label}</strong>
        <span className="hint">{text}</span>
      </span>
    </label>
  );

  const tabs = [
    {
      id: 'workspace',
      title: 'Workspace',
      sub: 'Its name is in every path its callers use: /w/<name>/q/…, /w/<name>/api/v1/…',
      body: (
        <>
          <Field
            id="w-name"
            label="Name"
            hint="Letters, digits, “.”, “_” or “-” - e.g. team-a. It can’t be changed later."
          >
            <input
              id="w-name"
              value={name}
              placeholder="team-a"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field id="w-description" label="Description" hint="Optional: whose it is, what it serves.">
            <input id="w-description" value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </>
      ),
    },
    {
      id: 'members',
      title: 'Members',
      sub: 'Administrators with a role in this workspace alone. An owner here manages its members and applies its configuration file.',
      badge: chosen.length,
      body: admins.isPending ? (
        <Loading text="Loading administrators…" />
      ) : admins.isError ? (
        <p className="hint">{admins.error.message}</p>
      ) : (
        <>
          {workspaceOnly.length ? (
            <table className="grid newadm-ws" aria-label="Members and their roles">
              <thead>
                <tr>
                  <th>Administrator</th>
                  <th>Email</th>
                  <th>Role here</th>
                </tr>
              </thead>
              <tbody>
                {workspaceOnly.map((a) => (
                  <tr key={a.name} data-name={a.name}>
                    <td className="mono">
                      {a.name}
                      {!a.active && <span className="dim"> · inactive</span>}
                    </td>
                    <td className={a.email ? undefined : 'dim'}>{a.email ?? '—'}</td>
                    <td>
                      <select
                        aria-label={`Role of ${a.name}`}
                        value={members[a.name] ?? ''}
                        onChange={(e) => setMember(a.name, e.target.value)}
                      >
                        <option value="">Not a member</option>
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
          ) : (
            <p className="hint">
              No administrator is limited to workspaces yet.{' '}
              <Link to="/administrators/new">New administrator</Link> makes one, with a role here.
            </p>
          )}
          {serverWide.length > 0 && (
            <p className="hint" id="w-server-wide">
              Already reach it, through their server-wide role:{' '}
              {serverWide.map((a, i) => (
                <span key={a.name}>
                  {i ? ', ' : ''}
                  <span className="mono">{a.name}</span> ({roleName(a.role)})
                </span>
              ))}
              .
            </p>
          )}
        </>
      ),
    },
    {
      id: 'access',
      title: 'What members can do',
      sub: 'What each role allows inside this workspace. None reaches another workspace, or the server’s own settings and administrators.',
      body: (
        <table className="grid newadm-can" aria-label="What each role can do here">
          <thead>
            <tr>
              <th>Area</th>
              {ADMIN_ROLES.map((r) => (
                <th key={r.value}>
                  {r.label}
                  {roles.includes(r.value) && (
                    <span className="dim"> · {chosen.filter(([, x]) => x === r.value).length}</span>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {AREAS.filter((a) => !a.serverOnly).map((a) => (
              <tr key={a.area}>
                <td>{a.area}</td>
                {ADMIN_ROLES.map((r) => {
                  const level = levelIn(a, r.value, false);
                  return (
                    <td key={r.value} className={level ? undefined : 'dim'}>
                      {level ?? '—'}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      ),
    },
    {
      id: 'then',
      title: 'Then',
      sub: 'Where to go once it’s created. A workspace starts empty: its connections, queries and keys are its own.',
      body: (
        <fieldset className="newadm-roles">
          <legend>Then</legend>
          {thenChoice('stay', 'Stay here', 'back to Workspaces, with the new one selected')}
          {thenChoice('switch', 'Open it', 'move this tab into the new workspace')}
          {thenChoice('connect', 'Connect its first database', 'move into it, then add a data source')}
        </fieldset>
      ),
    },
  ];

  const facts: [string, ReactNode][] = [
    ['Name', <span className="mono">{ws || '—'}</span>],
    ['Paths', ws ? <span className="mono">/w/{ws}/…</span> : '—'],
    ['Description', description.trim() || '—'],
    ['Members', chosen.length ? chosen.map(([a, r]) => `${a} (${roleName(r)})`).join(', ') : 'None yet'],
    ['Also reach it', serverWide.length ? serverWide.map((a) => a.name).join(', ') : 'No one else'],
    [
      'Then',
      then === 'stay' ? 'Back to Workspaces' : then === 'switch' ? 'Open it' : 'Connect its first database',
    ],
  ];
  const cautions: string[] = [];
  if (ws && !NAME_RE.test(ws)) cautions.push('The name may hold only letters, digits, “.”, “_” and “-”.');
  if (!owners.length)
    cautions.push('No owner of its own: only server-wide owners will manage who belongs to it.');
  return (
    <>
      {head}
      <form className="newkey" noValidate onSubmit={submit} aria-label="New workspace">
        <div className="newkey-main">
          <FormTabs label="New workspace" tabs={tabs} active={tab} onSelect={setTab} />
        </div>
        <aside className="panel newkey-side" aria-label="Summary">
          <div className="panel-bar">
            <h2>Summary</h2>
          </div>
          <dl className="newkey-facts" id="newworkspace-summary">
            <SummaryFacts lines={facts} />
          </dl>
          <Cautions cautions={cautions} />
          <div className="newkey-actions">
            <Link to="/workspaces" className="btn ghost">
              Cancel
            </Link>
            <button type="submit" className="btn primary" disabled={save.isPending}>
              {save.isPending ? 'Creating…' : 'Create workspace'}
            </button>
          </div>
        </aside>
      </form>
    </>
  );
}
