import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';

import { ApiError, api, unwrap } from '@/api/client';
import { useAdministrators, useApiKeys, useCan } from '@/app/data';
import { Field, Loading, useFeedback } from '@/app/feedback';
import { CodeBox } from '@/components/CodeBox';
import { Time } from '@/components/Time';

import { identify } from './agentsModel';
import {
  changes,
  inPlace,
  outcome,
  ruleText,
  SOON_MS,
  STATUS_LABEL,
  STATUS_TONE,
  timeLeft,
  useInstant,
  useNow,
  type RequestStep,
  type WriteRequest,
} from './approvalsModel';

// One write request, opened in the drawer from the Approvals screen - or from the link an agent hands out,
// /console/approvals/wr_... What it is waiting for (or what became of it), who asked, what it changes, the SQL with
// its arguments read in place, each argument against its rule, what happened when, and the agent's other asks. A
// waiting one is approved or rejected here.

type Args = Record<string, unknown>;

const n = (value: number) => value.toLocaleString();

/** Where it stands, in one line, coloured by its status. */
function State({ r }: { r: WriteRequest }) {
  const now = useNow();
  const instant = useInstant();
  const until = instant(r.expires_at);
  const left = until === null ? null : timeLeft(until, now);
  const soon = until !== null && until - now < SOON_MS;
  const result = (r.result ?? {}) as {
    rows_affected?: number;
    rows?: unknown[];
    error?: string;
    code?: string;
  };
  const by = r.decided_by ? (
    <>
      {' '}
      by <strong>{r.decided_by}</strong>
      {r.decided_via ? <span className="dim"> ({r.decided_via})</span> : null}
    </>
  ) : null;
  let text: ReactNode;
  switch (r.status) {
    case 'pending':
      text = (
        <>
          <strong>Waiting for a person.</strong> Expires {left ?? 'now'} (<Time value={r.expires_at} />) -
          unanswered, it lapses and the agent must ask again.
        </>
      );
      break;
    case 'approved':
      text = (
        <>
          <strong>Approved</strong>
          {by}. The agent may run it once, with these arguments, {left ? `until ${left}` : 'until it expires'}
          .
        </>
      );
      break;
    case 'running':
      text = <strong>Running now.</strong>;
      break;
    case 'done':
      text = (
        <>
          <strong>Ran</strong> - {outcome(r)}
          {result.rows?.length ? `, ${n(result.rows.length)} returned` : ''}. Approved{by}.
        </>
      );
      break;
    case 'failed':
      text = (
        <>
          <strong>Approved{by}, then failed</strong>: {result.error ?? 'no detail'}
          {result.code ? <span className="mono"> ({result.code})</span> : null}
        </>
      );
      break;
    case 'rejected':
      text = (
        <>
          <strong>Rejected</strong>
          {by}
          {r.reason ? <> - “{r.reason}”</> : ' - no reason given'}. The agent was told.
        </>
      );
      break;
    default:
      text = r.decided_by ? (
        <>
          <strong>Expired.</strong> Approved{by}, but the agent didn’t run it in time.
        </>
      ) : (
        <>
          <strong>Expired.</strong> Nobody decided before <Time value={r.expires_at} />.
        </>
      );
  }
  return (
    <div
      className={`approval-state ${STATUS_TONE[r.status]}${r.status === 'pending' && soon ? ' soon' : ''}`}
    >
      <span className={`tag approval-status ${STATUS_TONE[r.status]}`}>{STATUS_LABEL[r.status]}</span>
      <span>{text}</span>
    </div>
  );
}

function Who({ caller, onLeave }: { caller: string; onLeave: () => void }) {
  const can = useCan();
  const keys = useApiKeys();
  const admins = useAdministrators(can('admins.read'));
  const who = identify(
    caller,
    keys.data,
    admins.data?.map((a) => a.name),
  );
  return (
    <div className={'approval-who' + (who.warn ? ' warn' : '')}>
      <div>
        <strong className="mono">{caller}</strong>
        <span className="dim">
          {' '}
          · {who.label}
          {who.state ? `, ${who.state}` : ''}
        </span>
      </div>
      {who.warn ? <p>{who.warn}</p> : null}
      <p className="approval-links">
        <Link to={`/agents?agent=${encodeURIComponent(caller)}&window=7d`} onClick={onLeave}>
          What it did over MCP →
        </Link>
        {who.href ? (
          <Link to={who.href} onClick={onLeave}>
            {who.kind === 'key' ? 'Its key →' : 'Administrators →'}
          </Link>
        ) : null}
      </p>
    </div>
  );
}

/** A query with steps (ADR 0040): each step in order - what it gives back, whether it runs once per item, the most rows
 *  it may change - and its SQL as it will run. All of them run in one transaction, or none. */
function Steps({ steps, args }: { steps: RequestStep[]; args: Args }) {
  return (
    <ol className="approval-steps">
      {steps.map((s) => (
        <li key={s.name}>
          <div className="approval-step-head">
            <span className="mono">{s.name}</span>
            <span className="tag">returns {s.returns ?? 'many'}</span>
            {s.for_each ? (
              <span className="tag">
                for each {s.as ?? s.for_each} in {s.for_each}
              </span>
            ) : null}
            {s.max_affected_rows != null ? (
              <span className="tag step-ceiling">
                changes at most {n(s.max_affected_rows)} row{s.max_affected_rows === 1 ? '' : 's'}
              </span>
            ) : (
              <span className="tag">reads</span>
            )}
          </div>
          <AsItRuns sql={s.sql} args={args} dotted />
        </li>
      ))}
    </ol>
  );
}

/** The SQL as it will run - each argument in place of its :name, marked. To read only: the server binds them. */
function AsItRuns({ sql, args, dotted = false }: { sql: string; args: Args; dotted?: boolean }) {
  const [saved, setSaved] = useState(false);
  return (
    <>
      <div className="seg approval-sql-seg" role="group" aria-label="SQL shown">
        <button
          type="button"
          aria-pressed={!saved}
          className={saved ? undefined : 'on'}
          onClick={() => setSaved(false)}
        >
          With these arguments
        </button>
        <button
          type="button"
          aria-pressed={saved}
          className={saved ? 'on' : undefined}
          onClick={() => setSaved(true)}
        >
          As saved
        </button>
      </div>
      {saved ? (
        <CodeBox sql={sql} />
      ) : (
        <pre className="approval-sql" aria-label="The SQL with these arguments">
          {inPlace(sql, args, dotted).map((part, i) =>
            'text' in part ? (
              part.text
            ) : (
              <mark
                key={i}
                className={part.missing ? 'missing' : part.earlier ? 'earlier' : undefined}
                title={part.earlier ? `:${part.name} - from an earlier step, or the item` : `:${part.name}`}
              >
                {part.value}
              </mark>
            ),
          )}
        </pre>
      )}
      {!saved && (
        <p className="hint">
          Each value is shown in place of its :name to read; the server sends them bound, never as text.
        </p>
      )}
    </>
  );
}

function Arguments({ r }: { r: WriteRequest }) {
  const args = r.arguments as Args;
  const version = useQuery({
    queryKey: ['queries', r.query, 'version', r.version],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/queries/{name}/versions/{version}', {
          params: { path: { name: r.query, version: r.version } },
        }),
      ),
    retry: false,
  });
  const rules = version.data?.parameters ?? {};
  const entries = Object.entries(args);
  if (!entries.length) return <span className="dim">none</span>;
  return (
    <table className="grid approval-args">
      <thead>
        <tr>
          <th>Parameter</th>
          <th>Value</th>
          <th>Its rule</th>
        </tr>
      </thead>
      <tbody>
        {entries.map(([name, value]) => (
          <tr key={name}>
            <td className="mono">{name}</td>
            <td className="mono">{JSON.stringify(value)}</td>
            <td className="dim">
              {ruleText(rules[name])}
              {rules[name]?.description ? <div>{rules[name].description}</div> : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Timeline({ r }: { r: WriteRequest }) {
  const steps: { key: string; label: ReactNode; at: string | null; tone?: string }[] = [
    { key: 'asked', label: <>Asked by {r.caller}</>, at: r.created_at },
  ];
  if (r.decided_by)
    steps.push({
      key: 'decided',
      label: (
        <>
          {r.status === 'rejected' ? 'Rejected' : 'Approved'} by {r.decided_by}
          {r.decided_via ? ` (${r.decided_via})` : ''}
        </>
      ),
      at: r.decided_at,
      tone: r.status === 'rejected' ? 'bad' : 'go',
    });
  if (r.status === 'done') steps.push({ key: 'ran', label: <>Ran - {outcome(r)}</>, at: null, tone: 'ok' });
  if (r.status === 'failed')
    steps.push({ key: 'ran', label: <>Failed - {outcome(r)}</>, at: null, tone: 'bad' });
  if (r.status === 'pending' || r.status === 'approved')
    steps.push({
      key: 'expires',
      label: r.status === 'pending' ? 'Expires unless decided' : 'Run by',
      at: r.expires_at,
    });
  if (r.status === 'expired') steps.push({ key: 'expired', label: 'Expired', at: r.expires_at, tone: 'off' });
  return (
    <ol className="approval-timeline">
      {steps.map((s) => (
        <li key={s.key} className={s.tone}>
          <span>{s.label}</span>
          {s.at ? (
            <span className="mono dim">
              <Time value={s.at} />
            </span>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

/** The result a done write gave back: the rows its RETURNING clause read, if any. */
function Returned({ r }: { r: WriteRequest }) {
  const rows = ((r.result ?? {}) as { rows?: Record<string, unknown>[] }).rows ?? [];
  if (!rows.length) return null;
  const columns = Object.keys(rows[0]!);
  return (
    <Field label="What it returned">
      <div style={{ overflowX: 'auto' }}>
        <table className="grid approval-args">
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 20).map((row, i) => (
              <tr key={i}>
                {columns.map((c) => (
                  <td key={c} className="mono">
                    {JSON.stringify(row[c])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Field>
  );
}

/** The agent's other asks, kept 30 days, by status - with a link to them. */
function OtherAsks({ r, onLeave }: { r: WriteRequest; onLeave: () => void }) {
  const all = useQuery({
    queryKey: ['write-requests', 'list', 'all'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/write-requests', { params: { query: { limit: 1000 } } })),
    retry: false,
  });
  const theirs = (all.data?.items ?? []).filter((x) => x.caller === r.caller && x.id !== r.id);
  if (!theirs.length) return null;
  const by: Record<string, number> = {};
  for (const x of theirs) by[x.status] = (by[x.status] ?? 0) + 1;
  return (
    <p className="hint">
      {r.caller} asked {n(theirs.length)} other write{theirs.length === 1 ? '' : 's'} in 30 days:{' '}
      {Object.entries(by)
        .map(
          ([status, count]) => `${n(count)} ${STATUS_LABEL[status as WriteRequest['status']].toLowerCase()}`,
        )
        .join(', ')}
      .{' '}
      <Link to={`/approvals?status=all&agent=${encodeURIComponent(r.caller)}`} onClick={onLeave}>
        See them
      </Link>
    </p>
  );
}

export function ApprovalDetail({ id }: { id: string }) {
  const { closeDrawer, showError, toast } = useFeedback();
  const client = useQueryClient();
  const [reason, setReason] = useState('');
  const request = useQuery({
    queryKey: ['write-requests', 'one', id],
    queryFn: async () => unwrap(await api.GET('/api/v1/write-requests/{id}', { params: { path: { id } } })),
    retry: false,
  });
  const decide = useMutation({
    mutationFn: async (approve: boolean) =>
      approve
        ? unwrap(await api.POST('/api/v1/write-requests/{id}/approve', { params: { path: { id } } }))
        : unwrap(
            await api.POST('/api/v1/write-requests/{id}/reject', {
              params: { path: { id } },
              body: reason.trim() ? { reason: reason.trim() } : {},
            }),
          ),
    onSuccess: (decided) => {
      showError('');
      void client.invalidateQueries({ queryKey: ['write-requests'] });
      void client.invalidateQueries({ queryKey: ['alerts'] });
      closeDrawer();
      toast(decided.status === 'approved' ? `Approved - ${decided.caller} may run it now` : 'Rejected');
    },
    onError: (error: Error) => {
      void client.invalidateQueries({ queryKey: ['write-requests'] });
      showError(error.message, error instanceof ApiError ? { status: error.status } : {});
    },
  });

  if (request.isPending) return <Loading />;
  if (request.isError) return <div className="hint">{request.error.message}</div>;
  const r = request.data;
  const pending = r.status === 'pending';
  const what = changes(r);
  return (
    <div className="form approval-detail">
      <State r={r} />
      <Field label="Who asked">
        <Who caller={r.caller} onLeave={closeDrawer} />
      </Field>
      <dl className="approval-facts">
        <div>
          <dt>Tool</dt>
          <dd>
            <Link className="mono" to={`/queries/${encodeURIComponent(r.query)}`} onClick={closeDrawer}>
              {r.query}
            </Link>
            <span className="dim"> · version {r.version}</span>
          </dd>
        </div>
        <div>
          <dt>Changes</dt>
          <dd>
            <span className="mono">
              {what.map((w) => `${w.verb}${w.table ? ` ${w.table}` : ''}`).join(', ')}
            </span>
            <span className="dim"> on {r.connection}</span>
          </dd>
        </div>
        <div>
          <dt>At most</dt>
          <dd>
            {r.steps ? (
              <>
                each step's own ceiling
                <span className="dim"> - past one, every step is rolled back</span>
              </>
            ) : (
              <>
                {n(r.max_affected_rows ?? 1)} row{r.max_affected_rows === 1 ? '' : 's'}
                <span className="dim"> - past that, rolled back</span>
              </>
            )}
          </dd>
        </div>
      </dl>
      {r.steps ? (
        <Field
          label={`The steps - ${r.steps.length} in one transaction`}
          hint="All of them run, or none: a step that fails rolls back the ones before it."
        >
          <Steps steps={r.steps} args={r.arguments as Args} />
        </Field>
      ) : (
        <Field label="The SQL">
          <AsItRuns sql={r.sql ?? ''} args={r.arguments as Args} />
        </Field>
      )}
      <Field label="With exactly these arguments" hint="An approval is for these alone - no other write.">
        <Arguments r={r} />
      </Field>
      <Returned r={r} />
      <Field label="What happened">
        <Timeline r={r} />
      </Field>
      <OtherAsks r={r} onLeave={closeDrawer} />
      {pending ? (
        <>
          <Field id="approval-reason" label="Reason" hint="Optional for a rejection - the agent is told.">
            <textarea
              id="approval-reason"
              rows={2}
              maxLength={500}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </Field>
          <div className="form-actions">
            <button
              type="button"
              className="btn primary"
              disabled={decide.isPending}
              onClick={() => decide.mutate(true)}
            >
              Approve
            </button>
            <button
              type="button"
              className="btn danger"
              disabled={decide.isPending}
              onClick={() => decide.mutate(false)}
            >
              Reject
            </button>
            <button type="button" className="btn" onClick={closeDrawer}>
              Close
            </button>
          </div>
        </>
      ) : (
        <div className="form-actions">
          <button type="button" className="btn" onClick={closeDrawer}>
            Close
          </button>
        </div>
      )}
    </div>
  );
}
