import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';

import { ApiError, api, unwrap, unwrapEmpty, unwrapWithEtag, type Schemas } from '@/api/client';
import { useAdministrators, useCan, useMe } from '@/app/data';
import { Field, FormActions, Loading, useFeedback } from '@/app/feedback';
import { MoreIcon } from '@/components/icons';
import { MenuButton } from '@/components/Menu';
import { NoMatches, SortHeader, TableFilter } from '@/components/TableControls';
import { useTableControls, type Column } from '@/components/useTableControls';
import { Time } from '@/components/Time';
import { useSession } from '@/auth/session';
import { SecretReveal } from '@/features/access/forms';
import { PageTitle } from '@/components/PageTitle';

// Named administrators and their admin tokens (ADR 0003), on /api/v1/administrators. Owners see everyone - each with a
// ring and their name, email, role, workspaces, status, when added and last seen, and a ⋯ menu; a name opens their
// details and activity (the audit log, by actor). Every other administrator sees their own account and tokens.

type Administrator = Schemas['Administrator'];
type AdminToken = Schemas['AdminToken'];

const ROLES = [
  { value: 'owner', label: 'Owner', text: 'everything, including administrators' },
  { value: 'admin', label: 'Admin', text: 'connections, API keys and roles, queries, cache, settings' },
  { value: 'developer', label: 'Developer', text: 'saved queries and SQL; no keys, no connection changes' },
  { value: 'auditor', label: 'Auditor', text: 'read only - audit log, history, configuration; no SQL' },
] as const;

// null: no server-wide role - only the roles their workspace memberships give them (ADR 0023)
const roleLabel = (role: string | null) =>
  role === null ? 'Workspaces only' : (ROLES.find((r) => r.value === role)?.label ?? role);

const ADMIN_COLUMNS: Column<Administrator>[] = [
  { key: 'name', label: 'Administrator', sort: (a) => a.name },
  { key: 'email', label: 'Email', sort: (a) => a.email },
  {
    key: 'role',
    label: 'Role',
    // by reach: owner, admin, developer, auditor; workspaces-only last
    sort: (a) => (a.role === null ? null : ROLES.findIndex((r) => r.value === a.role)),
    title: 'Server-wide role; sorts by reach, owner first',
  },
  {
    key: 'workspaces',
    label: 'Workspaces',
    sort: (a) => Object.keys(a.workspaces).length,
    title: 'Their roles in workspaces (ADR 0023)',
  },
  { key: 'status', label: 'Status', sort: (a) => (a.active ? 0 : 1) },
  { key: 'created', label: 'Created', sort: (a) => a.created_at },
  { key: 'last_seen', label: 'Last seen', sort: (a) => a.last_seen_at },
  { key: 'tokens', label: 'Tokens', sort: (a) => a.tokens },
  { key: 'actions', label: '' },
];

/** A name's letter in a ring, its colour picked from the name - the same name, the same colour, everywhere. */
function Initial({ name, title }: { name: string; title?: string }) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return (
    <span
      className="adm-initial"
      style={{ '--hue': h } as React.CSSProperties}
      title={title}
      aria-hidden={!title}
    >
      {name.charAt(0).toUpperCase()}
    </span>
  );
}

/** Their workspaces: a ring and a name each while there are two or fewer; past that, rings alone (named on hover). */
function WorkspaceChips({ workspaces }: { workspaces: Administrator['workspaces'] }) {
  const entries = Object.entries(workspaces).sort(([a], [b]) => (a < b ? -1 : 1));
  if (!entries.length) return <span className="dim">—</span>;
  const label = (ws: string, role: string) => `${ws} · ${roleLabel(role)}`;
  if (entries.length <= 2)
    return (
      <span className="adm-ws">
        {entries.map(([ws, role]) => (
          <span key={ws} className="adm-ws-one" title={label(ws, role)}>
            <Initial name={ws} />
            {ws}
          </span>
        ))}
      </span>
    );
  return (
    <span className="adm-ws" aria-label={entries.map(([ws, role]) => label(ws, role)).join(', ')}>
      {entries.slice(0, 4).map(([ws, role]) => (
        <Initial key={ws} name={ws} title={label(ws, role)} />
      ))}
      {entries.length > 4 ? <span className="dim">+{entries.length - 4}</span> : null}
    </span>
  );
}

/** What the filter box finds an administrator by: name, role, email and SSO state. */
const adminText = (a: Administrator) => [
  a.name,
  roleLabel(a.role),
  a.email,
  a.active ? null : 'inactive',
  a.sso?.status === 'linked' ? 'sso' : a.sso?.status === 'pending' ? 'sso pending' : null,
];

const TOKEN_DAYS = 90;
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const TOKEN_HINT =
  'Store this now — it cannot be shown again. Paste it into the API key box at the bottom of the sidebar, or send ' +
  'it as the X-API-Key header.';

function useReport() {
  const { showError } = useFeedback();
  return (error: unknown) =>
    error instanceof ApiError
      ? showError(error.message, { status: error.status })
      : showError((error as Error).message);
}

function useTokens(name: string) {
  return useQuery({
    queryKey: ['administrators', name, 'tokens'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/administrators/{name}/tokens', { params: { path: { name } } })).items,
    retry: false,
  });
}

export function AdministratorsPage() {
  const me = useMe();
  const can = useCan();
  const owner = Boolean(me.data) && can('admins.read');
  const list = useAdministrators(owner);
  const { openDrawer } = useFeedback();

  const newAdmin = () => openDrawer({ title: 'New administrator', content: <AdministratorForm /> });

  let body: React.ReactNode;
  if (me.isPending) {
    body = <Loading />;
  } else if (me.isError) {
    body = (
      <div className="empty">
        <strong>Not signed in as an administrator</strong>
        <span>
          Apply an admin token (qagadm_…) or the shared admin key in the box at the bottom of the sidebar.
        </span>
      </div>
    );
  } else if (!owner) {
    body = <OwnAccount name={me.data.name ?? ''} role={me.data.role} />;
  } else if (list.isPending) {
    body = <Loading text="Loading administrators…" />;
  } else if (list.isError) {
    body = <div className="hint">{list.error.message}</div>;
  } else if (!list.data.length) {
    body = (
      <div className="empty">
        <strong>No administrators yet</strong>
        <span>
          Everyone shares QUERYAPIGATE_API_KEY today, so the audit log can only say “admin”. Give each person
          their own sign-in, with a role that fits what they do — then the shared key becomes a break-glass
          key.
        </span>
        <button type="button" className="btn primary" onClick={newAdmin}>
          New administrator
        </button>
      </div>
    );
  } else {
    body = (
      <AdministratorTable
        items={list.data}
        self={me.data.via === 'token' || me.data.via === 'sso' ? me.data.name : null}
      />
    );
  }

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <PageTitle tab>Administrators</PageTitle>
          <span className="sub" id="administrators-sub">
            {owner
              ? 'The people and pipelines that manage this server, each with a role and their own tokens.'
              : 'Your account and your admin tokens.'}
          </span>
        </div>
        <span className="spacer" />
        {owner && (
          <button id="new-administrator" type="button" className="btn primary" onClick={newAdmin}>
            New administrator
          </button>
        )}
      </div>
      <div id="administrators-table" className="panel">
        {body}
      </div>
    </>
  );
}

function AdministratorTable({ items, self }: { items: Administrator[]; self: string | null }) {
  const { openDrawer, toast } = useFeedback();
  const report = useReport();
  const client = useQueryClient();
  const table = useTableControls(items, { columns: ADMIN_COLUMNS, text: adminText });

  const remove = async (name: string) => {
    if (!window.confirm(`Remove administrator '${name}'? Every token of theirs stops working immediately.`))
      return;
    try {
      unwrapEmpty(await api.DELETE('/api/v1/administrators/{name}', { params: { path: { name } } }));
      toast('Removed ' + name);
      void client.invalidateQueries({ queryKey: ['administrators'] });
    } catch (error) {
      report(error);
    }
  };
  const activity = (a: Administrator) =>
    openDrawer({ title: a.name, kicker: 'Administrator', wide: true, content: <Activity admin={a} /> });

  return (
    <>
      <div className="panel-bar">
        <span className="spacer" />
        <TableFilter
          controls={table}
          id="administrators-filter"
          placeholder="Filter administrators…"
          label="Filter administrators"
        />
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table className="grid adm-table">
          <thead>
            <tr>
              {table.columns.map((c) => (
                <SortHeader key={c.key} controls={table} column={c} />
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((a) => (
              <tr key={a.name} data-name={a.name}>
                <td>
                  <div className="adm-who">
                    <Initial name={a.name} />
                    <button
                      type="button"
                      className="adm-name"
                      title={`${a.name}: their details and activity`}
                      onClick={() => activity(a)}
                    >
                      {a.name}
                    </button>
                    {a.name === self && <span className="tag">you</span>}
                    {a.sso?.status === 'linked' && (
                      <span
                        className="tag"
                        title={`Signs in through ${a.sso.issuer ?? 'SSO'}; role from their groups`}
                      >
                        SSO
                      </span>
                    )}
                    {a.sso?.status === 'pending' && (
                      <span className="tag" title="Linked at their next SSO sign-in, by their verified email">
                        SSO pending
                      </span>
                    )}
                  </div>
                </td>
                <td className={a.email ? undefined : 'dim'}>{a.email ?? '—'}</td>
                <td>
                  <span className={'adm-role' + (a.role === null ? ' none' : ' ' + a.role)}>
                    {roleLabel(a.role)}
                  </span>
                </td>
                <td>
                  <WorkspaceChips workspaces={a.workspaces} />
                </td>
                <td>
                  <span className={'adm-status' + (a.active ? ' ok' : ' off')}>
                    {a.active ? 'Active' : 'Inactive'}
                  </span>
                </td>
                <td className="mono dim" style={{ whiteSpace: 'nowrap' }}>
                  <Time value={a.created_at} short />
                </td>
                <td className="mono dim" style={{ whiteSpace: 'nowrap' }}>
                  <Time value={a.last_seen_at} fallback="never" short />
                </td>
                <td className="mono">{a.tokens}</td>
                <td>
                  <div className="actions">
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() =>
                        openDrawer({
                          title: 'Admin tokens',
                          kicker: a.name,
                          wide: true,
                          content: <Tokens name={a.name} />,
                        })
                      }
                    >
                      Tokens
                    </button>
                    <MenuButton
                      label={`More for ${a.name}`}
                      className="btn ghost sm icon"
                      entries={[
                        {
                          label: 'Activity',
                          title: 'Their details and what they did, from the audit log',
                          onSelect: () => activity(a),
                        },
                        {
                          label: 'Edit…',
                          title: 'Role, email, active, SSO',
                          onSelect: () =>
                            openDrawer({
                              title: 'Edit administrator',
                              kicker: a.name,
                              content: <AdministratorForm name={a.name} />,
                            }),
                        },
                        'separator',
                        {
                          label: 'Remove…',
                          danger: true,
                          title: 'Every token of theirs stops working at once',
                          onSelect: () => void remove(a.name),
                        },
                      ]}
                    >
                      <MoreIcon />
                    </MenuButton>
                  </div>
                </td>
              </tr>
            ))}
            {!table.rows.length && <NoMatches controls={table} span={ADMIN_COLUMNS.length} />}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** One administrator: who they are - role, workspaces, sign-in, when they were added and last seen - then what they did,
 * newest first, from the audit log (actor = their name). */
function Activity({ admin }: { admin: Administrator }) {
  const log = useQuery({
    queryKey: ['audit', 'actor', admin.name],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/audit', { params: { query: { actor: admin.name, limit: 50 } } })),
    retry: false,
  });
  const workspaces = Object.entries(admin.workspaces).sort(([a], [b]) => (a < b ? -1 : 1));
  return (
    <div className="adm-activity">
      <div className="adm-profile">
        <Initial name={admin.name} />
        <div>
          <div className="adm-profile-name">{admin.name}</div>
          <div className="dim">{admin.email ?? 'No email'}</div>
        </div>
        <span className={'adm-status' + (admin.active ? ' ok' : ' off')}>
          {admin.active ? 'Active' : 'Inactive'}
        </span>
      </div>
      <dl className="adm-facts">
        <div>
          <dt>Server-wide role</dt>
          <dd>{roleLabel(admin.role)}</dd>
        </div>
        <div>
          <dt>Workspaces</dt>
          <dd>
            {workspaces.length
              ? workspaces.map(([ws, role]) => `${ws} (${roleLabel(role)})`).join(', ')
              : 'None'}
          </dd>
        </div>
        <div>
          <dt>Sign-in</dt>
          <dd>
            {admin.sso?.status === 'linked'
              ? `SSO, ${admin.sso.issuer ?? 'identity provider'}`
              : admin.sso?.status === 'pending'
                ? 'Admin tokens; SSO at their next sign-in'
                : `Admin tokens (${admin.tokens})`}
          </dd>
        </div>
        <div>
          <dt>Created</dt>
          <dd>
            <Time value={admin.created_at} short />
            {admin.created_by ? <span className="dim"> by {admin.created_by}</span> : null}
          </dd>
        </div>
        <div>
          <dt>Last seen</dt>
          <dd>
            <Time value={admin.last_seen_at} fallback="never" short />
          </dd>
        </div>
      </dl>
      <div className="adm-activity-head">
        <h3>Activity</h3>
        <span className="spacer" />
        <Link className="health-link" to={`/audit-log?q=${encodeURIComponent(admin.name)}`}>
          All in the audit log
        </Link>
      </div>
      {log.isPending ? (
        <Loading text="Loading their activity…" />
      ) : log.isError ? (
        <div className="hint">{log.error.message}</div>
      ) : !log.data.items.length ? (
        <div className="hint">Nothing recorded for {admin.name} in the audit log.</div>
      ) : (
        <table className="grid">
          <thead>
            <tr>
              {['When', 'Action', 'Target', 'Workspace'].map((t) => (
                <th key={t}>{t}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {log.data.items.map((e, i) => (
              <tr key={e.seq ?? i}>
                <td className="mono dim" style={{ whiteSpace: 'nowrap' }}>
                  <Time value={e.timestamp} short />
                </td>
                <td>
                  <span className="tag act">{e.action}</span>
                </td>
                <td className="mono">{e.target ?? '—'}</td>
                <td className="dim">{e.workspace ?? 'server'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** A non-owner's view: who they are, and their own tokens. */
function OwnAccount({ name, role }: { name: string; role: string | null }) {
  return (
    <div className="form" style={{ padding: 16 }}>
      <div>
        Signed in as <strong>{name}</strong> · {roleLabel(role)} — {ROLES.find((r) => r.value === role)?.text}
        .
      </div>
      <Tokens name={name} />
    </div>
  );
}

/** New administrator - and its first token, shown once - or edit one's role, email and active. */
function AdministratorForm({ name }: { name?: string }) {
  const detail = useQuery({
    queryKey: ['administrators', 'detail', name],
    queryFn: async () =>
      unwrapWithEtag(await api.GET('/api/v1/administrators/{name}', { params: { path: { name: name! } } })),
    enabled: Boolean(name),
    retry: false,
    gcTime: 0,
  });
  if (name && detail.isPending) return <Loading />;
  if (name && detail.isError) return <div className="hint">{detail.error.message}</div>;
  return (
    <AdministratorFields
      key={name ?? ''}
      name={name}
      existing={detail.data?.data}
      etag={detail.data?.etag ?? null}
    />
  );
}

function AdministratorFields({
  name,
  existing,
  etag,
}: {
  name?: string;
  existing?: Administrator;
  etag: string | null;
}) {
  const isEdit = Boolean(name);
  const { closeDrawer, openDrawer, showError, toast } = useFeedback();
  const report = useReport();
  const client = useQueryClient();
  const [adminName, setAdminName] = useState(name ?? '');
  const [role, setRole] = useState<string>(existing?.role ?? 'developer');
  const [email, setEmail] = useState(existing?.email ?? '');
  const [active, setActive] = useState(existing ? existing.active : true);
  const session = useSession();
  const linkedSso = existing?.sso?.status === 'linked';
  const [sso, setSso] = useState<'none' | 'pending' | 'linked'>(existing?.sso?.status ?? 'none');

  const save = useMutation({
    mutationFn: async () => {
      const fields = { role: role as Administrator['role'], email: email.trim() || null };
      if (isEdit) {
        unwrap(
          await api.PATCH('/api/v1/administrators/{name}', {
            params: { path: { name: name! }, header: etag ? { 'If-Match': etag } : {} },
            body: {
              ...(linkedSso ? { email: fields.email } : fields), // a linked one's role is their groups'
              active,
              ...(sso !== (existing?.sso?.status ?? 'none')
                ? { sso: sso === 'pending' ? 'pending' : null }
                : {}),
            },
          }),
        );
        return null;
      }
      const created = unwrap(
        await api.POST('/api/v1/administrators', { body: { name: adminName.trim(), ...fields } }),
      );
      return unwrap(
        await api.POST('/api/v1/administrators/{name}/tokens', {
          params: { path: { name: created.name } },
          body: { label: 'first token', expires_at: inDays(TOKEN_DAYS) },
        }),
      );
    },
    onSuccess: (token) => {
      showError('');
      void client.invalidateQueries({ queryKey: ['administrators'] });
      if (!token) {
        closeDrawer();
        toast('Updated ' + name);
        return;
      }
      openDrawer({
        title: 'Administrator created',
        kicker: token.admin,
        content: (
          <SecretReveal
            secret={token.secret}
            label={`Admin token for ${token.admin} (expires ${token.expires_at})`}
            hint={TOKEN_HINT}
          />
        ),
      });
    },
    onError: report,
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!isEdit && !adminName.trim()) {
      showError('A name is required.', { errors: { name: 'This field is required' } });
      return;
    }
    save.mutate();
  };

  return (
    <form className="form" noValidate onSubmit={submit}>
      <Field
        id="a-name"
        label="Name"
        hint={isEdit ? undefined : 'A person (alice) or a pipeline (ci-deploy). Shown in the audit log.'}
      >
        <input
          id="a-name"
          value={adminName}
          placeholder="alice"
          autoComplete="off"
          spellCheck={false}
          disabled={isEdit}
          autoFocus={!isEdit}
          onChange={(e) => setAdminName(e.target.value)}
        />
      </Field>
      <Field
        id="a-role"
        label="Role"
        hint={
          linkedSso
            ? 'From their groups at the identity provider, at every sign-in - change it there.'
            : ROLES.find((r) => r.value === role)?.text
        }
      >
        <select id="a-role" value={role} disabled={linkedSso} onChange={(e) => setRole(e.target.value)}>
          {ROLES.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>
      </Field>
      <Field id="a-email" label="Email" hint="Optional.">
        <input
          id="a-email"
          type="email"
          value={email}
          autoComplete="off"
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      {isEdit && (
        <label className="switch">
          <input
            id="a-active"
            type="checkbox"
            checked={active}
            onChange={(e) => setActive(e.target.checked)}
          />
          Active<span className="hint">— unchecking stops every token of theirs immediately</span>
        </label>
      )}
      {isEdit && session.data?.sso && (
        <Field
          id="a-sso"
          label="Sign-in through SSO"
          hint={
            sso === 'linked'
              ? 'They sign in through the identity provider. Unlinking ends their sessions; their next SSO sign-in makes a new administrator.'
              : 'Pending: their next SSO sign-in, with a verified email matching the one above, is bound to this account - once.'
          }
        >
          <select id="a-sso" value={sso} onChange={(e) => setSso(e.target.value as typeof sso)}>
            {linkedSso && <option value="linked">Linked</option>}
            {!linkedSso && <option value="pending">Link at their next sign-in</option>}
            <option value="none">{linkedSso ? 'Unlink' : 'Not through SSO'}</option>
          </select>
        </Field>
      )}
      {!isEdit && (
        <div className="hint">
          Their first admin token, valid for {TOKEN_DAYS} days, is shown once after you create them.
        </div>
      )}
      <FormActions onCancel={closeDrawer}>
        <button type="submit" className="btn primary" disabled={save.isPending}>
          {isEdit ? 'Save' : 'Create'}
        </button>
      </FormActions>
    </form>
  );
}

/** An administrator's tokens: list, issue (the secret shown once, here), revoke. */
function Tokens({ name }: { name: string }) {
  const tokens = useTokens(name);
  const client = useQueryClient();
  const { toast } = useFeedback();
  const report = useReport();
  const [label, setLabel] = useState('');
  const [expires, setExpires] = useState(inDays(TOKEN_DAYS));
  const [issued, setIssued] = useState<Schemas['AdminTokenCreated'] | null>(null);
  const refresh = () => void client.invalidateQueries({ queryKey: ['administrators'] });

  const issue = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/api/v1/administrators/{name}/tokens', {
          params: { path: { name } },
          body: { label: label.trim() || null, expires_at: expires || null },
        }),
      ),
    onSuccess: (token) => {
      setIssued(token);
      setLabel('');
      refresh();
    },
    onError: report,
  });

  const revoke = async (token: AdminToken) => {
    if (
      !window.confirm(
        `Revoke ${token.label ? `'${token.label}'` : token.id}? Anything using it stops working now.`,
      )
    )
      return;
    try {
      unwrapEmpty(
        await api.DELETE('/api/v1/administrators/{name}/tokens/{token_id}', {
          params: { path: { name, token_id: token.id } },
        }),
      );
      toast('Revoked ' + (token.label ?? token.id));
      refresh();
    } catch (error) {
      report(error);
    }
  };

  const today = new Date().toISOString().slice(0, 10);
  return (
    <div className="form" id="admin-tokens">
      {tokens.isPending ? (
        <Loading text="Loading tokens…" />
      ) : tokens.isError ? (
        <div className="hint">{tokens.error.message}</div>
      ) : !tokens.data.length ? (
        <div className="hint">No tokens. Issue one below to sign in with.</div>
      ) : (
        <table className="grid">
          <thead>
            <tr>
              {['Label', 'Expires', 'Last used', ''].map((t, i) => (
                <th key={i}>{t}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {tokens.data.map((t) => (
              <tr key={t.id} data-token={t.id}>
                <td title={t.id}>{t.label ?? <span className="dim mono">{t.id}</span>}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  {t.expires_at ? (
                    <span style={t.expired ? { color: 'var(--danger)' } : undefined}>
                      {t.expires_at + (t.expired ? ' (expired)' : t.expires_at === today ? ' (today)' : '')}
                    </span>
                  ) : (
                    <span className="dim">never</span>
                  )}
                </td>
                <td className="mono dim">
                  <Time value={t.last_used_at} fallback="never" />
                </td>
                <td>
                  <button type="button" className="btn ghost sm danger" onClick={() => void revoke(t)}>
                    Revoke
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {issued ? (
        <SecretReveal
          secret={issued.secret}
          label={`New token${issued.label ? ` '${issued.label}'` : ''} (${issued.expires_at ? `expires ${issued.expires_at}` : 'never expires'})`}
          hint={TOKEN_HINT}
          onDone={() => setIssued(null)}
        />
      ) : (
        <form
          className="grid2"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            issue.mutate();
          }}
        >
          <Field id="t-label" label="New token: label" hint="What it's for - laptop, ci.">
            <input id="t-label" value={label} autoComplete="off" onChange={(e) => setLabel(e.target.value)} />
          </Field>
          <Field id="t-expires" label="Expires" hint="Leave blank for no expiry.">
            <input id="t-expires" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
          </Field>
          <div>
            <button type="submit" className="btn" disabled={issue.isPending}>
              Issue token
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
