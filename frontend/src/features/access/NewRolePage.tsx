import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';

import { api, unwrap } from '@/api/client';
import { Field, useFeedback } from '@/app/feedback';
import { PageTitle } from '@/components/PageTitle';

import { useInvalidateAccess, useReportError } from './accessHooks';
import { ClaimBoundField, NAME_HINT } from './forms';
import {
  CallerLimitFields,
  grantsPayload,
  initialGrants,
  MaskFields,
  NetworkFields,
  RateFields,
  ReachFields,
  useGrantChoices,
  WriteFields,
  type GrantState,
} from './grants';
import { Cautions, Section, SummaryFacts } from './newForm';
import { summarize } from './summary';

// New role, as a screen of its own (/roles/new), like New API key: the grants in sections - what it reaches, writes
// and tables, masking, limits, network - beside a summary of what keys made from it will be able to do, with Create
// under it. Once created, back to Roles. Editing a role stays in its drawer.

export function NewRolePage() {
  const navigate = useNavigate();
  const { showError, toast } = useFeedback();
  const reportError = useReportError();
  const invalidate = useInvalidateAccess();
  const { connectionNames, queryNames } = useGrantChoices();

  const [roleName, setRoleName] = useState('');
  const [grants, setGrants] = useState<GrantState>(() => initialGrants());
  const [claimBound, setClaimBound] = useState(false);

  const payload = {
    ...grantsPayload(grants, connectionNames, queryNames),
    // a claim-bound role reaches queries one by one, never a connection (the server refuses any other value)
    ...(claimBound ? { connections: [] } : {}),
  };

  const save = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/api/v1/roles', {
          body: { name: roleName.trim(), ...payload, require_claim_binding: claimBound },
        }),
      ),
    onSuccess: (saved) => {
      showError('');
      toast('Created role ' + saved.name);
      invalidate();
      navigate('/roles');
    },
    onError: (error) => reportError(error, 'role'),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!roleName.trim()) {
      showError('A role name is required.', { errors: { name: 'This field is required' } });
      document.getElementById('r-name')?.focus();
      return;
    }
    save.mutate();
  };

  const { lines, cautions } = summarize(payload);
  if (claimBound && !payload.collections.length && !(payload.queries === '*' || payload.queries.length)) {
    cautions.push('Its users can run nothing yet: choose the saved queries or collections they may call.');
  }
  return (
    <>
      <div className="page-head">
        <div className="titles">
          <Link to="/roles" className="sub">
            ← Roles
          </Link>
          <PageTitle>New role</PageTitle>
          <span className="sub">
            A template of grants: a key created from it gets a copy of them, once. Changing or deleting the
            role later never changes a key already made from it.
          </span>
        </div>
      </div>
      <form className="newkey" noValidate onSubmit={submit} aria-label="New role">
        <div className="newkey-main">
          <Section title="Role" sub="Keys created from it are named on their own; this names the template.">
            <Field id="r-name" label="Name" hint={NAME_HINT}>
              <input
                id="r-name"
                value={roleName}
                placeholder="reporting"
                autoComplete="off"
                spellCheck={false}
                required
                autoFocus
                onChange={(e) => setRoleName(e.target.value)}
              />
            </Field>
            <ClaimBoundField checked={claimBound} onChange={setClaimBound} where="below" />
          </Section>
          <Section
            title="What it can reach"
            sub="A connection lets it run ad-hoc SQL there; a saved query or collection, only that."
          >
            <ReachFields prefix="r" state={grants} onChange={setGrants} />
          </Section>
          <Section title="Writes and tables" sub="Writes are also capped by QUERYAPIGATE_ALLOW_WRITES.">
            <WriteFields prefix="r" state={grants} onChange={setGrants} />
          </Section>
          <Section title="Masking" sub="What its results show of personal data.">
            <MaskFields prefix="r" state={grants} onChange={setGrants} />
          </Section>
          <Section title="Limits" sub="Its own, within the server’s. Blank: none of its own.">
            <RateFields prefix="r" state={grants} onChange={setGrants} />
            <CallerLimitFields prefix="r" state={grants} onChange={setGrants} />
          </Section>
          <Section title="Network">
            <NetworkFields prefix="r" state={grants} onChange={setGrants} />
          </Section>
        </div>

        <aside className="panel newkey-side" aria-label="Summary">
          <div className="panel-bar">
            <h2>Summary</h2>
          </div>
          <dl className="newkey-facts" id="newrole-summary">
            <div>
              <dt>Name</dt>
              <dd className="mono">{roleName.trim() || '—'}</dd>
            </div>
            {claimBound && (
              <div>
                <dt>Signed-in users</dt>
                <dd>Only queries that bind them - no ad-hoc SQL</dd>
              </div>
            )}
            <SummaryFacts lines={lines} />
          </dl>
          <Cautions cautions={cautions} />
          <div className="newkey-actions">
            <Link to="/roles" className="btn ghost">
              Cancel
            </Link>
            <button type="submit" className="btn primary" disabled={save.isPending}>
              {save.isPending ? 'Creating…' : 'Create role'}
            </button>
          </div>
        </aside>
      </form>
    </>
  );
}
