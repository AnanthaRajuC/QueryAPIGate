import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseMetricsText } from '@/lib/metrics';
import { fakeBackend } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

afterEach(() => vi.unstubAllGlobals());

const METRICS = `# HELP queryapigate_requests_total Requests
# TYPE queryapigate_requests_total counter
queryapigate_requests_total{method="GET",status="200"} 18
queryapigate_requests_total{method="GET",status="404"} 2
queryapigate_active_queries 1
queryapigate_pool_active_connections 3
queryapigate_pool_idle_connections 4
queryapigate_rows_returned_total{connection="lite",dialect="sqlite"} 120
queryapigate_queries_total{connection="lite",dialect="sqlite",status="success",key="admin"} 9
queryapigate_queries_total{connection="lite",dialect="sqlite",status="error",key="admin"} 1
queryapigate_query_duration_seconds_sum{connection="lite",dialect="sqlite"} 0.5
queryapigate_query_duration_seconds_count{connection="lite",dialect="sqlite"} 10
queryapigate_query_share_refused_total{query="films"} 3
queryapigate_query_share_refused_total{query="rentals"} 2
`;

const metricsRoutes = () => ({
  ...baseRoutes(),
  'GET /metrics': () => new Response(METRICS, { headers: { 'Content-Type': 'text/plain' } }),
});

describe('Metrics', () => {
  it('parses Prometheus text, labels and escapes included', () => {
    const series = parseMetricsText('# c\nm_total{a="x\\"y",b="z"} 2.5\nbad line\ng 7\n');
    expect(series).toEqual([
      { name: 'm_total', labels: { a: 'x"y', b: 'z' }, value: 2.5 },
      { name: 'g', labels: {}, value: 7 },
    ]);
  });

  it('charts every API together, as a query has its own, with a tab a section', async () => {
    fakeBackend(metricsRoutes());
    renderAt('/metrics');
    const tabs = await screen.findByRole('tablist', { name: 'Metrics sections' });
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['Performance', 'Availability', 'Activity', 'APIs', 'Callers', 'Served by', 'Live']);
    await waitFor(() =>
      expect(document.getElementById('qm-lead')).toHaveTextContent(
        '40 runs of every API in this workspace over the last 24 hours',
      ),
    );
    // Performance first: the percentiles, one picked and charted
    const performance = document.getElementById('qm-performance')!;
    expect(within(performance).getByRole('button', { name: /p95/ })).toHaveTextContent('14 ms');
    await userEvent.click(within(tabs).getByRole('tab', { name: 'Activity' }));
    expect(screen.getByRole('heading', { name: 'Runs by API' })).toBeInTheDocument();
    expect(document.getElementById('qm-activity')).toHaveTextContent('2 more');
    await userEvent.click(within(tabs).getByRole('tab', { name: 'Callers' }));
    expect(screen.getByText('partner')).toBeInTheDocument();
    await userEvent.click(
      within(screen.getByRole('group', { name: 'Window' })).getByRole('button', { name: '30d' }),
    );
    await waitFor(() =>
      expect(document.getElementById('qm-lead')).toHaveTextContent('over the last 30 days'),
    );
  });

  it('takes a custom range, from and to in whole hours, kept in the address', async () => {
    fakeBackend(metricsRoutes());
    renderAt('/metrics?window=7d');
    await waitFor(() => expect(document.getElementById('qm-lead')).toHaveTextContent('over the last 7 days'));
    const window = screen.getByRole('group', { name: 'Window' });
    expect(within(window).getByRole('button', { name: '7d' })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(within(window).getByRole('button', { name: 'Custom' }));
    const form = screen.getByRole('form', { name: 'Custom range' });
    const from = within(form).getByLabelText('From');
    const to = within(form).getByLabelText('To');
    expect(from).toHaveValue('2026-10-03T00:00'); // where what is shown starts (the fixture's 7d does there)
    await userEvent.clear(from);
    await userEvent.type(from, '2026-10-03T12:00');
    await userEvent.clear(to);
    await userEvent.type(to, '2026-10-03T06:00');
    expect(within(form).getByRole('button', { name: 'Apply' })).toBeDisabled();
    expect(form).toHaveTextContent('From is before To.');
    await userEvent.clear(to);
    await userEvent.type(to, '2026-10-03T18:00');
    await userEvent.click(within(form).getByRole('button', { name: 'Apply' }));
    await waitFor(() =>
      expect(document.getElementById('qm-lead')).toHaveTextContent('over Oct 3 12:00 to Oct 3 18:00'),
    );
    expect(screen.queryByRole('form', { name: 'Custom range' })).toBeNull();
    expect(within(window).getByRole('button', { name: 'Custom' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(window).getByRole('button', { name: '7d' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('Oct 3 12:00 – Oct 3 18:00')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Availability' }));
    expect(screen.getByText('Availability (range)')).toBeInTheDocument();
    // back to a window
    await userEvent.click(within(window).getByRole('button', { name: '24h' }));
    await waitFor(() =>
      expect(document.getElementById('qm-lead')).toHaveTextContent('over the last 24 hours'),
    );
  });

  it('zooms to what is dragged across on a chart, and Esc cancels a drag', async () => {
    fakeBackend(metricsRoutes());
    renderAt('/metrics?section=activity');
    await waitFor(() =>
      expect(document.getElementById('qm-lead')).toHaveTextContent('over the last 24 hours'),
    );
    // the run bars: 24 hours across 240 px - 10 px an hour (jsdom lays nothing out, so the box is given)
    const bars = document.querySelector('#qm-activity .qm-zoom') as HTMLElement;
    vi.spyOn(bars, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 240 } as DOMRect);
    const drag = (el: Element, from: number, to: number, cancel = false) => {
      fireEvent.mouseDown(el, { clientX: from, button: 0 });
      fireEvent.mouseMove(document, { clientX: to });
      if (cancel) fireEvent.keyDown(document, { key: 'Escape' });
      fireEvent.mouseUp(document, { clientX: to });
    };
    fireEvent.mouseDown(bars, { clientX: 25, button: 0 });
    fireEvent.mouseMove(document, { clientX: 55 });
    expect(screen.getByRole('status')).toHaveTextContent('Oct 3 02:00 – Oct 3 06:00'); // what it will zoom to
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.mouseUp(document, { clientX: 55 });
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.getElementById('qm-lead')).toHaveTextContent('over the last 24 hours'); // cancelled
    drag(bars, 25, 25); // a click, not a drag: nothing
    expect(document.getElementById('qm-lead')).toHaveTextContent('over the last 24 hours');
    drag(bars, 55, 25); // either way
    await waitFor(() =>
      expect(document.getElementById('qm-lead')).toHaveTextContent('over Oct 3 02:00 to Oct 3 06:00'),
    );
    const window = screen.getByRole('group', { name: 'Window' });
    expect(within(window).getByRole('button', { name: 'Custom' })).toHaveAttribute('aria-pressed', 'true');
    // a line chart zooms the same way: its points across the plot, past the axis labels
    await userEvent.click(screen.getByRole('tab', { name: 'Performance' }));
    const latency = await screen.findByRole('img', { name: 'Latency by hour' });
    vi.spyOn(latency, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 800 } as DOMRect);
    drag(latency, 56, 56 + (736 * 2) / 3); // the 4 hours: points 0 to 2
    await waitFor(() =>
      expect(document.getElementById('qm-lead')).toHaveTextContent('over Oct 3 02:00 to Oct 3 05:00'),
    );
  });

  it('opens a custom range from its address', async () => {
    fakeBackend(metricsRoutes());
    renderAt('/metrics?section=availability&from=2026-10-01T00:00&to=2026-10-03T00:00');
    await waitFor(() =>
      expect(document.getElementById('qm-lead')).toHaveTextContent('over Oct 1 00:00 to Oct 3 00:00'),
    );
    expect(document.getElementById('qm-availability')).not.toBeNull();
  });

  it('lists each API with its own figures, sortable, each opening the API', async () => {
    fakeBackend(metricsRoutes());
    renderAt('/metrics?section=apis');
    await waitFor(() => expect(document.querySelector('[data-api="rentals"]')).not.toBeNull());
    const rows = () =>
      [...document.querySelectorAll('#metrics-apis tbody tr[data-api]')].map((r) =>
        r.getAttribute('data-api'),
      );
    expect(rows()).toEqual(['films', 'rentals']);
    const rentals = document.querySelector('[data-api="rentals"]') as HTMLElement;
    expect(rentals).toHaveTextContent('rentals20%8187.5%15 ms30 ms2');
    expect(screen.getByText(/2 more ran 2 runs/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^p95/ }));
    await userEvent.click(screen.getByRole('button', { name: /^p95/ }));
    expect(rows()).toEqual(['rentals', 'films']);
    await userEvent.type(screen.getByRole('searchbox', { name: 'Filter APIs' }), 'film');
    expect(rows()).toEqual(['films']);
    await userEvent.click(
      within(document.querySelector('[data-api="films"]') as HTMLElement).getByRole('link', {
        name: 'films',
      }),
    );
    expect(await screen.findByRole('heading', { name: 'API Repository' })).toBeInTheDocument();
  });

  it('says so when the runs cannot be read', async () => {
    fakeBackend({
      ...metricsRoutes(),
      'GET /api/v1/metrics': () =>
        new Response(JSON.stringify({ error: 'Forbidden', code: 'role_forbidden', request_id: 'r' }), {
          status: 403,
        }),
    });
    renderAt('/metrics');
    expect(await screen.findByText('Metrics could not be read')).toBeInTheDocument();
  });

  it('shows the tiles, the charts and the per-connection table on Live', async () => {
    fakeBackend(metricsRoutes());
    renderAt('/metrics?section=live');
    await waitFor(() => expect(document.querySelector('.stat-tiles')).not.toBeNull());
    const tiles = document.querySelector('.stat-tiles')!;
    expect(tiles).toHaveTextContent('Requests20');
    expect(tiles).toHaveTextContent('Error rate10.0%');
    expect(within(tiles as HTMLElement).getByText('10.0%')).toHaveClass('warn');
    expect(document.getElementById('metrics-pool-active')).toHaveTextContent('3');
    expect(document.getElementById('metrics-share-refused')).toHaveTextContent('5');
    expect(screen.getByText('Requests by status')).toBeInTheDocument();
    const row = screen.getByRole('row', { name: /^lite/ });
    expect(row).toHaveTextContent('lite10150 ms120');
    expect(document.getElementById('metrics-updated')).toHaveTextContent('Updated just now');
  });

  it('offers Retry when /metrics fails', async () => {
    fakeBackend({ ...baseRoutes(), 'GET /metrics': () => new Response('nope', { status: 500 }) });
    renderAt('/metrics?section=live');
    expect(await screen.findByText('Couldn’t load metrics')).toBeInTheDocument();
  });
});

const entries = [
  {
    timestamp: '2026-10-04 10:00:02',
    actor: 'admin',
    action: 'update_key',
    target: 'partner',
    changes: { rate_limit: { from: null, to: '60/minute' } },
  },
  {
    timestamp: '2026-10-04 10:00:01',
    actor: 'admin',
    action: 'delete_role',
    target: 'analyst',
    changes: { connections: ['lite'], allowed_ips: null, queries: [{ name: 'films', allow_writes: true }] },
  },
  {
    timestamp: '2026-10-04 10:00:00',
    actor: 'ops',
    action: 'create_connection',
    target: 'shop',
    changes: null,
  },
];

const auditRoutes = () => ({
  ...baseRoutes(),
  'GET /api/v1/audit': () => ({
    items: entries,
    total: 3,
    actions: ['create_connection', 'delete_role', 'update_key'],
    retention: 500,
  }),
});

describe('Audit log', () => {
  it('lists entries newest first with their changes, toned by action', async () => {
    fakeBackend(auditRoutes());
    renderAt('/audit-log');
    const table = () => document.getElementById('auditlog-table')!;
    await waitFor(() => expect(table().querySelectorAll('tbody tr')).toHaveLength(3));
    expect(document.getElementById('auditlog-sub')).toHaveTextContent('Keeps the last 500 entries.');
    expect(document.getElementById('auditlog-count')).toHaveTextContent('3 entries');
    expect(table()).toHaveTextContent('rate_limit: none → 60/minute');
    expect(table()).toHaveTextContent('connections: lite');
    expect(table()).toHaveTextContent('queries: {"name":"films","allow_writes":true}');
    expect(table()).not.toHaveTextContent('allowed_ips'); // an empty field of a snapshot is left out
    const tags = [...table().querySelectorAll('.tag.act')].map((t) => t.className);
    expect(tags).toEqual(['tag act ', 'tag act bad', 'tag act ok']);
  });

  it('filters by action and by actor / target / time', async () => {
    fakeBackend(auditRoutes());
    renderAt('/audit-log');
    const table = () => document.getElementById('auditlog-table')!;
    await waitFor(() => expect(table().querySelectorAll('tbody tr')).toHaveLength(3));
    await userEvent.selectOptions(screen.getByLabelText('Action'), 'delete_role');
    expect(table().querySelectorAll('tbody tr')).toHaveLength(1);
    expect(document.getElementById('auditlog-count')).toHaveTextContent('1 of 3 entries');
    await userEvent.selectOptions(screen.getByLabelText('Action'), '');
    await userEvent.type(screen.getByPlaceholderText('Filter by actor, target, time…'), 'ops');
    expect(table().querySelectorAll('tbody tr')).toHaveLength(1);
    await userEvent.type(screen.getByPlaceholderText('Filter by actor, target, time…'), 'zzz');
    expect(table()).toHaveTextContent('No entries match this filter.');
  });

  it('exports what is shown, as JSON', async () => {
    const createObjectURL = vi.fn(() => 'blob:x');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fakeBackend(auditRoutes());
    renderAt('/audit-log');
    await waitFor(() =>
      expect(document.getElementById('auditlog-table')!.querySelectorAll('tbody tr')).toHaveLength(3),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Export' }));
    expect(click).toHaveBeenCalled();
    expect(await screen.findByText('Exported 3 entries')).toBeInTheDocument();
    click.mockRestore();
  });

  it('shows the classic empty state', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/audit': () => ({ items: [], total: 0, actions: [], retention: 500 }),
    });
    renderAt('/audit-log');
    expect(await screen.findByText('No administrative changes recorded yet')).toBeInTheDocument();
  });
});
