import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ALERT_TABS, type Alert } from '@/app/alerts';
import { fakeBackend } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const alert = (
  id: string,
  severity: string,
  title: string,
  target: Record<string, string> | null = null,
) => ({
  id,
  severity,
  kind: id.split(':')[0],
  title,
  detail: 'What to do about it.',
  since: '2026-10-04 09:00:00',
  target,
});

const ALERTS = [
  alert('connection_failing:pg', 'critical', "Connection 'pg' is failing", {
    type: 'connection',
    name: 'pg',
  }),
  alert('query_slow:films', 'warning', "Query 'films' is slow", { type: 'query', name: 'films' }),
  alert('key_expiring:partner', 'warning', "API key 'partner' expires in 3 days", {
    type: 'key',
    name: 'partner',
  }),
  alert('key_unused:old', 'info', "API key 'old' hasn't been used in 120 days", { type: 'key', name: 'old' }),
];

const routes = (items: unknown[] = ALERTS) => ({
  ...baseRoutes(),
  'GET /api/v1/alerts': () => ({ items, checked_at: '2026-10-04 12:00:00' }),
});

describe('Alerts', () => {
  it('lists them in a table grouped by severity, most severe first, with where to fix each', async () => {
    fakeBackend(routes());
    renderAt('/alerts');
    const critical = await screen.findByText("Connection 'pg' is failing");
    expect(critical.closest('#alerts-critical')).not.toBeNull();
    expect(within(document.getElementById('alerts-warning')!).getAllByText(/slow|expires/)).toHaveLength(2);
    expect(within(document.getElementById('alerts-info')!).getByText(/hasn't been used/)).toBeInTheDocument();
    expect([...document.querySelectorAll('#alerts-list tbody')].map((g) => g.id)).toEqual([
      'alerts-critical',
      'alerts-warning',
      'alerts-info',
    ]);
    const slow = document.querySelector('[data-alert="query_slow:films"]') as HTMLElement;
    // the check it comes from, and what it is about
    expect(slow.querySelector('.alert-check')).toHaveTextContent('Slow queries');
    expect(slow.querySelector('.alert-affects')).toHaveTextContent('filmsQuery');
    expect(
      (document.querySelector('[data-alert="key_expiring:partner"]') as HTMLElement).querySelector(
        '.alert-since',
      ),
    ).toHaveTextContent(/^Expires /);
    await userEvent.click(within(slow).getByRole('button', { name: 'Open query' }));
    expect(await screen.findByRole('heading', { name: 'API Repository' })).toBeInTheDocument();
  });

  it('narrows them by severity, each with its count', async () => {
    fakeBackend(routes());
    renderAt('/alerts');
    const row = await screen.findByRole('group', { name: 'Severity' });
    await waitFor(() =>
      expect([...row.querySelectorAll('button')].map((b) => b.textContent)).toEqual([
        'All4',
        'Critical1',
        'Warning2',
        'For your information1',
      ]),
    );
    expect(within(row).getByRole('button', { name: /^All/ })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(within(row).getByRole('button', { name: /^Warning/ }));
    expect(screen.getByText("Query 'films' is slow")).toBeInTheDocument();
    expect(screen.queryByText("Connection 'pg' is failing")).toBeNull();
    expect(document.getElementById('alerts-critical')).toBeNull();
    expect(screen.getByText('2 alerts')).toBeInTheDocument();
  });

  it('has a tab per check, each with its count, its alerts and what it watches', async () => {
    fakeBackend(routes());
    renderAt('/alerts');
    const tabs = await screen.findByRole('tablist', { name: 'Checks' });
    await waitFor(() =>
      expect([...tabs.querySelectorAll('[role=tab]')].map((t) => t.textContent)).toEqual([
        'All4',
        'Key expiry1',
        'Unused keys1',
        'Failing connections1',
        'Query errors0',
        'Slow queries1',
        'Rate limits0',
        'Delivery0',
        'Agents0',
        'Sign-in0',
        'Open access0',
        'Audit log0',
        'Secrets0',
        'Instances0',
        'Run history0',
      ]),
    );
    expect(
      within(tabs)
        .getByRole('tab', { name: /Failing connections/ })
        .querySelector('.n'),
    ).toHaveClass('critical');
    await userEvent.click(within(tabs).getByRole('tab', { name: /Slow queries/ }));
    expect(within(tabs).getByRole('tab', { name: /Slow queries/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText("Query 'films' is slow")).toBeInTheDocument();
    expect(screen.queryByText("Connection 'pg' is failing")).toBeNull();
    expect(screen.getByText(/typical \(median\) run/)).toBeInTheDocument();
    await userEvent.click(within(tabs).getByRole('tab', { name: /Rate limits/ }));
    expect(screen.getByText('Nothing to report from this check right now.')).toBeInTheDocument();
    expect(screen.getByText(/refused by their own rate_limit/)).toBeInTheDocument();
  });

  it('filters by what it affects and by text', async () => {
    fakeBackend(routes());
    renderAt('/alerts');
    await screen.findByText("Connection 'pg' is failing");
    const affects = await screen.findByRole('combobox', { name: 'Affects' });
    // only what something here is about
    expect([...affects.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      'Affects anything',
      'API keys',
      'Queries',
      'Connections',
    ]);
    await userEvent.selectOptions(affects, 'key');
    expect(screen.getByText(/expires in 3 days/)).toBeInTheDocument();
    expect(screen.getByText(/hasn't been used/)).toBeInTheDocument();
    expect(screen.queryByText("Query 'films' is slow")).toBeNull();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search alerts' }), 'partner');
    expect(screen.queryByText(/hasn't been used/)).toBeNull();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search alerts' }), 'zzz');
    expect(screen.getByText(/No alerts match these filters/)).toBeInTheDocument();
    await userEvent.click(
      within(document.getElementById('alerts-list')!).getByRole('button', { name: 'Clear filters' }),
    );
    expect(screen.getAllByRole('row').filter((r) => r.hasAttribute('data-alert'))).toHaveLength(4);
  });

  it('opens a check from its address, as Home links to it', async () => {
    fakeBackend(routes());
    renderAt('/');
    await waitFor(() => expect(document.getElementById('home-health')).not.toBeNull());
    // Home names the most pressing alert - the critical one
    await userEvent.click(
      await within(document.getElementById('home-health')!).findByText("Connection 'pg' is failing"),
    );
    const checks = await screen.findByRole('tablist', { name: 'Checks' });
    expect(within(checks).getByRole('tab', { selected: true })).toHaveTextContent('Failing connections');
    expect(screen.queryByText("Query 'films' is slow")).toBeNull();
  });

  it('counts critical and warning alerts on the bell and in the sidebar, red while any is critical', async () => {
    fakeBackend(routes());
    renderAt('/');
    const bell = await screen.findByRole('button', { name: 'Alerts: 3 need attention' });
    expect(bell.querySelector('.badge')).toHaveTextContent('3');
    expect(bell.querySelector('.badge')).toHaveClass('critical');
    // in the sidebar, on Observability - whose page has Alerts as a tab
    const observability = screen.getByRole('tab', { name: /^Observability/ });
    await waitFor(() => expect(observability).toHaveTextContent('Observability3'));
    expect(observability.querySelector('.count')).toHaveClass('attention', 'danger');
    await userEvent.click(bell);
    expect(await screen.findByRole('heading', { name: /^Alerts/ })).toBeInTheDocument();
    const tab = within(screen.getByRole('navigation', { name: 'Observability' })).getByRole('link', {
      name: /Alerts/,
    });
    await waitFor(() => expect(tab).toHaveTextContent('Alerts3'));
  });

  it('dismisses one in this browser, and can bring it back', async () => {
    fakeBackend(routes());
    renderAt('/alerts');
    const row = () => document.querySelector('[data-alert="connection_failing:pg"]') as HTMLElement | null;
    await waitFor(() => expect(row()).not.toBeNull());
    await userEvent.click(within(row()!).getByRole('button', { name: 'Dismiss' }));
    expect(document.getElementById('alerts-critical')).toBeNull();
    expect(screen.getByRole('button', { name: 'Alerts: 2 need attention' })).toBeInTheDocument();
    const severity = screen.getByRole('group', { name: 'Severity' });
    await userEvent.click(within(severity).getByRole('button', { name: 'Dismissed1' }));
    expect(row()!.closest('#alerts-dismissed')).not.toBeNull();
    await userEvent.click(within(row()!).getByRole('button', { name: 'Restore' }));
    await userEvent.click(within(severity).getByRole('button', { name: /^All/ }));
    expect(row()!.closest('#alerts-critical')).not.toBeNull();
    expect(within(severity).queryByRole('button', { name: /^Dismissed/ })).toBeNull();
  });

  it('forgets a dismissal once its alert clears, so the problem coming back is shown again', async () => {
    localStorage.setItem(
      'queryapigate-ui-dismissed-alerts',
      JSON.stringify({ 'connection_failing:pg': Date.now(), 'query_slow:gone': Date.now() }),
    );
    fakeBackend(routes());
    renderAt('/alerts');
    await screen.findByText("Query 'films' is slow");
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('queryapigate-ui-dismissed-alerts')!)).toEqual({
        'connection_failing:pg': expect.any(Number),
      }),
    );
  });

  it('puts every kind of alert in a tab of its own', () => {
    // a Record over the kinds the API names: a kind added to it fails the type check until it is listed here
    const every: Record<Alert['kind'], true> = {
      open_server: true,
      break_glass_used: true,
      connection_failing: true,
      key_expired: true,
      key_expiring: true,
      query_errors: true,
      query_timeouts: true,
      query_slow: true,
      key_rate_limited: true,
      client_rate_limited: true,
      query_limited: true,
      history_failed: true,
      history_dropped: true,
      query_share: true,
      instances_not_shared: true,
      instances_cache_differs: true,
      instances_versions_differ: true,
      rate_limits_not_shared: true,
      export_failing: true,
      key_unused: true,
      agent_unusual_volume: true,
      sso_unreachable: true,
      writes_awaiting_approval: true,
      encryption_key_rotation_incomplete: true,
      quota_nearly_used: true,
      audit_chain_broken: true,
      audit_delivery_behind: true,
      secret_provider_failing: true,
      webhook_failing: true,
    };
    const tabs = Object.keys(every).map((kind) =>
      ALERT_TABS.filter((t) => (t.kinds as string[]).includes(kind)),
    );
    expect(Object.keys(every).filter((_, i) => tabs[i]!.length !== 1)).toEqual([]);
  });

  it('opens Webhooks from a failing webhook', async () => {
    fakeBackend({
      ...routes([
        alert('webhook_failing:crm', 'warning', "Webhook 'crm' is failing", { type: 'webhook', name: 'crm' }),
      ]),
      'GET /api/v1/webhooks': () => ({ items: [] }),
    });
    renderAt('/alerts/delivery');
    await screen.findByText("Webhook 'crm' is failing");
    await userEvent.click(screen.getByRole('button', { name: 'Open webhooks' }));
    await waitFor(() => expect(document.getElementById('crumb-page')).toHaveTextContent('Webhooks'));
  });

  it('says all clear when there is nothing', async () => {
    fakeBackend(routes([]));
    renderAt('/alerts');
    expect(await screen.findByText('All clear')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Alerts: all clear' })).toBeInTheDocument();
  });

  it('has no bell for a key that cannot read alerts', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/alerts': () =>
        new Response(JSON.stringify({ error: 'Forbidden', code: 'admin_only', request_id: 'r' }), {
          status: 403,
        }),
    });
    renderAt('/alerts');
    expect(await screen.findByText('Couldn’t check for alerts')).toBeInTheDocument();
    expect(document.getElementById('alerts-bell')).toBeNull();
  });
});
