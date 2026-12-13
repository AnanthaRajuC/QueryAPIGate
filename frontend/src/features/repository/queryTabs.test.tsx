import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { baseRoutes, ETAG, FILMS, version } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

import { lifecycleHeaders, parseRate, rateWords } from './queryTabs';

// A query's Cache, Limits, Lifecycle and Connect tabs: sections down the left, each with what it changes and what the
// server says about it.

vi.mock('@/components/SqlEditor', () => ({
  SqlEditor: ({ value }: { value: string }) => <textarea aria-label="SQL" value={value} readOnly />,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const detail = () => document.getElementById('query-detail')!;

/** Opens the query's `tab`, then its `section`; the panel shown. */
async function open(tab: string, section?: string) {
  await userEvent.click(await screen.findByRole('tab', { name: tab }));
  if (section) await userEvent.click(within(detail()).getByRole('tab', { name: new RegExp(`^${section}`) }));
  return within(detail().querySelector<HTMLElement>('[role="tabpanel"]')!);
}

/** films with its published v1 changed by `extra`, and no draft. */
const published = (extra: Parameters<typeof version>[2]) => ({
  'GET /api/v1/queries/films': () =>
    jsonResponse({ ...FILMS, versions: [version(1, 'published', extra)] }, 200, { ETag: ETAG }),
});

const ME = {
  name: 'alice',
  role: 'owner',
  via: 'token',
  capabilities: ['observe', 'queries.read', 'queries.write', 'access.read', 'cache.read', 'cache.write'],
  data_access: true,
  workspace: 'default',
  server_wide: true,
  workspaces: {},
};

describe('working out limits and headers', () => {
  it('reads a rate limit as the server does', () => {
    expect(parseRate('100/minute')).toEqual({ count: 100, unit: 'minute', perSecond: 100 / 60 });
    expect(parseRate(' 5 / Seconds ')).toEqual({ count: 5, unit: 'second', perSecond: 5 });
    expect(parseRate('100 per minute')).toBeNull();
    expect(rateWords(100 / 60)).toBe('about 1.7 a second');
    expect(rateWords(10)).toBe('10 a second');
    expect(rateWords(1 / 3600)).toBe('1 an hour');
  });

  it('gives a deprecated query’s headers as lifecycle.py does', () => {
    expect(lifecycleHeaders('2026-12-01', '2027-03-31', 'films_v2')).toEqual([
      ['Deprecation', '@1796083200'],
      ['Sunset', 'Wed, 31 Mar 2027 00:00:00 GMT'],
      ['Link', '</q/films_v2>; rel="successor-version"'],
    ]);
    expect(lifecycleHeaders('2026-12-01', null, 'https://x.example/v2')).toEqual([
      ['Deprecation', '@1796083200'],
      ['Link', '<https://x.example/v2>; rel="successor-version"'],
    ]);
  });
});

describe('Cache tab', () => {
  it('sets a TTL from a preset and saves it in place', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'PATCH /api/v1/queries/films/versions/2': () => ({ ...FILMS }),
    });
    renderAt('/queries/films');
    const panel = await open('Cache');
    expect(panel.getByRole('button', { name: 'Save' })).toBeDisabled();
    await userEvent.click(panel.getByRole('checkbox', { name: /Cache this version’s responses/ }));
    await userEvent.click(panel.getByRole('button', { name: '5 min' }));
    expect(panel.getByLabelText('TTL (seconds)')).toHaveValue(300);
    expect(panel.getByText('A response is reused for 5 min after the run that made it.')).toBeInTheDocument();
    expect(panel.getByText('Not saved yet')).toBeInTheDocument();
    await userEvent.click(panel.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.body).toEqual({ cache_ttl: 300 });
    expect(patch.headers.get('If-Match')).toBe(ETAG);
    expect(await screen.findByText('Caching enabled for v2 (300s)')).toBeInTheDocument();
  });

  it('says a version that writes is never cached', async () => {
    fakeBackend({
      ...baseRoutes(),
      ...published({ sql: 'UPDATE film SET title = :t WHERE film_id = :film_id' }),
    });
    renderAt('/queries/films');
    const panel = await open('Cache');
    expect(panel.getByText(/This version writes to its database, so it is never cached/)).toBeInTheDocument();
  });

  it("lists this query's cached responses, and evicts them", async () => {
    const entry = (key: string, name: string, format: string) => ({
      key,
      content_type: 'application/json',
      size_bytes: 2048,
      ttl_remaining_s: 125,
      meta: { name, version: 2, connection: 'lite', format, page: 1 },
    });
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/cache/entries': () => ({
        items: [entry('k1', 'films', 'json'), entry('k2', 'films', 'csv'), entry('k3', 'rentals', 'json')],
      }),
      'DELETE /api/v1/cache/entries/*': () => jsonResponse(null, 204),
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderAt('/queries/films');
    await open('Cache');
    expect(await within(detail()).findByRole('tab', { name: 'Cached now 2' })).toBeInTheDocument();
    const panel = await open('Cache', 'Cached now');
    const rows = within(await waitFor(() => document.getElementById('cache-entries')!)).getAllByRole('row');
    expect(
      rows.slice(1).map((r) => [...r.querySelectorAll('td')].slice(0, 5).map((td) => td.textContent)),
    ).toEqual([
      ['v2', 'json', '1', '2.0 KB', '2 min 5 s'],
      ['v2', 'csv', '1', '2.0 KB', '2 min 5 s'],
    ]);
    await userEvent.click(panel.getByRole('button', { name: 'Evict all' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
        '/api/v1/cache/entries/k1',
        '/api/v1/cache/entries/k2',
      ]),
    );
    expect(await screen.findByText('2 entries evicted')).toBeInTheDocument();
  });

  it('shows how often the cache answers, from /metrics', async () => {
    fakeBackend({
      ...baseRoutes(),
      ...published({ cache_ttl: 60 }),
      'GET /api/v1/me': () => ME,
      'GET /metrics': () =>
        new Response(
          'process_start_time_seconds 1000\n' +
            'queryapigate_saved_query_calls_total{query="films",status="200",cache="hit"} 9\n' +
            'queryapigate_saved_query_calls_total{query="films",status="200",cache="miss"} 1\n',
        ),
    });
    renderAt('/queries/films');
    await open('Cache', 'Hit rate');
    const tiles = await waitFor(() => document.getElementById('cache-hits')!);
    expect(tiles).toHaveTextContent(/Hit share90%/);
    expect(tiles).toHaveTextContent(/Hits9/);
    expect(tiles).toHaveTextContent(/Misses1/);
  });
});

describe('Limits tab', () => {
  it("reads a rate limit as it's typed, and won't save one the server can't read", async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    const panel = await open('Limits');
    const rate = panel.getByLabelText('Rate limit');
    await userEvent.type(rate, '100 per minute');
    expect(rate).toHaveAttribute('aria-invalid', 'true');
    expect(panel.getByRole('button', { name: 'Save limits' })).toBeDisabled();
    await userEvent.clear(rate);
    await userEvent.click(panel.getByRole('button', { name: '100/minute' }));
    expect(rate).toHaveValue('100/minute');
    expect(document.getElementById('limits-reading')).toHaveTextContent(
      'Every caller together: at most 100 runs a minute (about 1.7 a second).',
    );
    await userEvent.type(panel.getByLabelText('Burst'), '500');
    expect(panel.getByText('A whole number from 1 to 100.')).toBeInTheDocument();
    expect(panel.getByRole('button', { name: 'Save limits' })).toBeDisabled();
  });

  it('lists the limits of each key and role that reaches it', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    const panel = await open('Limits', 'Per caller');
    const rows = within(panel.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.getAttribute('data-name'))).toEqual(['partner', 'analyst']);
    expect(rows[0]).toHaveTextContent('partner key');
    expect(rows[0]).toHaveTextContent('60/minute');
    expect(rows[1]).toHaveTextContent('analyst role');
  });

  it('puts its busiest hour beside its rate limit', async () => {
    fakeBackend({ ...baseRoutes(), ...published({ rate_limit: '60/minute' }) });
    renderAt('/queries/films');
    await open('Limits', 'Traffic');
    const tiles = await waitFor(() => document.getElementById('limits-traffic')!);
    expect(tiles).toHaveTextContent(/Busiest hour30/);
    // 30 runs of an hour's 3,600
    expect(document.getElementById('limits-usage')).toHaveTextContent('1%');
  });
});

describe('Lifecycle tab', () => {
  it('lists every version, and shows another', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    const panel = await open('Lifecycle');
    expect(panel.getByText(/is served at/).closest('p')).toHaveTextContent(
      'v1 is served at /q/films; 1 draft waiting.',
    );
    const items = within(document.getElementById('lifecycle-versions')!).getAllByRole('listitem');
    expect(items.map((li) => li.querySelector('.qt-vline')?.textContent)).toEqual([
      'v2DraftMCP tool',
      'v1PublishedMCP tool',
    ]);
    expect(items[0]).toHaveTextContent('Showing');
    await userEvent.click(within(items[1]!).getByRole('button', { name: 'Show v1' }));
    expect(within(detail().querySelector('.versions')!).getByRole('button', { name: 'v1' })).toHaveClass(
      'on',
    );
  });

  it('shows the headers a deprecation will add, as the form changes', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    const panel = await open('Lifecycle', 'Retire');
    await userEvent.click(panel.getByRole('checkbox', { name: 'Deprecated' }));
    fireEvent.change(panel.getByLabelText('Since'), { target: { value: '2026-12-01' } });
    fireEvent.change(panel.getByLabelText('Sunset'), { target: { value: '2027-03-31' } });
    await userEvent.type(panel.getByLabelText('Use instead'), 'films_v2');
    expect(panel.getByLabelText('Response headers').textContent).toBe(
      'Deprecation: @1796083200\nSunset: Wed, 31 Mar 2027 00:00:00 GMT\nLink: </q/films_v2>; rel="successor-version"',
    );
    expect(await panel.findByText('No saved query is called “films_v2” - yet.')).toBeInTheDocument();
  });

  it('lists who calls it, over 7 or 30 days', async () => {
    const { calls } = fakeBackend(baseRoutes());
    renderAt('/queries/films');
    const panel = await open('Lifecycle', 'Who calls it');
    const rows = within(await waitFor(() => document.getElementById('lifecycle-who')!)).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('partner30');
    await userEvent.click(panel.getByRole('button', { name: '30 days' }));
    await waitFor(() =>
      expect(
        calls.some((c) => c.path === '/api/v1/queries/films/metrics' && c.search.get('window') === '30d'),
      ).toBe(true),
    );
  });
});

describe('Connect tab', () => {
  it('describes the endpoint: its URL, parameters and the headers worth reading', async () => {
    fakeBackend({ ...baseRoutes(), ...published({ cache_ttl: 60 }) });
    renderAt('/queries/films');
    const panel = await open('Connect');
    expect(document.getElementById('connect-endpoint-url')).toHaveTextContent(/GET.*\/q\/films/);
    const params = within(document.getElementById('connect-params')!).getAllByRole('row');
    expect(params[1]).toHaveTextContent('film_idintegeryes');
    const headers = document.getElementById('connect-headers')!;
    expect(headers).toHaveTextContent('X-Cache');
    expect(headers).not.toHaveTextContent('Deprecation');
    expect(panel.getByLabelText('OpenAPI')).toHaveTextContent('/openapi.json');
  });

  it('names a draft with ?version= in the call, and gives it in code', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    await open('Connect');
    expect(within(detail()).getByText(/isn’t the published version/)).toHaveTextContent(
      'v2 isn’t the published version: a call names it with ?version=2, and only the admin key may run a draft.',
    );
    const curl = await open('Connect', 'curl');
    await userEvent.selectOptions(curl.getByRole('combobox'), 'csv');
    expect(curl.getByLabelText('curl command')).toHaveTextContent(/format=csv&version=2/);
    const code = await open('Connect', 'Code');
    await userEvent.click(code.getByRole('button', { name: 'JavaScript' }));
    expect(code.getByLabelText('JavaScript code')).toHaveTextContent(
      /await fetch\(".*\/q\/films\?.*version=2"/,
    );
  });
});
