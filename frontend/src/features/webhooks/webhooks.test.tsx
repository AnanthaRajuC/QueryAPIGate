import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

afterEach(() => vi.unstubAllGlobals());

const me = (role: string, capabilities: string[]) => () => ({
  name: `${role}-1`,
  role,
  via: 'token',
  capabilities,
  data_access: role !== 'auditor',
});
const ADMIN_CAPS = [
  'webhooks.read',
  'webhooks.write',
  'jobs.read',
  'jobs.cancel',
  'connections.read',
  'queries.read',
  'access.read',
  'settings.read',
  'self',
];
const SECRET = 'whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const delivery = {
  last_event_id: 41,
  delivered: 12,
  dropped: 0,
  last_delivered_at: '2026-12-05 09:00:00',
  last_attempt_at: '2026-12-05 09:00:00',
  next_attempt_at: null,
  attempts: 0,
  last_error: null,
  last_error_at: null,
  failing_since: null,
  failing: false,
};
const aWebhook = {
  name: 'crm-sync',
  url: 'https://crm.example.com/hooks/qag',
  types: ['job.finished'],
  filters: { query: 'month_end_report' },
  active: true,
  as_key: null,
  description: null,
  created_at: '2026-12-05 08:00:00',
  updated_at: '2026-12-05 08:00:00',
  previous_expires_at: null,
  delivery,
};
const failing = {
  ...aWebhook,
  name: 'old-erp',
  url: 'https://erp.example.com/in',
  delivery: {
    ...delivery,
    delivered: 0,
    attempts: 7,
    last_error: 'HTTP 503',
    failing: true,
    failing_since: '2026-12-04 08:00:00',
  },
};
const settings = (on: 'on' | 'off') => () => ({
  items: [
    {
      id: 'jobs',
      title: 'Async jobs and webhooks',
      description: '',
      rows: [
        {
          label: 'Webhooks',
          description: '',
          env: 'QUERYAPIGATE_WEBHOOKS',
          value: on,
          source: 'env',
          env_value: null,
          experimental: true,
        },
      ],
    },
  ],
});

describe('Webhooks', () => {
  it('lists webhooks with how their delivery stands', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': me('admin', ADMIN_CAPS),
      'GET /api/v1/settings': settings('on'),
      'GET /api/v1/webhooks': () => ({ items: [aWebhook, failing] }),
    });
    renderAt('/webhooks');
    const row = (await screen.findByText('https://crm.example.com/hooks/qag')).closest('tr')!;
    expect(row).toHaveTextContent('12 delivered');
    expect(row).toHaveTextContent('query=month_end_report');
    const bad = screen.getByText('https://erp.example.com/in').closest('tr')!;
    expect(bad).toHaveTextContent('failing');
    expect(bad).toHaveTextContent('7 attempt(s): HTTP 503');
    expect(screen.queryByText(/Webhooks are off/)).toBeNull();
  });

  it('creates a webhook and shows its secret once', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': me('admin', ADMIN_CAPS),
      'GET /api/v1/settings': settings('off'),
      'GET /api/v1/webhooks': () => ({ items: [] }),
      'POST /api/v1/webhooks': () => jsonResponse({ ...aWebhook, secret: SECRET }, 201),
    });
    renderAt('/webhooks');
    expect(await screen.findByText(/Webhooks are off/)).toBeInTheDocument();
    await userEvent.click((await screen.findAllByRole('button', { name: 'New webhook' }))[0]!);
    // a screen of its own, which still says webhooks are off
    const drawer = await screen.findByRole('form', { name: 'New webhook' });
    expect(screen.getByText(/Webhooks are off/)).toBeInTheDocument();
    await userEvent.type(within(drawer).getByLabelText('Name'), 'crm-sync');
    const url = within(drawer).getByLabelText('URL');
    await userEvent.clear(url);
    await userEvent.type(url, 'https://crm.example.com/hooks/qag');
    await userEvent.click(within(drawer).getByRole('checkbox', { name: /query\.run/ }));
    expect(drawer.querySelector('#w-every-run')).toHaveTextContent('Every run of the workspace');
    await userEvent.selectOptions(within(drawer).getByLabelText('Status'), 'success');
    const summary = document.getElementById('newwebhook-summary')!;
    expect(summary).toHaveTextContent('Eventsjob.finished, query.run');
    expect(summary).toHaveTextContent('Onlystatus success');
    expect(drawer).toHaveTextContent('Every run of the workspace, one POST each');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Create' }));
    // the secret, shown once on the screen itself; Done goes back to the list
    const created = await screen.findByRole('region', { name: 'Webhook created' });
    expect(within(created).getByDisplayValue(SECRET)).toBeInTheDocument();
    expect(within(created).getByText(/webhook-signature/)).toBeInTheDocument();
    await userEvent.click(within(created).getByRole('button', { name: 'Done' }));
    expect(await screen.findAllByRole('button', { name: 'New webhook' })).not.toHaveLength(0);
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/webhooks')!.body).toEqual({
      name: 'crm-sync',
      url: 'https://crm.example.com/hooks/qag',
      types: ['job.finished', 'query.run'],
      filters: { status: 'success' },
      as_key: null,
      active: true,
      description: null,
    });
  });

  it('sends a test event and says what the receiver answered', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': me('admin', ADMIN_CAPS),
      'GET /api/v1/webhooks': () => ({ items: [aWebhook] }),
      'POST /api/v1/webhooks/crm-sync/test': () => ({ status: 204, error: null, delivered: true }),
    });
    renderAt('/webhooks');
    const row = (await screen.findByText('https://crm.example.com/hooks/qag')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Test' }));
    expect(await screen.findByText('crm-sync answered 204')).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/v1/webhooks/crm-sync/test')).toBe(true);
  });

  it('rotates the secret, signing with both for the chosen time', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': me('admin', ADMIN_CAPS),
      'GET /api/v1/webhooks': () => ({ items: [aWebhook] }),
      'POST /api/v1/webhooks/crm-sync/rotate': () => ({
        ...aWebhook,
        previous_expires_at: '2026-12-06 09:00:00',
        secret: SECRET,
      }),
    });
    renderAt('/webhooks');
    const row = (await screen.findByText('https://crm.example.com/hooks/qag')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Rotate' }));
    const drawer = document.getElementById('drawer')!;
    await userEvent.selectOptions(within(drawer).getByLabelText(/Keep signing with the old secret/), '60');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Rotate secret' }));
    expect(await within(drawer).findByDisplayValue(SECRET)).toBeInTheDocument();
    expect(within(drawer).getByText(/signed with both until/)).toBeInTheDocument();
    expect(calls.find((c) => c.path === '/api/v1/webhooks/crm-sync/rotate')!.body).toEqual({
      grace_minutes: 60,
    });
  });

  it('a developer sees webhooks but cannot change them', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': me('developer', ['webhooks.read', 'queries.read', 'self']),
      'GET /api/v1/webhooks': () => ({ items: [aWebhook] }),
    });
    renderAt('/webhooks');
    const row = (await screen.findByText('https://crm.example.com/hooks/qag')).closest('tr')!;
    expect(within(row).queryByRole('button', { name: 'Test' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New webhook' })).toBeNull();
  });
});

const aJob = {
  id: 'job_8f2c1a9e04b7d3e15c6a2b9f0d4e7a31',
  status: 'running',
  query: 'month_end_report',
  kind: 'saved',
  version: 1,
  connection: 'shop',
  format: 'csv',
  writes: false,
  created_at: '2026-12-05 09:00:00',
  started_at: '2026-12-05 09:00:01',
  finished_at: null,
  rows: null,
  cancel_requested: false,
  caller: 'key:reports-app',
};

describe('Jobs', () => {
  it("lists the workspace's jobs and cancels a running one", async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': me('admin', ADMIN_CAPS),
      'GET /api/v1/jobs': () => ({
        items: [
          aJob,
          {
            ...aJob,
            id: 'job_00000000000000000000000000000002',
            status: 'failed',
            error: { error: 'The job ran longer than QUERYAPIGATE_JOB_TIMEOUT allows', code: 'job_timeout' },
          },
        ],
        next_cursor: null,
      }),
      'DELETE /api/v1/jobs/job_8f2c1a9e04b7d3e15c6a2b9f0d4e7a31': () =>
        jsonResponse({ ...aJob, cancel_requested: true }, 202),
    });
    vi.stubGlobal('confirm', () => true);
    renderAt('/jobs');
    const rows = await screen.findAllByText('month_end_report');
    const running = rows[0]!.closest('tr')!;
    expect(running).toHaveTextContent('key:reports-app');
    expect(rows[1]!.closest('tr')!).toHaveTextContent('job_timeout');
    expect(within(rows[1]!.closest('tr')!).queryByRole('button', { name: 'Cancel' })).toBeNull();
    await userEvent.click(within(running).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'DELETE' && c.path === `/api/v1/jobs/${aJob.id}`)).toBe(true),
    );
  });

  it('says when async jobs are off', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': me('admin', ADMIN_CAPS),
      'GET /api/v1/jobs': () =>
        jsonResponse({ error: 'Async jobs are off on this server', code: 'jobs_disabled' }, 404),
    });
    renderAt('/jobs');
    expect(await screen.findByText('Async jobs are off')).toBeInTheDocument();
  });

  it('filters by status', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': me('admin', ADMIN_CAPS),
      'GET /api/v1/jobs': () => ({ items: [], next_cursor: null }),
    });
    renderAt('/jobs');
    await screen.findByText(/No jobs/);
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'failed');
    await waitFor(() =>
      expect(calls.some((c) => c.path === '/api/v1/jobs' && c.search.get('status') === 'failed')).toBe(true),
    );
  });
});
