import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { api, ApiError, unwrap, type Schemas } from '@/api/client';
import { useCan, useGate } from '@/app/data';
import { Loading, useFeedback } from '@/app/feedback';
import { ExperimentalTag } from '@/components/Experimental';
import { PageTitle } from '@/components/PageTitle';
import { Time } from '@/components/Time';
import { useReport } from '@/features/exports/shared';

// Async jobs (ADR 0035), on /api/v1/jobs: calls sent with `Prefer: respond-async`, run in the background. An
// administrator with jobs.read sees every job of the workspace - who ran it, never its parameters or its result.

type Job = Schemas['Job'];

const STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
const DOT: Record<string, string> = {
  queued: 'off',
  running: 'ok',
  succeeded: 'ok',
  failed: 'bad',
  cancelled: 'off',
};

export function JobsPage() {
  const can = useCan();
  const gate = useGate('jobs.read', 'jobs');
  const { toast } = useFeedback();
  const report = useReport();
  const client = useQueryClient();
  const [status, setStatus] = useState('');
  const [mine, setMine] = useState(false);
  const list = useInfiniteQuery({
    queryKey: ['jobs', status, mine],
    queryFn: async ({ pageParam }) => {
      await gate.check();
      return unwrap(
        await api.GET('/api/v1/jobs', {
          params: {
            query: {
              ...(status ? { status: status as Job['status'] } : {}),
              ...(mine ? { mine: true } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      );
    },
    initialPageParam: '',
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: gate.ready,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.pages.some((p) =>
        p.items.some((j) => j.status === 'queued' || j.status === 'running'),
      )
        ? 5000
        : false,
  });

  const cancel = async (job: Job) => {
    if (!window.confirm(`Cancel job ${job.id}? A write it already committed stays committed.`)) return;
    try {
      unwrap(await api.DELETE('/api/v1/jobs/{id}', { params: { path: { id: job.id } } }));
      toast(job.status === 'running' ? 'Asked it to stop' : 'Cancelled');
      void client.invalidateQueries({ queryKey: ['jobs'] });
    } catch (error) {
      report(error);
    }
  };

  const jobs = list.data?.pages.flatMap((p) => p.items) ?? [];
  let body: ReactNode;
  if (list.isPending) {
    body = <Loading text="Loading jobs…" />;
  } else if (list.isError) {
    body =
      list.error instanceof ApiError && list.error.code === 'jobs_disabled' ? (
        <div className="empty" id="jobs-off">
          <strong>Async jobs are off</strong>
          <span>
            With <code>QUERYAPIGATE_JOBS</code> on, a call to <code>/q/&lt;name&gt;</code> or{' '}
            <code>/execute_sql</code> sent with <code>Prefer: respond-async</code> answers at once with a job,
            and runs in the background. Without it, the header is ignored and the call runs as usual.
          </span>
        </div>
      ) : (
        <div className="hint">{list.error.message}</div>
      );
  } else if (!jobs.length) {
    body = (
      <div className="empty">
        <strong>No jobs{status ? ` ${status}` : ''}</strong>
        <span>
          A call sent with <code>Prefer: respond-async</code> becomes a job: answered <code>202</code> at
          once, run in the background as the same caller, and its result kept for a day.
        </span>
      </div>
    );
  } else {
    body = (
      <div style={{ overflowX: 'auto' }}>
        <table className="grid">
          <thead>
            <tr>
              <th>Job</th>
              <th>Query</th>
              <th>Caller</th>
              <th>Status</th>
              <th>Submitted</th>
              <th>Finished</th>
              <th>Rows</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.id} data-id={j.id}>
                <td className="mono" title={j.id}>
                  {j.id.slice(0, 12)}…
                </td>
                <td>
                  {j.query ?? <span className="dim">ad-hoc SQL</span>}
                  <div className="hint">
                    {j.connection} · {j.format}
                    {j.writes ? ' · writes' : ''}
                  </div>
                </td>
                <td>{j.caller ?? <span className="dim">you</span>}</td>
                <td>
                  <span className={`dot ${DOT[j.status] ?? 'off'}`} /> {j.status}
                  {j.cancel_requested && j.status === 'running' && <div className="hint">stopping</div>}
                  {j.error && (
                    <div className="hint" title={j.error.error}>
                      {j.error.code}
                    </div>
                  )}
                </td>
                <td>
                  <Time value={j.created_at} relative />
                </td>
                <td>
                  <Time value={j.finished_at} relative />
                </td>
                <td>{j.rows ?? '—'}</td>
                <td>
                  <div
                    className="actions"
                    hidden={
                      !(j.status === 'queued' || j.status === 'running') ||
                      (!j.request && !can('jobs.cancel'))
                    }
                  >
                    <button type="button" className="btn ghost sm danger" onClick={() => void cancel(j)}>
                      Cancel
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.hasNextPage && (
          <div className="panel-bar">
            <button
              type="button"
              className="btn ghost sm"
              disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            >
              Show more
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <PageTitle tab>Jobs</PageTitle>
          <span className="sub">
            <ExperimentalTag /> Calls sent with <code>Prefer: respond-async</code>, run in the background.
          </span>
        </div>
      </div>
      <div id="jobs-table" className="panel">
        <div className="panel-bar">
          <select
            id="jobs-status"
            aria-label="Status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">Any status</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <label className="switch">
            <input
              id="jobs-mine"
              type="checkbox"
              checked={mine}
              onChange={(e) => setMine(e.target.checked)}
            />
            Only mine
          </label>
          <span className="spacer" />
        </div>
        {body}
      </div>
    </>
  );
}
