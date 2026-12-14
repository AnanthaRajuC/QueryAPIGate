import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { apiKey, baseRoutes, summary } from '@/test/fixtures';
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

// /metrics on its nth read: `partner` calling `films` 10 times more each read - one in ten failing on the server's side
// - and `ops` `rentals` once more, from its cache after the first, beside a caller's mistake and the Console's own requests, which leave the numbers
// (lib/metrics.ts isApiCall()); `team-b`'s names are another workspace's.
const metricsText = (n = 0) => {
  const films = 10 + 10 * n;
  const failed = 1 + n;
  return (
    'process_start_time_seconds 1000\n' +
    `queryapigate_requests_total{method="GET",endpoint="api.run_named_query",status="200",key="partner"} ${films - failed}\n` +
    `queryapigate_requests_total{method="GET",endpoint="api.run_named_query",status="500",key="partner"} ${failed}\n` +
    `queryapigate_requests_total{method="GET",endpoint="api.run_named_query",status="200",key="ops"} ${1 + n}\n` +
    'queryapigate_requests_total{method="GET",endpoint="api.run_named_query",status="400",key="partner"} 1\n' +
    `queryapigate_requests_total{method="GET",endpoint="api.run_named_query",status="429",key="ops"} ${n ? 2 : 0}\n` +
    'queryapigate_requests_total{method="GET",endpoint="api.console_page",status="200",key="-"} 30\n' +
    'queryapigate_requests_total{method="MCP",endpoint="mcp.http",status="200",key="-"} 5\n' +
    `queryapigate_saved_query_calls_total{query="films",status="200",cache="none"} ${films - failed}\n` +
    `queryapigate_saved_query_calls_total{query="films",status="500",cache="none"} ${failed}\n` +
    'queryapigate_saved_query_calls_total{query="rentals",status="200",cache="miss"} 1\n' +
    `queryapigate_saved_query_calls_total{query="rentals",status="200",cache="hit"} ${n}\n` +
    'queryapigate_saved_query_calls_total{query="team-b/secret",status="200",cache="none"} 500\n' +
    `queryapigate_queries_total{connection="lite",dialect="sqlite",status="success",key="partner"} ${films + n}\n` +
    `queryapigate_request_duration_seconds_bucket{method="GET",endpoint="api.run_named_query",le="0.005"} ${films}\n` +
    `queryapigate_request_duration_seconds_bucket{method="GET",endpoint="api.run_named_query",le="0.01"} ${films + 1 + n}\n` +
    `queryapigate_request_duration_seconds_bucket{method="GET",endpoint="api.run_named_query",le="+Inf"} ${films + 1 + n}\n` +
    `queryapigate_rate_limit_rejections_total ${n ? 2 : 0}\n` +
    'queryapigate_pool_active_connections 2\n'
  );
};

const ME = {
  name: 'alice',
  role: 'owner',
  via: 'token',
  capabilities: [
    'observe',
    'self',
    'settings.read',
    'access.read',
    'access.write',
    'queries.read',
    'queries.write',
  ],
  data_access: true,
  workspace: 'default',
  server_wide: true,
  workspaces: {},
};

const routes = () => {
  let reads = 0;
  return {
    ...baseRoutes(),
    'GET /api/v1/me': () => ME,
    // rentals is cached for 30 s
    'GET /api/v1/queries': () => ({
      items: [summary('films', 1, 2), summary('rentals', 1, 1, { collection: null, cache_ttl: 30 })],
    }),
    'GET /metrics': () => new Response(metricsText(reads++)),
    'GET /ready': () => ({ status: 'ready', checks: { metadata_store: 'ok' } }),
    'GET /api/v1/api-keys': () => ({
      items: [
        apiKey('old', { expires_at: '2000-01-01', expired: true }),
        apiKey('ops', { rate_limit: '60/minute' }),
      ],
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
  };
};

/** An element by id, once it holds `text` - the live parts need two reads of /metrics, two seconds apart. */
const holding = (id: string, text: string, timeout = 5000) =>
  waitFor(
    () => {
      const el = document.getElementById(id);
      if (!el?.textContent?.includes(text)) throw new Error(`#${id} lacks ${text}: ${el?.textContent}`);
      return el;
    },
    { timeout },
  );

/** The requests panel, once the lazily loaded page has rendered it. */
const panel = () =>
  waitFor(() => {
    const el = document.getElementById('home-requests-panel');
    if (!el) throw new Error('not rendered yet');
    return el;
  });

describe('Home', () => {
  it('is the screen the Console opens on: health, live numbers, activity and recent requests', async () => {
    fakeBackend(routes());
    renderAt('/');
    expect(await screen.findByRole('heading', { name: 'Home' })).toBeInTheDocument();
    expect(
      await within(document.getElementById('home-health')!).findByText("API key 'old' has expired"),
    ).toBeInTheDocument();
    expect(await within(document.getElementById('home-activity')!).findByText('create_key')).toHaveClass(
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
    // once /metrics has been read twice: the numbers, as rates
    await holding('home-pool-active', '2');
    expect(await holding('home-rate', '')).not.toHaveTextContent('…');
    // how long it has been up, beside the numbers, and since when (process_start_time_seconds 1000: 1970)
    const uptime = document.getElementById('home-uptime')!.closest('.stat-tile')!;
    expect(uptime).toHaveTextContent(/Uptime\d+d \d+h/);
    expect(uptime).toHaveTextContent(/Since (Dec 31|Jan 1)/);
  }, 8000);

  it('says its health in one sentence, and starts things from beside the title', async () => {
    fakeBackend(routes());
    renderAt('/');
    const health = await holding('home-health', 'expired');
    // the one alert, its severity said, and a way to the Alerts screen
    expect(health).toHaveClass('warn');
    expect(within(health).getByRole('img', { name: 'Warning' })).toBeInTheDocument();
    expect(within(health).getByRole('link', { name: 'Open alerts' })).toHaveAttribute('href', '/alerts');
    for (const action of ['New connection', 'API Designer', 'New API'])
      expect(screen.getByRole('button', { name: action })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New API' })).toHaveClass('primary');
    // calls failing: how many, in the same sentence
    await holding('home-health', 'of calls in the last 5 minutes failed');
    await userEvent.click(within(health).getByRole('link', { name: "API key 'old' has expired" }));
    expect(await screen.findByRole('heading', { name: 'Observability', level: 1 })).toBeInTheDocument();
  }, 8000);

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
    const health = await holding('home-health', 'Open access');
    expect(health).toHaveClass('danger');
    expect(health).toHaveTextContent('Open access');
    expect(health).toHaveTextContent('And 2 more.');
    expect(within(health).getByRole('link', { name: 'All 3 alerts' })).toBeInTheDocument();
  });

  it('says what it is doing when all is clear, and so when alerts cannot be read', async () => {
    fakeBackend({
      ...routes(),
      'GET /metrics': () =>
        new Response(
          metricsText(0).replace(/status="500",key="partner"} \d+/, 'status="500",key="partner"} 0'),
        ),
      'GET /api/v1/alerts': () => ({ items: [], checked_at: '2026-10-04 12:00:00' }),
    });
    const first = renderAt('/');
    const health = await holding('home-health', 'calls a second coming in now');
    expect(health).toHaveTextContent('All good - 1 of 1 connection active, 0 calls a second coming in now.');
    expect(health).toHaveClass('ok');
    first.unmount();
    fakeBackend({
      ...routes(),
      'GET /api/v1/alerts': () =>
        jsonResponse({ error: 'Forbidden', code: 'forbidden', request_id: 'r' }, 403),
    });
    renderAt('/');
    await holding('home-health', 'Alerts need the admin key.');
  }, 8000);

  it('counts the numbers as rates over their windows, API calls only, failures the server-side ones', async () => {
    fakeBackend(routes());
    renderAt('/');
    const tiles = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.home-tiles');
      if (!el) throw new Error('not yet');
      return el;
    });
    expect([...tiles.querySelectorAll('.stat-tile .label')].map((l) => l.textContent)).toEqual([
      'Requests',
      'Errors, 5 min',
      'Latency p95',
      'Rate limited',
      'From cache',
      'Active queries',
      'Uptime',
    ]);
    const tile = (label: string) =>
      [...tiles.querySelectorAll<HTMLElement>('.stat-tile')].find((t) =>
        t.querySelector('.label')?.textContent?.startsWith(label),
      )!;
    // from the first read to the nth: 11n API calls more (10 by partner, n of them failing; 1 by ops) and ops refused
    // twice - refused calls aren't failed ones, nor are the Console's own requests calls at all
    await holding('home-errors', '.', 5000);
    const failed = Number(/(\d+) failed · 2 refused/.exec(tile('Errors').textContent!)![1]);
    expect(Number(document.getElementById('home-errors')!.textContent)).toBeCloseTo(
      (100 * failed) / (11 * failed + 2),
      1,
    );
    expect(tile('Errors').querySelector('.value')).toHaveClass('warn');
    expect(tile('Latency p95')).toHaveTextContent('p50'); // all 11 within 10 ms
    expect(Number(document.getElementById('home-p95')!.textContent)).toBeLessThanOrEqual(10);
    expect(tile('Rate limited').querySelector('.value')).toHaveClass('warn');
    expect(tile('From cache')).toHaveTextContent('No cacheable calls lately');
    expect(tile('Requests')).toHaveTextContent('since start');
  }, 8000);

  it('draws where the traffic flows: callers, the gateway, the APIs, their cache and their database - this workspace only', async () => {
    fakeBackend(routes());
    renderAt('/');
    const flow = await holding('home-flow', 'partner');
    const column = (name: string) =>
      [...within(flow).getByLabelText(name).querySelectorAll('.hf-box:not(.hf-gap) b')].map(
        (b) => b.textContent,
      );
    expect(column('Callers')).toEqual(['partner', 'ops']);
    expect(column('APIs')).toEqual(['films', 'rentals']);
    // rentals' cache beside it, films' place there empty; the database with its engine
    expect(column('Cache')).toEqual(['Cached 30 s']);
    expect(within(flow).getByLabelText('Cache').querySelectorAll('.hf-gap')).toHaveLength(1);
    expect(within(flow).getByRole('link', { name: /^Cached 30 s/ })).toHaveTextContent('% hits');
    expect(within(flow).getByRole('link', { name: /^Cached 30 s/ })).toHaveAttribute('href', '/caching');
    expect(column('Databases')).toEqual(['lite']);
    expect(within(flow).getByRole('link', { name: /^lite/ })).toHaveTextContent('sqlite · ');
    expect(flow).not.toHaveTextContent('secret'); // team-b's
    // films failed lately: its box says how much; ops was refused: throttled
    expect(within(flow).getByRole('link', { name: /^films/ })).toHaveClass('bad');
    expect(within(flow).getByRole('link', { name: /^films/ })).toHaveTextContent('% failed');
    expect(within(flow).getByRole('link', { name: /^ops/ })).toHaveTextContent('throttled');
    expect(within(flow).getByRole('link', { name: /^partner/ })).toHaveAttribute('href', '/api-keys/partner');
    expect(within(flow).getByRole('link', { name: /^rentals/ })).toHaveAttribute('href', '/queries/rentals');
  }, 8000);

  it('lists the busiest APIs, the server health and who runs near a rate limit', async () => {
    fakeBackend(routes());
    renderAt('/');
    const busiest = await holding('home-busiest', 'films');
    const rows = [...busiest.querySelectorAll('tbody tr')].map((r) => r.querySelector('td')!.textContent);
    expect(rows).toEqual(['films', 'rentals']);
    const server = await holding('home-server', 'Answering');
    expect(server).toHaveTextContent('Metadata storeAnswering');
    expect(server).toHaveTextContent('Not set: limits and cache are this server’s own');
    expect(server).toHaveTextContent('Versionv9.9.9');
    const limits = await holding('home-limits', 'ops');
    expect(limits).toHaveTextContent('of 60/minute at this pace');
    expect(within(limits).getByText('Throttled')).toBeInTheDocument(); // refused in the window
    expect(limits).not.toHaveTextContent('old'); // no limit, nothing to be near
  }, 8000);

  it('leaves the live parts out for a role that may not read /metrics', async () => {
    fakeBackend({ ...routes(), 'GET /api/v1/me': () => ({ ...ME, server_wide: false }) });
    renderAt('/');
    await holding('home-health', 'expired');
    await waitFor(() => expect(document.getElementById('home-requests-panel')).not.toBeNull());
    expect(document.getElementById('home-flow')).toBeNull();
    expect(document.querySelector('.home-tiles')).toBeNull();
    expect(document.getElementById('home-limits')).toBeNull();
  });

  it('links to what is configured, with counts', async () => {
    fakeBackend(routes());
    renderAt('/');
    const configured = within(await screen.findByRole('navigation', { name: 'Configured' }));
    await waitFor(() =>
      expect(configured.getByRole('link', { name: /^API keys/ })).toHaveTextContent('API keys 2'),
    );
    expect(configured.getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Connections 1 / 1', '/connections'],
      ['APIs 2', '/queries'],
      ['API keys 2', '/api-keys'],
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
