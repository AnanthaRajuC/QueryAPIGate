import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { apiKey, baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

afterEach(() => vi.unstubAllGlobals());

const run = (query: string, executed_at: string, duration_ms: number | null, status = 'success') => ({
  query,
  version: 1,
  executed_at,
  status,
  key_name: 'partner',
  rows: 3,
  duration_ms,
});

// Ten API calls - one a server error, one a caller's mistake - beside the Console's own requests, which the tiles leave
// out (lib/metrics.ts isApiCall())
const metricsText = (apiCalls = 8) =>
  `queryapigate_requests_total{method="GET",endpoint="api.run_named_query",status="200",key="a"} ${apiCalls}\n` +
  'queryapigate_requests_total{method="GET",endpoint="api.run_named_query",status="400",key="a"} 1\n' +
  'queryapigate_requests_total{method="POST",endpoint="api.execute_sql_endpoint",status="500",key="a"} 1\n' +
  'queryapigate_requests_total{method="GET",endpoint="api.console_page",status="200",key="-"} 30\n' +
  'queryapigate_requests_total{method="GET",endpoint="api.metrics_endpoint",status="404",key="-"} 12\n' +
  'queryapigate_requests_total{method="MCP",endpoint="mcp.http",status="200",key="-"} 5\n' +
  'queryapigate_pool_active_connections 2\n';

const routes = () => ({
  ...baseRoutes(),
  'GET /metrics': () => new Response(metricsText()),
  'GET /api/v1/api-keys': () => ({
    items: [apiKey('old', { expires_at: '2000-01-01', expired: true })],
  }),
  'GET /api/v1/alerts': () => ({
    items: [
      {
        id: 'key_expired:old',
        severity: 'warning',
        kind: 'key_expired',
        title: "API key 'old' has expired",
        detail: 'It expired on 2000-01-01.',
        since: '2000-01-01',
        target: { type: 'key', name: 'old' },
      },
    ],
    checked_at: '2026-10-04 12:00:00',
  }),
  'GET /api/v1/audit': () => ({
    items: [
      {
        timestamp: '2026-10-04 10:00:00',
        actor: 'admin',
        action: 'create_key',
        target: 'old',
        changes: null,
      },
    ],
    total: 1,
    actions: ['create_key'],
    retention: 500,
  }),
  'GET /api/v1/history': (call: { search: URLSearchParams }) => ({
    items:
      call.search.get('limit') === '20'
        ? [run('films', '2026-10-04 10:00:02', 5), run('rentals', '2026-10-04 10:00:01', null, 'error')]
        : [run('films', '2026-10-04 10:00:02', 5), run('rentals', '2026-10-04 09:00:00', 90)],
    next_cursor: null,
  }),
});

/** The requests panel, once the lazily loaded page has rendered it. */
const panel = () =>
  waitFor(() => {
    const el = document.getElementById('home-requests-panel');
    if (!el) throw new Error('not rendered yet');
    return el;
  });

describe('Home', () => {
  it('is the screen the Console opens on: tiles, health, activity and recent requests', async () => {
    fakeBackend(routes());
    renderAt('/');
    expect(await screen.findByRole('heading', { name: 'Home' })).toBeInTheDocument();
    await waitFor(() => expect(document.getElementById('home-stats')).toHaveTextContent('API calls10'));
    expect(document.getElementById('home-stats')).toHaveTextContent('Error rate10.0%');
    expect(document.getElementById('home-pool-active')).toHaveTextContent('2');
    expect(
      await within(document.getElementById('home-health')!).findByText("API key 'old' has expired"),
    ).toBeInTheDocument();
    expect(within(document.getElementById('home-activity')!).getByText('create_key')).toHaveClass(
      'tag act ok',
    );
    const requests = document.getElementById('home-requests-panel')!;
    await waitFor(() => expect(within(requests).getByText('films')).toBeInTheDocument());
    // the failed run says so in words, not only in colour; a successful one's mark is labelled
    const failed = within(requests).getByText('rentals').closest('tr')!;
    expect(failed).toHaveTextContent('Failed');
    expect(failed.querySelector('.run-mark.bad')).not.toBeNull();
    expect(
      within(within(requests).getByText('films').closest('tr')!).getByRole('img', { name: 'Succeeded' }),
    ).toBeInTheDocument();
  });

  it('says its health in one line under the title, and starts things from beside it', async () => {
    fakeBackend(routes());
    renderAt('/');
    const health = await waitFor(() => {
      const el = document.getElementById('home-health');
      if (!el?.textContent?.includes('expired')) throw new Error('not yet');
      return el;
    });
    // the one alert, its severity in words, and a way to the Alerts screen
    expect(health).toHaveClass('warn');
    expect(health).toHaveTextContent("WarningAPI key 'old' has expired");
    expect(within(health).getByRole('button', { name: 'Open alerts' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'System health' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Quick actions' })).toBeNull();
    for (const action of ['New connection', 'API Designer', 'New API'])
      expect(screen.getByRole('button', { name: action })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New API' })).toHaveClass('primary');
    await userEvent.click(within(health).getByRole('button', { name: "API key 'old' has expired" }));
    expect(await screen.findByRole('heading', { name: 'Observability', level: 1 })).toBeInTheDocument();
  });

  it('names the most pressing alert first, and how many more there are', async () => {
    const alert = (id: string, severity: string, title: string) => ({
      id,
      severity,
      kind: 'key_expired',
      title,
      detail: '',
      since: '2000-01-01',
      target: null,
    });
    fakeBackend({
      ...routes(),
      'GET /api/v1/alerts': () => ({
        items: [
          alert('a', 'info', 'Something to know'),
          alert('b', 'critical', 'Open access'),
          alert('c', 'warning', 'Old key'),
        ],
        checked_at: '2026-10-04 12:00:00',
      }),
    });
    renderAt('/');
    const health = await waitFor(() => {
      const el = document.getElementById('home-health');
      if (!el?.textContent?.includes('Open access')) throw new Error('not yet');
      return el;
    });
    expect(health).toHaveClass('danger');
    expect(health).toHaveTextContent('CriticalOpen accessand 2 more');
    expect(within(health).getByRole('button', { name: 'All 3 alerts' })).toBeInTheDocument();
  });

  it('says so when all is clear, and when alerts cannot be read', async () => {
    fakeBackend({
      ...routes(),
      'GET /api/v1/alerts': () => ({ items: [], checked_at: '2026-10-04 12:00:00' }),
    });
    const first = renderAt('/');
    await waitFor(() =>
      expect(document.getElementById('home-health')).toHaveTextContent('OKNo issues detected.Alerts'),
    );
    first.unmount();
    fakeBackend({
      ...routes(),
      'GET /api/v1/alerts': () =>
        jsonResponse({ error: 'Forbidden', code: 'forbidden', request_id: 'r' }, 403),
    });
    renderAt('/');
    await waitFor(() =>
      expect(document.getElementById('home-health')).toHaveTextContent('Alerts need the admin key.'),
    );
  });

  it('follows the 2-second poll in every tile, and counts only API calls, failures being the server-side ones', async () => {
    let polls = 0;
    fakeBackend({ ...routes(), 'GET /metrics': () => new Response(metricsText(8 + 10 * polls++)) });
    renderAt('/');
    const stats = await waitFor(() => {
      const el = document.getElementById('home-stats');
      if (!el?.textContent?.includes('API calls10')) throw new Error('not yet');
      return el;
    });
    const tile = (label: string) =>
      [...stats.querySelectorAll<HTMLElement>('.stat-tile')].find((t) =>
        t.querySelector('.label')?.textContent?.startsWith(label),
      )!;
    // a caller's 400 isn't the server failing, nor are the Console's own requests, nor MCP's transport
    expect(tile('Error rate')).toHaveAttribute(
      'title',
      expect.stringContaining("Calls that failed on the server's side (5xx): 1 of"),
    );
    expect(tile('Error rate').title).toContain(
      "Refused for the caller's own mistake (4xx - a bad parameter, no key, a rate limit): 1.",
    );
    const first = Number(tile('API calls').querySelector('.value')!.textContent);
    await waitFor(
      () => expect(Number(tile('API calls').querySelector('.value')!.textContent)).toBeGreaterThan(first),
      {
        timeout: 4500,
      },
    );
  }, 8000);

  it('has five live tiles - the pool as one, active and idle - and links to what is configured, with counts', async () => {
    fakeBackend(routes());
    renderAt('/');
    const stats = await waitFor(() => {
      const el = document.getElementById('home-stats');
      if (!el?.textContent?.includes('API calls10')) throw new Error('not yet');
      return el;
    });
    expect([...stats.querySelectorAll('.stat-tile .label')].map((l) => l.textContent)).toEqual([
      'API calls',
      'Error rate',
      'Active queries',
      'Pool connections',
      'Rate limit rejections',
    ]);
    // the pool's two gauges in one tile, still polled live
    const pool = stats.querySelectorAll('.stat-tile')[3]!;
    expect(pool).toHaveTextContent('2 active0 idle');
    expect(pool.querySelector('.live-dot')).toHaveAttribute('title', 'Updates every 2s');
    expect(document.getElementById('home-pool-idle')).toHaveTextContent('0');
    // 10% errors: the error rate warns, as before
    expect(stats.querySelectorAll('.stat-tile .value')[1]).toHaveClass('warn');
    const configured = within(screen.getByRole('navigation', { name: 'Configured' }));
    await waitFor(() =>
      expect(configured.getByRole('link', { name: /^API keys/ })).toHaveTextContent('API keys 1'),
    );
    expect(configured.getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Connections 1 / 1', '/connections'],
      ['APIs 2', '/queries'],
      ['API keys 1', '/api-keys'],
      ['Roles 1', '/roles'],
    ]);
    await userEvent.click(configured.getByRole('link', { name: /^APIs/ }));
    expect(await screen.findByRole('heading', { name: 'API', level: 1 })).toBeInTheDocument();
  });

  it('shows eight runs with their column headings, the rest behind Show more, times short', async () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      run(`q${i + 1}`, `2026-10-04 10:${String(59 - i).padStart(2, '0')}:00`, i + 1),
    );
    fakeBackend({ ...routes(), 'GET /api/v1/history': () => ({ items: many, next_cursor: null }) });
    renderAt('/');
    const requests = await panel();
    await waitFor(() => expect(within(requests).getByText('q1')).toBeInTheDocument());
    expect(
      within(requests)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Time', 'Query', 'Connection', 'Caller', 'Rows', 'Duration']);
    expect(within(requests).getAllByRole('row')).toHaveLength(1 + 8);
    // "Oct 4, 10:59:00" - no year - with the exact time and its zone on hover
    const time = within(requests).getAllByRole('row')[1]!.querySelector('time')!;
    expect(time).toHaveTextContent(/^Oct 4, \d\d:59:00$/);
    expect(time.getAttribute('title')).toMatch(/^2026-10-04 \d\d:59:00 \(/);
    const more = within(requests).getByRole('button', { name: 'Show 12 more' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(more);
    expect(within(requests).getAllByRole('row')).toHaveLength(1 + 20);
    await userEvent.click(within(requests).getByRole('button', { name: 'Show fewer' }));
    expect(within(requests).getAllByRole('row')).toHaveLength(1 + 8);
  });

  it('lists recent activity beside the requests: action, target and time, and a link to the audit log', async () => {
    fakeBackend(routes());
    renderAt('/');
    const activity = within(
      await waitFor(() => {
        const el = document.getElementById('home-activity');
        if (!el?.textContent?.includes('create_key')) throw new Error('not yet');
        return el;
      }),
    );
    expect(activity.getByRole('heading', { name: 'Recent activity', level: 2 })).toBeInTheDocument();
    expect(activity.getByRole('link', { name: 'Audit log' })).toHaveAttribute('href', '/audit-log');
    // the target opens the screen it most likely belongs to
    expect(activity.getByRole('link', { name: 'old' })).toHaveAttribute('href', '/api-keys');
    expect(activity.getByText('Oct 4, ', { exact: false })).toBeInTheDocument();
  });

  it('Slowest ranks the stored runs by duration', async () => {
    fakeBackend(routes());
    renderAt('/');
    const requests = await panel();
    const slowest = within(requests).getByRole('button', { name: 'Slowest' });
    expect(slowest).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(slowest);
    expect(slowest).toHaveAttribute('aria-pressed', 'true');
    expect(within(requests).getByRole('heading', { name: 'Slowest queries' })).toBeInTheDocument();
    await waitFor(() => expect(within(requests).getAllByRole('row')).toHaveLength(3));
    expect(within(requests).getAllByRole('row')[1]).toHaveTextContent('rentals');
  });

  it('a request opens its query on the History tab', async () => {
    fakeBackend(routes());
    renderAt('/');
    const requests = await panel();
    await userEvent.click(await within(requests).findByRole('link', { name: 'films' }));
    await waitFor(() =>
      expect(document.querySelector('#query-detail button[data-subtab="history"]')).toHaveClass('on'),
    );
  });

  it('shows an ad-hoc run as ad-hoc SQL, not as a query to open', async () => {
    fakeBackend({
      ...routes(),
      'GET /api/v1/history': () => ({
        items: [
          {
            query: null,
            version: null,
            kind: 'adhoc',
            executed_at: '2026-10-04 10:00:03',
            status: 'success',
            key_name: 'agent',
            transport: 'mcp',
            connection_name: 'lite',
            sql: 'SELECT id, title FROM film WHERE rating = :rating',
            params: ['rating'],
            rows: 4,
            duration_ms: 2,
          },
        ],
        next_cursor: null,
      }),
    });
    renderAt('/');
    const requests = await panel();
    await waitFor(() => expect(within(requests).getByText('ad-hoc')).toBeInTheDocument());
    expect(requests).toHaveTextContent('SELECT id, title FROM film WHERE rating = :rating');
    expect(requests).toHaveTextContent('lite');
    expect(within(requests).queryByRole('button', { name: /SELECT/ })).toBeNull();
  });
});
