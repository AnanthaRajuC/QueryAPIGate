import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { apiKey, baseRoutes, FILMS, version } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

// films, published as its only version: cached, masked, with agent writes behind approval - granted to the partner key
// (rate-limited, through its catalog collection) and the analyst role (through the lite connection), called by an
// agent, and exported nightly to a destination.
const PUBLISHED = {
  ...FILMS,
  latest_version: 1,
  has_draft: false,
  version_count: 1,
  versions: [
    version(1, 'published', {
      cache_ttl: 60,
      mask: [{ column: 'film.title', action: 'mask' }],
      agent_writes: 'approval',
    }),
  ],
};

const agent = {
  agent: 'claude-desktop',
  calls: 3,
  rows: 9,
  errors: 0,
  masked_calls: 3,
  first_seen: '2026-10-04 09:00:00',
  last_seen: '2026-10-04 10:00:00',
  connections: ['lite'],
  queries: { films: 3 },
  adhoc_calls: 0,
  refusals: {},
  top_statements: [],
  writes: 0,
};

const run = (key: string, transport: string, duration: number, extra: Record<string, unknown> = {}) => ({
  query: 'films',
  version: 1,
  executed_at: '2026-10-04 10:00:00',
  status: 'success',
  key_name: key,
  transport,
  rows: 3,
  duration_ms: duration,
  ...extra,
});

const stats = (runs: number, errors: number) => ({
  query: 'films',
  version: null,
  runs,
  errors,
  avg_duration_ms: 100,
  max_duration_ms: 400,
  avg_rows: 3,
  since: '2026-10-01T00:00:00+00:00',
  last_run_at: '2026-10-03T09:00:00+00:00',
  days: [{ date: '2026-10-03', runs, errors }],
  last_24_hours: { runs, errors },
  keep_days: 400,
});

const routes = () => ({
  ...baseRoutes(),
  // the last 24 hours of films' runs: three over REST by partner (one failed), one over MCP, one export write
  'GET /api/v1/history': () => ({
    items: [
      run('partner', 'rest', 10),
      run('partner', 'rest', 20),
      run('partner', 'rest', 400, { status: 'error' }),
      run('claude-desktop', 'mcp', 30),
      run('scheduler', 'export', 50, { destination: 'archive' }),
    ],
    next_cursor: null,
  }),
  'GET /api/v1/queries/films': () => jsonResponse(PUBLISHED, 200, { ETag: '"e1"' }),
  // every run counted: here, the same five history kept
  'GET /api/v1/queries/films/stats': () => stats(5, 1),
  'GET /api/v1/usage/agents': () => ({
    since: '',
    until: '',
    sample_rate: 1,
    truncated: false,
    items: [agent],
  }),
  'GET /api/v1/exports': () => ({
    items: [
      {
        name: 'nightly-films',
        query: 'films',
        params: {},
        format: 'csv',
        destination: 'archive',
        path: 'films/{date}.csv',
        skip_empty: false,
        watermark: null,
        running: false,
        created_at: '2026-10-01 10:00:00',
        updated_at: '2026-10-01 10:00:00',
      },
    ],
  }),
});

const openFlow = async () => {
  await userEvent.click(await screen.findByRole('tab', { name: 'Flow Diagram' }));
  return within(await screen.findByRole('group', { name: 'Everything films touches' }));
};
const lane = (flow: ReturnType<typeof within>, name: string) => within(flow.getByRole('region', { name }));
const inspector = () => within(screen.getByRole('complementary', { name: 'Inspector' }));
// in full view, the last 24 hours are in the Inspector: a row of them, and what the numbers leave out
const numbers = async () => {
  const head = await inspector().findByText('Last 24 hours, all versions');
  const box = within(head.parentElement!);
  return { row: (name: string) => box.getByText(name).closest('div')!, notes: head.parentElement! };
};
// a box is picked to be inspected; the Inspector links to where it is changed
const opens = async (box: HTMLElement) => {
  await userEvent.click(box);
  return inspector().getByRole('link', { name: /^Open in / });
};

describe('a query’s Flow Diagram tab', () => {
  it('shows everything the API touches, left to right, each box inspected with a link to where it is changed', async () => {
    fakeBackend(routes());
    renderAt('/queries/films');
    const flow = await openFlow();
    const who = lane(flow, 'Who calls');
    expect(await opens(who.getByRole('button', { name: /partner/ }))).toHaveAttribute(
      'href',
      '/api-keys/partner',
    );
    expect(await opens(lane(flow, 'Roles').getByRole('button', { name: /analyst/ }))).toHaveAttribute(
      'href',
      '/roles',
    );
    expect(who.getByRole('button', { name: /Administrators/ })).toBeInTheDocument();
    expect(await who.findByRole('button', { name: /1 agent/ })).toHaveTextContent('claude-desktop');
    const ways = lane(flow, 'Ways in');
    expect(ways.getByText('/q/films')).toBeInTheDocument();
    expect(await opens(ways.getByRole('button', { name: /MCP tool/ }))).toHaveAttribute(
      'href',
      '/mcp?tab=tools',
    );
    expect(await ways.findByRole('button', { name: /nightly-films/ })).toHaveTextContent('csv → archive');
    const applies = lane(flow, 'What applies');
    expect(applies.getByRole('button', { name: /Rate limits/ })).toHaveTextContent('1 of 2 callers');
    expect(applies.getByRole('button', { name: /Rate limits/ })).toHaveTextContent('60/minute');
    expect(applies.getByText(/1 rule on the query/)).toBeInTheDocument();
    // its cache in a lane of its own, between it and its database
    expect(applies.queryByText('Cached 60 s')).toBeNull();
    expect(await opens(lane(flow, 'Cache').getByRole('button', { name: /Cached 60 s/ }))).toHaveAttribute(
      'href',
      '/caching',
    );
    expect(await opens(applies.getByRole('button', { name: /Writes need approval/ }))).toHaveAttribute(
      'href',
      '/approvals',
    );
    expect(applies.getByText('Any address')).toBeInTheDocument(); // no IP allow-list: said, quietly
    expect(lane(flow, 'The API').getByText('films')).toBeInTheDocument();
    // with an export, the databases and the destinations it feeds share a column, each under its own heading
    const reads = lane(flow, 'Database · feeds');
    const databases = within(reads.getByRole('group', { name: 'Databases' }));
    expect(databases.getByRole('button', { name: /lite/ })).toHaveTextContent('sqlite connection');
    expect(await lane(flow, 'Tables').findByText('film')).toBeInTheDocument(); // FROM film
    expect(
      await opens(
        within(reads.getByRole('group', { name: 'Feeds' })).getByRole('button', { name: /archive/ }),
      ),
    ).toHaveAttribute('href', '/destinations');
    // and the lines between the lanes
    await waitFor(() => expect(document.querySelectorAll('.flow-lines path').length).toBeGreaterThan(0));
  });

  it('counts the last 24 hours of runs: on each key, way in and destination, and the API’s own', async () => {
    const { calls } = fakeBackend(routes());
    renderAt('/queries/films');
    const flow = await openFlow();
    const { row, notes } = await numbers();
    await waitFor(() => expect(row('Runs')).toHaveTextContent('5'));
    expect(row('Errors')).toHaveTextContent('1 (20%)');
    expect(row('p95')).toHaveTextContent('400 ms');
    // cached for 60 s: what the cache served isn't a run
    expect(notes).toHaveTextContent("Responses served from its cache aren't runs");
    // out of full view, the same in a line over the board
    await userEvent.keyboard('{Escape}');
    const summary = await screen.findByText(/Last 24 hours, all versions:/);
    expect(summary).toHaveTextContent('5 runs · 1 error (20%) · p95 400 ms');
    expect(summary).toHaveTextContent("Responses served from its cache aren't runs");
    const history = calls.find((c) => c.path === '/api/v1/history')!;
    expect(history.search.get('query')).toBe('films');
    expect(history.search.get('limit')).toBe('1000');
    expect(history.search.get('since')).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    expect(lane(flow, 'Who calls').getByRole('button', { name: /partner/ })).toHaveTextContent('3 runs');
    expect(lane(flow, 'Ways in').getByText('/q/films').closest('.flow-node')).toHaveTextContent('3 runs');
    expect(lane(flow, 'Ways in').getByRole('button', { name: /MCP tool/ })).toHaveTextContent('1 run');
    expect(lane(flow, 'Ways in').getByRole('button', { name: /nightly-films/ })).toHaveTextContent('1 run');
    const self = lane(flow, 'The API').getByText('films').closest('.flow-node')!;
    expect(self).toHaveTextContent('5 runs · 1 error · p95 400 ms');
    expect(self.querySelector('.flow-stat.warn')).not.toBeNull();
    expect(lane(flow, 'Database · feeds').getByRole('button', { name: /archive/ })).toHaveTextContent(
      '1 write',
    );
  });

  it('inspects a box: what it is, what it joins, and where to change it - and the board zooms and fits', async () => {
    fakeBackend(routes());
    renderAt('/queries/films');
    const flow = await openFlow();
    // nothing picked: the last 24 hours and how to read the board
    expect(inspector().getByText('Last 24 hours, all versions')).toBeInTheDocument();
    expect(inspector().getByText('Reading the flow')).toBeInTheDocument();
    const partner = lane(flow, 'Who calls').getByRole('button', { name: /partner/ });
    await userEvent.click(partner);
    expect(partner).toHaveAttribute('aria-pressed', 'true');
    expect(inspector().getByText('partner', { selector: '.fg-picked-name' })).toBeInTheDocument();
    expect(inspector().getByRole('link', { name: 'Open in API Keys →' })).toHaveAttribute(
      'href',
      '/api-keys/partner',
    );
    // what it joins, one click from being inspected in turn
    await userEvent.click(inspector().getByRole('button', { name: /\/q\/films/ }));
    expect(partner).toHaveAttribute('aria-pressed', 'false');
    expect(inspector().getByText('/q/films', { selector: '.fg-picked-name' })).toBeInTheDocument();
    // a policy is shown as on or off, and changed where it lives - not from here
    await userEvent.click(lane(flow, 'What applies').getByRole('button', { name: /Any address/ }));
    expect(inspector().getByText('Available, currently off')).toBeInTheDocument();
    expect(inspector().queryByRole('switch')).toBeNull();
    await userEvent.click(inspector().getByRole('button', { name: 'Clear the selection' }));
    expect(inspector().getByText('Reading the flow')).toBeInTheDocument();

    const tools = within(screen.getByRole('toolbar', { name: 'Board' }));
    const shown = tools.getByText(/^\d+%$/).textContent;
    await userEvent.click(tools.getByRole('button', { name: 'Zoom in' }));
    expect(tools.getByText(/^\d+%$/).textContent).toBe(`${parseInt(shown!) + 10}%`);
    const grid = tools.getByRole('button', { name: 'Grid' });
    expect(grid).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(grid);
    expect(grid).toHaveAttribute('aria-pressed', 'false');
    expect(document.querySelector('.fg-canvas.grid')).toBeNull();
  });

  it('lists what other screens show of a box picked: the first two lists open, the rest folded', async () => {
    fakeBackend(routes());
    renderAt('/queries/films');
    const flow = await openFlow();
    // a titled list in the Inspector, and its rows as "name: value"
    const facts = (title: string) => {
      const details = inspector().getByText(title, { selector: 'summary', exact: false }).closest('details')!;
      const rows = [...details.querySelectorAll('.fg-rows > div')].map(
        (div) => `${div.querySelector('dt')!.textContent}: ${div.querySelector('dd')!.textContent}`,
      );
      return { open: details.open, rows, details };
    };

    // an API key: itself and its limits open, what it reaches and its use folded
    await userEvent.click(lane(flow, 'Who calls').getByRole('button', { name: /partner/ }));
    expect(facts('Key').open).toBe(true);
    expect(facts('Key').rows).toContain('Reaches this API: collection catalog');
    expect(facts('Limits').open).toBe(true);
    expect(facts('Limits').rows).toContain('Rate limit: 60/minute');
    const reach = facts('Reach');
    expect(reach.open).toBe(false);
    expect(reach.rows).toContain('Collections: catalog');
    await userEvent.click(within(reach.details).getByText('Reach', { exact: false }));
    expect(facts('Reach').open).toBe(true);

    // the endpoint, as Connect describes it
    await userEvent.click(lane(flow, 'Ways in').getByRole('button', { name: /\/q\/films/ }));
    expect(facts('Endpoint').rows).toEqual(
      expect.arrayContaining(['Method: GET', 'X-Cache: HIT or MISS', 'Paging: ?page= and ?page_size=']),
    );
    expect(facts('Parameters').rows).toEqual(['film_id: integer · required']);

    // each caller's rate limit, and the query's own
    await userEvent.click(lane(flow, 'What applies').getByRole('button', { name: /Rate limits/ }));
    expect(facts('This query, every caller').rows).toEqual(['Limits: none']);
    expect(facts('Per caller').rows).toEqual(['partner (key): 60/minute', 'analyst (role): none']);

    // the API's own settings
    await userEvent.click(lane(flow, 'The API').getByRole('button', { name: /films/ }));
    expect(facts('Saved query').rows).toContain('Collection: catalog');
    expect(facts('Settings').rows).toEqual(
      expect.arrayContaining(['Cache: 60 s', 'MCP tool: yes', 'Masking: 1 rule']),
    );

    // the export, as Exports shows it
    await userEvent.click(lane(flow, 'Ways in').getByRole('button', { name: /nightly-films/ }));
    expect(facts('Export').rows).toEqual(
      expect.arrayContaining(['Destination: archive', 'Path: films/{date}.csv', 'Format: csv']),
    );
  });

  it("counts a query's own limits as a rate limit, though no caller has one", async () => {
    fakeBackend({
      ...routes(),
      'GET /api/v1/queries/films': () =>
        jsonResponse(
          {
            ...PUBLISHED,
            versions: [{ ...PUBLISHED.versions[0]!, rate_limit: '100/minute', max_concurrent: 2 }],
          },
          200,
          { ETag: '"e1"' },
        ),
      'GET /api/v1/api-keys': () => ({
        items: [apiKey('partner', { connections: [], collections: ['catalog'] })],
      }),
    });
    renderAt('/queries/films');
    const flow = await openFlow();
    const rate = lane(flow, 'What applies').getByRole('button', { name: /Rate limits/ });
    expect(rate).toHaveTextContent('The query');
    await userEvent.click(rate);
    const own = inspector()
      .getByText('This query, every caller', { selector: 'summary', exact: false })
      .closest('details')!;
    expect(own).toHaveTextContent('Limits100/minute, 2 at once');
  });

  it('hides the Inspector to a rail and folds the minimap, each kept on this browser', async () => {
    localStorage.removeItem('queryapigate-ui-flow-inspector-hidden');
    localStorage.removeItem('queryapigate-ui-flow-minimap-hidden');
    fakeBackend(routes());
    const view = renderAt('/queries/films');
    const flow = await openFlow();
    // the minimap: the whole flow, the part in view framed
    expect(screen.getByRole('img', { name: /The whole flow, the part in view framed/ })).toBeInTheDocument();
    expect(document.querySelectorAll('.fg-mini rect:not(.fg-mini-view)').length).toBe(
      document.querySelectorAll('.flow-node').length,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Hide the minimap' }));
    expect(screen.queryByRole('img', { name: /The whole flow/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Show the minimap' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(localStorage.getItem('queryapigate-ui-flow-minimap-hidden')).toBe('1');

    await userEvent.click(inspector().getByRole('button', { name: 'Hide the Inspector' }));
    expect(inspector().queryByText('Reading the flow')).toBeNull();
    expect(localStorage.getItem('queryapigate-ui-flow-inspector-hidden')).toBe('1');
    // picked while it's hidden: the rail says so, and it stays a rail
    await userEvent.click(lane(flow, 'Who calls').getByRole('button', { name: /partner/ }));
    const show = inspector().getByRole('button', { name: 'Show the Inspector: partner is picked' });
    view.unmount();

    // as it was left, the next time
    fakeBackend(routes());
    renderAt('/queries/films');
    await openFlow();
    expect(screen.getByRole('button', { name: 'Show the minimap' })).toBeInTheDocument();
    expect(show).not.toBeInTheDocument();
    await userEvent.click(inspector().getByRole('button', { name: 'Show the Inspector' }));
    expect(inspector().getByText('Reading the flow')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show the minimap' }));
    expect(localStorage.getItem('queryapigate-ui-flow-inspector-hidden')).toBe('0');
    expect(localStorage.getItem('queryapigate-ui-flow-minimap-hidden')).toBe('0');
  });

  it("says it's live while the server's runs stream in, and when they can't be reached", async () => {
    const live = new Response(
      new ReadableStream({
        start(controller) {
          const run = {
            type: 'query.run',
            query: 'films',
            entry: { key_name: 'partner', transport: 'rest' },
          };
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(run)}\n\n`));
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
    fakeBackend({ ...routes(), 'GET /events': () => live });
    const view = renderAt('/queries/films');
    await openFlow();
    const live_ = await screen.findByTitle(/A dot is a run on its way/);
    expect(live_).toHaveTextContent('Live');
    // paused: the lines keep their numbers, without dots
    await userEvent.click(live_);
    expect(live_).toHaveAttribute('aria-pressed', 'false');
    expect(live_).toHaveAttribute('title', expect.stringMatching(/^Paused/));
    view.unmount();

    fakeBackend({
      ...routes(),
      'GET /events': () => jsonResponse({ error: 'Busy', code: 'too_many_streams' }, 503),
    });
    renderAt('/queries/films');
    await openFlow();
    expect(await screen.findByText('Live runs unavailable')).toHaveAttribute(
      'title',
      expect.stringMatching(/the numbers are the last 24 hours/),
    );
  });

  it("shows its cache's hits and its database's queries now, for a role that may read /metrics", async () => {
    let reads = 0;
    // films: cached for 60 s - each read, 9 more calls answered from the cache and 1 more that missed it
    const metrics = (n: number) =>
      'process_start_time_seconds 1000\n' +
      `queryapigate_saved_query_calls_total{query="films",status="200",cache="hit"} ${9 * n}\n` +
      `queryapigate_saved_query_calls_total{query="films",status="200",cache="miss"} ${n}\n` +
      `queryapigate_queries_total{connection="lite",dialect="sqlite",status="success",key="partner"} ${n}\n`;
    fakeBackend({
      ...routes(),
      'GET /api/v1/me': () => ({
        name: 'alice',
        role: 'owner',
        via: 'token',
        capabilities: ['observe', 'queries.read', 'access.read', 'settings.read'],
        data_access: true,
        workspace: 'default',
        server_wide: true,
        workspaces: {},
      }),
      'GET /metrics': () => new Response(metrics(reads++)),
    });
    renderAt('/queries/films');
    const flow = await openFlow();
    const cache = lane(flow, 'Cache').getByRole('button', { name: /Cached 60 s/ });
    await waitFor(() => expect(cache).toHaveTextContent('90% hits, 5 min'), { timeout: 8000 });
    expect(cache).toHaveAttribute('title', expect.stringMatching(/answered from the cache a second now/));
    const database = within(flow.getByRole('region', { name: /^Database/ }));
    expect(database.getByRole('button', { name: /lite/ })).toHaveTextContent('queries/s');
  }, 10_000);

  it('takes its runs and errors from every run counted, and says when history kept fewer', async () => {
    const { calls } = fakeBackend({ ...routes(), 'GET /api/v1/queries/films/stats': () => stats(120, 3) });
    renderAt('/queries/films');
    const flow = await openFlow();
    const { row, notes } = await numbers();
    await waitFor(() => expect(row('Runs')).toHaveTextContent('120'));
    expect(row('Errors')).toHaveTextContent('3 (3%)');
    expect(notes).toHaveTextContent(
      'The numbers on each box, and p95, are from the 5 runs history keeps of them.',
    );
    // every version's counts, beside the strip's own for the version shown
    expect(
      calls.some((c) => c.path === '/api/v1/queries/films/stats' && c.search.get('version') === null),
    ).toBe(true);
    const self = lane(flow, 'The API').getByText('films').closest('.flow-node')!;
    expect(self).toHaveTextContent('120 runs · 3 errors · p95 400 ms');
    expect(lane(flow, 'Who calls').getByRole('button', { name: /partner/ })).toHaveTextContent('3 runs');
  });

  it('draws roles first, a line to the users signed in with them, and a dashed one to keys made from them', async () => {
    fakeBackend({
      ...routes(),
      'GET /api/v1/api-keys': () => ({
        items: [
          apiKey('partner', {
            connections: [],
            collections: ['catalog'],
            rate_limit: '60/minute',
            created_from_role: 'analyst',
          }),
        ],
      }),
    });
    renderAt('/queries/films');
    const flow = await openFlow();
    const lanes = flow.getAllByRole('region').map((r) => r.getAttribute('aria-label'));
    expect(lanes.slice(0, 2)).toEqual(['Roles', 'Who calls']);
    expect(lane(flow, 'Roles').getByRole('button', { name: /analyst/ })).toHaveTextContent(
      '1 key made from it',
    );
    const who = lane(flow, 'Who calls');
    const partner = within(who.getByRole('group', { name: 'API keys' })).getByRole('button', {
      name: /partner/,
    });
    // the line says where it came from, so the box doesn't; on hover, why it isn't a live link
    expect(partner).not.toHaveTextContent('From role');
    expect(partner.getAttribute('title')).toMatch(/changing the role doesn't change this key/);
    const others = within(who.getByRole('group', { name: 'Others' }));
    expect(others.getByRole('button', { name: /Signed-in users/ })).toBeInTheDocument();
    expect(others.getByRole('button', { name: /Administrators/ })).toBeInTheDocument();
    expect(await others.findByRole('button', { name: /1 agent/ })).toBeInTheDocument();
    // analyst -> signed-in users, solid; analyst -> partner, dashed - and nothing else into Who calls from Roles
    await waitFor(() => expect(document.querySelectorAll('.flow-lines path.copy')).toHaveLength(1));
    expect(screen.getByText(/a copy of its grants, made once/)).toBeInTheDocument();
  });

  it('says which role a key came from when that role is not drawn', async () => {
    fakeBackend({
      ...routes(),
      'GET /api/v1/api-keys': () => ({
        items: [apiKey('partner', { connections: [], collections: ['catalog'], created_from_role: 'gone' })],
      }),
    });
    renderAt('/queries/films');
    const flow = await openFlow();
    expect(lane(flow, 'Who calls').getByRole('button', { name: /partner/ })).toHaveTextContent(
      'From role gone',
    );
  });

  it('reads in two columns: each database its SQL names, then its tables, a line from the one it is in', async () => {
    const { calls } = fakeBackend({
      ...routes(),
      // the server's parse: a CTE left out, each table with the database it's named in
      'GET /api/v1/queries/*/versions/*/flow': () => ({
        tables: ['recent', 'orders', 'customers', 'film'],
        sources: [
          { catalog: null, schema: 'sales', table: 'orders' },
          { catalog: null, schema: 'crm', table: 'customers' },
          { catalog: null, schema: null, table: 'film' },
        ],
        joins: [],
        formatted: null,
        error: null,
      }),
    });
    renderAt('/queries/films');
    const flow = await openFlow();
    const tables = lane(flow, 'Tables');
    expect(await tables.findByText('orders')).toBeInTheDocument();
    expect(tables.getByText('customers')).toBeInTheDocument();
    expect(tables.getByText('film')).toBeInTheDocument();
    expect(tables.queryByText('recent')).toBeNull();
    const reads = lane(flow, 'Databases · feeds');
    expect(reads.getByText('sales').closest('.flow-node')).toHaveTextContent('Attached database'); // sqlite
    expect(reads.getByText('crm').closest('.flow-node')).toHaveTextContent('Through lite');
    expect(calls.some((c) => c.path === '/api/v1/queries/films/versions/1/flow')).toBe(true);
    // one line into each table, from its own database: sales -> orders, crm -> customers, lite -> film
    const into = (title: string) => {
      const box = tables.getByText(title).closest<HTMLElement>('.flow-node')!;
      return box.dataset.id;
    };
    expect([into('orders'), into('customers'), into('film')]).toEqual([
      'table:sales.orders',
      'table:crm.customers',
      'table:film',
    ]);
    // grouped under their databases, in the databases' order, so no two lines cross
    const order = [...tables.getAllByText(/^(orders|customers|film)$/)].map((n) => n.textContent);
    expect(order).toEqual(['film', 'orders', 'customers']);
  });

  it('reads the tables from the SQL text where the server can’t parse it', async () => {
    fakeBackend({
      ...routes(),
      'GET /api/v1/queries/*/versions/*/flow': () => ({
        tables: [],
        sources: [],
        joins: [],
        formatted: null,
        error: "SQL analysis isn't available for 'h2' connections",
      }),
      'GET /api/v1/queries/films': () =>
        jsonResponse(
          {
            ...PUBLISHED,
            versions: [
              {
                ...PUBLISHED.versions[0]!,
                sql:
                  'WITH r AS (SELECT * FROM "hr"."staff") SELECT EXTRACT(year FROM r.hired) ' +
                  'FROM r JOIN pay.salaries s ON s.id = r.id',
              },
            ],
          },
          200,
          { ETag: '"e1"' },
        ),
    });
    renderAt('/queries/films');
    const flow = await openFlow();
    const tables = lane(flow, 'Tables');
    expect(await tables.findByText('staff')).toBeInTheDocument();
    expect(tables.getByText('salaries')).toBeInTheDocument();
    expect(tables.queryByText('r')).toBeNull(); // the WITH's own name
    expect(tables.queryByText('hired')).toBeNull(); // EXTRACT(... FROM a column)
    const reads = lane(flow, 'Databases · feeds');
    expect(reads.getByText('hr')).toBeInTheDocument();
    expect(reads.getByText('pay')).toBeInTheDocument();
  });

  it('opens in full view - the sidebar collapsed, the head hidden - and leaves it with Esc, its button or the tab', async () => {
    localStorage.setItem('queryapigate-ui-side-collapsed', '0');
    fakeBackend(routes());
    renderAt('/queries/films');
    await screen.findByRole('tab', { name: 'Flow Diagram' });
    expect(document.body).not.toHaveClass('flow-full');
    await openFlow();
    expect(document.body).toHaveClass('flow-full');
    await waitFor(() => expect(document.body).toHaveClass('side-collapsed'));
    // the board has the screen: the query's tabs are up in the header, after its name; no line of numbers over the
    // board; Live and leaving full view at the end of its toolbar
    const header = within(document.getElementById('header-tabs')!);
    expect(header.getByText('films')).toBeInTheDocument();
    expect(header.getByRole('tab', { name: 'Flow Diagram' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByText(/Last 24 hours, all versions:/)).toBeNull();
    const tools = within(screen.getByRole('toolbar', { name: 'Board' }));
    expect(tools.getByRole('button', { name: 'Exit full view' })).toHaveAttribute('aria-pressed', 'true');
    expect(await tools.findByText(/Live/)).toBeInTheDocument();
    // the sidebar as the viewer saved it is untouched
    expect(localStorage.getItem('queryapigate-ui-side-collapsed')).toBe('0');
    await userEvent.keyboard('{Escape}');
    expect(document.body).not.toHaveClass('flow-full');
    await waitFor(() => expect(document.body).not.toHaveClass('side-collapsed'));
    // again with its button, then out with it
    await userEvent.click(screen.getByRole('button', { name: 'Full view' }));
    expect(document.body).toHaveClass('flow-full');
    await userEvent.click(screen.getByRole('button', { name: 'Exit full view' }));
    expect(document.body).not.toHaveClass('flow-full');
    // another tab ends it; coming back to Flow opens it again
    await userEvent.click(screen.getByRole('button', { name: 'Full view' }));
    await userEvent.click(screen.getByRole('tab', { name: 'SQL' }));
    expect(document.body).not.toHaveClass('flow-full');
    await userEvent.click(screen.getByRole('tab', { name: 'Flow Diagram' }));
    await waitFor(() => expect(document.body).toHaveClass('flow-full'));
  });

  it('says a draft is not served, and draws no feeds without an export', async () => {
    fakeBackend(baseRoutes()); // films: v1 published, v2 a draft - the draft opens
    renderAt('/queries/films');
    const flow = await openFlow();
    expect(lane(flow, 'Ways in').getByText('Not served')).toBeInTheDocument();
    expect(lane(flow, 'Ways in').queryByText(/MCP tool/)).toBeNull();
    expect(flow.getByRole('region', { name: 'Database' })).toBeInTheDocument();
    expect(lane(flow, 'Cache').getByText('Not cached')).toBeInTheDocument();
    expect(flow.queryByRole('group', { name: 'Feeds' })).toBeNull();
  });
});
