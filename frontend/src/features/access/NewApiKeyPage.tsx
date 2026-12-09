import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';

import { ApiError, api, unwrap, type Schemas } from '@/api/client';
import { useCollections, useRoles } from '@/app/data';
import { Field, useFeedback } from '@/app/feedback';
import { PageTitle } from '@/components/PageTitle';

import { SecretReveal } from './forms';
import {
  CallerLimitFields,
  grantsPayload,
  initialGrants,
  MaskFields,
  NetworkFields,
  RateFields,
  ReachFields,
  ScopeNode,
  useGrantChoices,
  WriteFields,
  type GrantState,
} from './grants';
import { Cautions, Section, SummaryFacts } from './newForm';
import { summarize } from './summary';
import { rateLimitText } from './rateLimit';

// New API key, as a screen of its own (/api-keys/new) - the drawer it replaces had outgrown its width: every grant a
// key can carry, one after another. Here they're in sections - what it reaches, writes and tables, masking, limits,
// network - beside a summary of what the key will be able to do, kept up to date as the form changes, with Create
// under it. `?role=` starts it from that role (the Roles table's "New key from this"). Once created, the secret is
// shown here, once. Editing a key stays in its drawer.

const NAME_HINT = 'Letters, digits, spaces, “.”, “_” and “-”.';

type Created = Schemas['ApiKeyCreated'];

export function NewApiKeyPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const { showError } = useFeedback();
  const roles = useRoles();
  const collections = useCollections();
  const { connectionNames, queryNames } = useGrantChoices();
  const roleNames = Object.keys(roles.data ?? {}).sort();

  const [keyName, setKeyName] = useState('');
  const [expires, setExpires] = useState('');
  const [role, setRole] = useState(params.get('role') ?? '');
  const [grants, setGrants] = useState<GrantState>(() => initialGrants());
  const [created, setCreated] = useState<Created | null>(null);
  const fromRole = role ? roles.data?.[role] : undefined;

  const save = useMutation({
    mutationFn: async () => {
      const name = keyName.trim();
      const expiresAt = expires || null;
      if (role) {
        return unwrap(await api.POST('/api/v1/api-keys', { body: { name, role, expires_at: expiresAt } }));
      }
      const body = { ...grantsPayload(grants, connectionNames, queryNames), expires_at: expiresAt };
      return unwrap(await api.POST('/api/v1/api-keys', { body: { name, ...body } }));
    },
    onSuccess: (saved) => {
      showError('');
      void client.invalidateQueries({ queryKey: ['apikeys'] });
      void client.invalidateQueries({ queryKey: ['collections'] });
      setCreated(saved as Created);
      window.scrollTo?.(0, 0);
    },
    onError: (error) => {
      if (error instanceof ApiError) showError(error.message, { status: error.status });
      else showError((error as Error).message);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!keyName.trim()) {
      showError('An API key name is required.', { errors: { name: 'This field is required' } });
      document.getElementById('k-name')?.focus();
      return;
    }
    save.mutate();
  };

  const startOver = () => {
    setCreated(null);
    setKeyName('');
    setExpires('');
    setRole('');
    setGrants(initialGrants());
  };

  const head = (
    <div className="page-head">
      <div className="titles">
        <Link to="/api-keys" className="sub">
          ← API keys
        </Link>
        <PageTitle>New API key</PageTitle>
        <span className="sub">
          Scope it to what one caller needs. Its secret is shown once, when it’s created.
        </span>
      </div>
    </div>
  );

  if (created) {
    return (
      <>
        {head}
        <section className="panel newkey-created" aria-label="API key created">
          <div className="panel-bar">
            <h2>
              Created <span className="mono">{created.name}</span>
            </h2>
          </div>
          <SecretReveal
            secret={created.secret}
            hint="Store this now — it cannot be shown again. To change it later, rotate it from the key’s Edit."
            onDone={() => navigate(`/api-keys/${encodeURIComponent(created.name)}`)}
          />
          <div className="newkey-again">
            <button type="button" className="btn ghost sm" onClick={startOver}>
              Create another key
            </button>
          </div>
        </section>
      </>
    );
  }

  const { lines, cautions } = summarize(grantsPayload(grants, connectionNames, queryNames));
  return (
    <>
      {head}
      <form className="newkey" noValidate onSubmit={submit} aria-label="New API key">
        <div className="newkey-main">
          <Section title="Key" sub="Its name is what logs, history and the audit log show for its calls.">
            <div className="newkey-row">
              <Field id="k-name" label="Name" hint={NAME_HINT}>
                <input
                  id="k-name"
                  value={keyName}
                  placeholder="reporting"
                  autoComplete="off"
                  spellCheck={false}
                  required
                  autoFocus
                  onChange={(e) => setKeyName(e.target.value)}
                />
              </Field>
              <Field id="k-expires" label="Expires" hint="Valid through the end of this date. Blank: never.">
                <input
                  id="k-expires"
                  type="date"
                  value={expires}
                  onChange={(e) => setExpires(e.target.value)}
                />
              </Field>
            </div>
            {roleNames.length ? (
              <Field
                id="k-role"
                label="Start from"
                hint="A role’s grants are copied onto the key once, now. Changing or deleting the role later never changes this key."
              >
                <select id="k-role" value={role} onChange={(e) => setRole(e.target.value)}>
                  <option value="">Custom - choose its grants below</option>
                  {roleNames.map((r) => (
                    <option key={r} value={r}>
                      Role: {r}
                    </option>
                  ))}
                </select>
              </Field>
            ) : null}
          </Section>

          {role ? (
            <Section title={`What role ${role} grants`} sub="Copied onto the key as it is created.">
              {fromRole ? (
                <>
                  <ScopeNode entry={fromRole} collections={collections.data?.collections} />
                  <dl className="newkey-facts">
                    <div>
                      <dt>Writes</dt>
                      <dd>{fromRole.allow_writes ? 'Allowed' : 'None'}</dd>
                    </div>
                    <div>
                      <dt>Rate limit</dt>
                      <dd>{rateLimitText(fromRole)}</dd>
                    </div>
                    <div>
                      <dt>From</dt>
                      <dd>
                        {fromRole.allowed_ips?.length ? fromRole.allowed_ips.join(', ') : 'Any address'}
                      </dd>
                    </div>
                  </dl>
                  <Link to="/roles" className="hint">
                    See or change the role on Roles
                  </Link>
                </>
              ) : roles.isPending ? (
                <span className="hint">Loading the role…</span>
              ) : (
                <span className="hint">There is no role named {role}. Choose another, or Custom.</span>
              )}
            </Section>
          ) : (
            <>
              <Section
                title="What it can reach"
                sub="A connection lets it run ad-hoc SQL there; a saved query or collection, only that."
              >
                <ReachFields prefix="k" state={grants} onChange={setGrants} />
              </Section>
              <Section title="Writes and tables" sub="Writes are also capped by QUERYAPIGATE_ALLOW_WRITES.">
                <WriteFields prefix="k" state={grants} onChange={setGrants} />
              </Section>
              <Section title="Masking" sub="What its results show of personal data.">
                <MaskFields prefix="k" state={grants} onChange={setGrants} />
              </Section>
              <Section title="Limits" sub="Its own, within the server’s. Blank: none of its own.">
                <RateFields prefix="k" state={grants} onChange={setGrants} />
                <CallerLimitFields prefix="k" state={grants} onChange={setGrants} />
              </Section>
              <Section title="Network">
                <NetworkFields prefix="k" state={grants} onChange={setGrants} />
              </Section>
            </>
          )}
        </div>

        <aside className="panel newkey-side" aria-label="Summary">
          <div className="panel-bar">
            <h2>Summary</h2>
          </div>
          <dl className="newkey-facts" id="newkey-summary">
            <div>
              <dt>Name</dt>
              <dd className="mono">{keyName.trim() || '—'}</dd>
            </div>
            <div>
              <dt>Expires</dt>
              <dd>{expires || 'Never'}</dd>
            </div>
            {role ? (
              <div>
                <dt>Grants</dt>
                <dd>From role {role}</dd>
              </div>
            ) : (
              <SummaryFacts lines={lines} />
            )}
          </dl>
          {!role && <Cautions cautions={cautions} />}
          <div className="newkey-actions">
            <Link to="/api-keys" className="btn ghost">
              Cancel
            </Link>
            <button type="submit" className="btn primary" disabled={save.isPending}>
              {save.isPending ? 'Creating…' : 'Create key'}
            </button>
          </div>
        </aside>
      </form>
    </>
  );
}
