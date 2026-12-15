import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { FILMS, baseRoutes, summary, version } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

import { ALL_ITEMS, envLine, envLines } from './catalog';
import { filesEntry } from './connected';
import { LOGOS } from './logos';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

afterEach(() => vi.unstubAllGlobals());

const connection = (name: string, db: string, extra: Record<string, unknown> = {}) => ({
  name,
  db,
  active: true,
  host: 'h',
  port: 1,
  database: 'd',
  user: 'u',
  example: false,
  created_at: '2026-10-01 10:00:00',
  updated_at: '2026-10-01 10:00:00',
  usage: { queries: 0, errors: 0, rows: 0, avg_duration_ms: null },
  ...extra,
});
const row = (env: string, value: string, source = 'default') => ({
  label: env,
  description: '',
  env,
  value,
  source,
  env_value: null,
  secret: false,
  experimental: false,
  group: null,
});
const me = (capabilities: string[]) => ({
  'GET /api/v1/me': () => ({ name: 'alice', role: 'x', via: 'token', capabilities, data_access: true }),
});

const routes = () => ({
  ...baseRoutes(),
  'GET /api/v1/connections': () => ({
    items: [
      connection('shop', 'postgres'),
      connection('crm', 'postgres'),
      connection('lake', 'duckdb', { database: ':memory:' }),
    ],
  }),
  'GET /api/v1/connections/lake': () => ({
    ...connection('lake', 'duckdb', { database: ':memory:' }),
    password: null,
    options: { allowed_paths: ['s3://lake/'], storage: 's3' },
  }),
  'GET /api/v1/connections/shop': () => ({
    ...connection('shop', 'postgres'),
    password: '********',
    options: { sslmode: 'require', login_blob: 'hunter2' },
  }),
  'GET /api/v1/queries': () => ({
    items: [
      { name: 'orders', connection_name: 'shop' },
      { name: 'other', connection_name: 'crm' },
    ],
  }),
  'GET /api/v1/usage/agents': () => ({
    items: [
      {
        agent: 'support-bot',
        calls: 12,
        rows: 340,
        errors: 1,
        last_seen: '2026-10-01 10:00:00',
        connections: ['shop'],
        queries: { orders: 12 },
      },
    ],
  }),
  'GET /api/v1/destinations': () => ({ items: [{ name: 'out', url: 's3://bucket/out/' }] }),
  'GET /api/v1/cdc-sources': () => ({ items: [] }),
  'GET /api/v1/webhooks': () => ({ items: [] }),
  'GET /api/v1/settings': () => ({
    items: [
      {
        id: 'cache',
        area: 'performance',
        title: 'Cache',
        description: '',
        rows: [
          row('QUERYAPIGATE_REDIS_URL', 'Valkey 8.1.12 (redis://valkey.internal:6379/0)', 'env'),
          row('QUERYAPIGATE_DATABASE_URL', 'SQLite'),
          row('QUERYAPIGATE_MCP_PORT', '8765'),
        ],
      },
    ],
  }),
});

const card = (name: string) => screen.findByRole('article', { name });
const names = () =>
  screen.getAllByRole('button', { name: /^Details: / }).map((b) => b.getAttribute('aria-label')!.slice(9));
const drawer = () => within(document.getElementById('drawer')!);

describe('Integrations', () => {
  it('opens on what is connected, by kind', async () => {
    fakeBackend(routes());
    renderAt('/');
    await userEvent.click(
      within(screen.getByRole('tablist', { name: 'Sections' })).getByRole('tab', { name: 'Integrations' }),
    );
    expect(await screen.findByRole('heading', { level: 1, name: 'Integrations' })).toBeInTheDocument();
    await waitFor(() => expect(names()).toEqual(['crm', 'shop', 'lake', 'Valkey', 'support-bot', 'out']));
    expect(
      [...document.querySelectorAll('#connected-table .ig-group')].map((r) => r.textContent!.trim()),
    ).toEqual(['Data sources 4', 'AI agents 1', 'Delivery 1']);
    // the files connection is the storage its paths name
    await waitFor(() => expect(screen.getByRole('row', { name: /^lake/ })).toHaveTextContent('Amazon S3'));
    expect(screen.getByRole('row', { name: /^shop/ })).toHaveTextContent('h:1 / d');
    expect(screen.getByRole('row', { name: /^shop/ })).toHaveTextContent('1 saved query');
    expect(screen.getByRole('row', { name: /^Valkey/ })).toHaveTextContent(
      'Valkey 8.1.12 (redis://valkey.internal:6379/0)',
    );
  });

  describe('Connect an app', () => {
    const appRoutes = (extra = {}) => ({
      ...routes(),
      'GET /api/v1/queries': () => ({
        items: [
          summary('films', 1, 1, { last_used_at: '2026-10-01 10:00:00' }),
          summary('drafted', null, 1),
          summary('rentals', 2, 2),
        ],
      }),
      'GET /api/v1/queries/films': () => FILMS,
      'GET /api/v1/settings': () => ({
        items: [
          {
            id: 'ops',
            area: 'operations',
            title: 'Operations',
            description: '',
            rows: [
              row('QUERYAPIGATE_MCP_PORT', '8765'),
              row('QUERYAPIGATE_METRICS_TOKEN', '********', 'env'),
            ],
          },
        ],
      }),
      'GET /api/v1/queries/rentals': () => ({
        ...FILMS,
        ...summary('rentals', 2, 2),
        versions: [version(2, 'published', { placeholders: [], parameters: {} })],
      }),
      ...extra,
    });

    it('says what to paste to call a published query, for this server', async () => {
      fakeBackend(appRoutes());
      renderAt('/integrations/app');
      const curl = await screen.findByLabelText('curl command');
      // the query run last; a draft isn't offered
      expect(screen.getByLabelText('Query')).toHaveValue('films');
      expect([...screen.getByLabelText('Query').querySelectorAll('option')].map((o) => o.value)).toEqual([
        'films',
        'rentals',
      ]);
      expect(curl).toHaveTextContent(`curl '${window.location.origin}/q/films?film_id=1'`);
      expect(screen.getByLabelText('Python code')).toHaveTextContent('params={"film_id": 1}');
      await userEvent.click(screen.getByRole('button', { name: 'Java' }));
      expect(screen.getByLabelText('Java code')).toHaveTextContent('HttpRequest.newBuilder');
      // another query, and the address the app reaches it by
      await userEvent.selectOptions(screen.getByLabelText('Query'), 'rentals');
      const address = screen.getByLabelText('Server address');
      await userEvent.clear(address);
      await userEvent.type(address, 'https://api.example.com/');
      await waitFor(() =>
        expect(screen.getByLabelText('curl command')).toHaveTextContent(
          "curl 'https://api.example.com/q/rentals'",
        ),
      );
      // an AI agent's configuration is on the AI agents tab now, with the clients
      expect(screen.queryByLabelText('MCP client configuration')).toBeNull();
      expect(screen.getByRole('link', { name: 'AI agents' })).toHaveAttribute('href', '/integrations/agents');
      expect(screen.getByLabelText('OpenAPI commands')).toHaveTextContent(
        'https://api.example.com/openapi.json',
      );
      expect(screen.getByLabelText('Prometheus configuration')).toHaveTextContent('api.example.com:443');
      expect(screen.getByLabelText('Prometheus configuration')).toHaveTextContent('credentials_file');
      expect(screen.getByRole('link', { name: 'make one for your app' })).toHaveAttribute(
        'href',
        '/api-keys/new',
      );
    });

    it('gives Superset a query to read, opened from its card', async () => {
      fakeBackend(
        appRoutes({
          'GET /api/v1/queries/rentals': () => ({
            ...FILMS,
            ...summary('rentals', 2, 2),
            versions: [
              version(2, 'published', { sql: 'DELETE FROM rental', placeholders: [], parameters: {} }),
            ],
          }),
        }),
      );
      renderAt('/integrations/delivery');
      await userEvent.click(await screen.findByRole('button', { name: 'Connect: Apache Superset' }));
      const card = within(await screen.findByRole('article', { name: 'Apache Superset' }));
      expect(await card.findByLabelText('Superset dataset')).toHaveTextContent(
        `SELECT * FROM read_parquet( '${window.location.origin}/q/films?stream=true&format=parquet&film_id=1')`,
      );
      expect(card.getByRole('link', { name: /guide/ })).toHaveAttribute(
        'href',
        expect.stringContaining('how-to/72-build-reports-in-superset.md'),
      );
      // one that writes can't be a dataset
      await userEvent.selectOptions(screen.getByLabelText('Query'), 'rentals');
      expect(await card.findByText(/Pick one that only reads/)).toBeInTheDocument();
      expect(card.queryByLabelText('Superset dataset')).toBeNull();
    });

    it("shows a developer only what's theirs", async () => {
      fakeBackend({
        ...appRoutes({
          'GET /api/v1/settings': () => jsonResponse({ error: 'Forbidden', code: 'forbidden' }, 403),
        }),
        ...me(['queries.read', 'self']),
      });
      renderAt('/integrations/app?query=rentals');
      expect(await screen.findByLabelText('curl command')).toHaveTextContent('/q/rentals');
      expect(screen.queryByRole('link', { name: 'AI agents' })).toBeNull();
      expect(screen.queryByLabelText('Prometheus configuration')).toBeNull();
      expect(screen.queryByRole('link', { name: 'make one for your app' })).toBeNull();
    });

    it('says where to start with nothing published', async () => {
      fakeBackend(appRoutes({ 'GET /api/v1/queries': () => ({ items: [summary('drafted', null, 1)] }) }));
      renderAt('/integrations/app');
      expect(await screen.findByText('No published query yet')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Write a query' })).toHaveAttribute('href', '/designer');
      expect(screen.getByLabelText('OpenAPI commands')).toBeInTheDocument();
    });
  });

  it('shows a connection in full: no secret, what uses it, and a test', async () => {
    const { calls } = fakeBackend({
      ...routes(),
      'POST /api/v1/connections/test': () => ({ ok: true, elapsed_ms: 4 }),
    });
    renderAt('/integrations');
    await userEvent.click(await screen.findByRole('button', { name: 'Details: shop' }));
    expect(await drawer().findByText('Stored, not shown')).toBeInTheDocument();
    expect(drawer().getByText('require')).toBeInTheDocument();
    // an option the Console doesn't know is named, never shown
    expect(drawer().getByText('login_blob')).toBeInTheDocument();
    expect(document.getElementById('drawer')).not.toHaveTextContent('hunter2');
    expect(drawer().getByRole('link', { name: 'orders' })).toHaveAttribute('href', '/queries/orders');
    expect(drawer().queryByRole('link', { name: 'other' })).toBeNull();
    await userEvent.click(drawer().getByRole('button', { name: 'Test' }));
    expect(await drawer().findByText('✓ Connected (4 ms)')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ name: 'shop' });
    await userEvent.click(drawer().getByRole('button', { name: 'Edit' }));
    expect(await drawer().findByLabelText('Host')).toHaveValue('h');
  });

  it('shows the details of what is not a connection too', async () => {
    fakeBackend(routes());
    renderAt('/integrations');
    await userEvent.click(await screen.findByRole('button', { name: 'Details: support-bot' }));
    expect(await drawer().findByText('340')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Details: out' }));
    expect(await drawer().findByText('s3://bucket/out/')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Details: Valkey' }));
    expect(await drawer().findByText('QUERYAPIGATE_REDIS_URL', { selector: 'code' })).toBeInTheDocument();
    await userEvent.click(drawer().getByRole('button', { name: 'Change' }));
    expect(await drawer().findByLabelText('Environment lines')).toBeInTheDocument();
  });

  it('names what is connected on its card, which opens its details', async () => {
    fakeBackend(routes());
    renderAt('/integrations/data');
    const pg = within(await card('PostgreSQL'));
    await userEvent.click(await pg.findByRole('button', { name: 'shop' }));
    expect(await drawer().findByText('Stored, not shown')).toBeInTheDocument();
    expect(pg.getByRole('button', { name: 'Add another: PostgreSQL' })).toBeInTheDocument();
    // DuckDB's only connection reads files, so it isn't DuckDB's
    expect(within(await card('DuckDB')).queryByRole('list', { name: 'Connected' })).toBeNull();
  });

  it('opens on what can be connected when nothing is', async () => {
    fakeBackend({
      ...routes(),
      'GET /api/v1/connections': () => ({ items: [] }),
      'GET /api/v1/destinations': () => ({ items: [] }),
      'GET /api/v1/usage/agents': () => ({ items: [] }),
      'GET /api/v1/settings': () => ({ items: [] }),
    });
    renderAt('/integrations');
    expect(await card('PostgreSQL')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Data sources' })).toHaveAttribute('aria-selected', 'true');
  });

  it('opens the connection form filled in, and creates the connection', async () => {
    const { calls } = fakeBackend({
      ...routes(),
      'POST /api/v1/connections': () => connection('events', 'clickhouse'),
    });
    renderAt('/integrations/data');
    await userEvent.click(await screen.findByRole('button', { name: 'Connect: ClickHouse' }));
    expect(drawer().getByLabelText('Database type')).toHaveValue('clickhouse');
    expect(drawer().getByLabelText('Port')).toHaveValue(9000);
    await userEvent.type(drawer().getByLabelText('Name'), 'events');
    await userEvent.type(drawer().getByLabelText('Host'), 'ch.internal');
    await userEvent.click(drawer().getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')!.body).toMatchObject({
      name: 'events',
      db: 'clickhouse',
      host: 'ch.internal',
      port: 9000,
    });
  });

  it('shows data sources all together, or one kind at a time', async () => {
    fakeBackend(routes());
    renderAt('/integrations/data');
    const kinds = await screen.findByRole('tablist', { name: 'Data sources by kind' });
    expect(
      within(kinds)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual([
      'All 17',
      'Relational 5',
      'Analytical 3',
      'NoSQL 1',
      'Files 1',
      'Object storage 3',
      'Cache 4',
    ]);
    expect(within(kinds).getByRole('tab', { name: 'All 17' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Relational',
      'Analytical',
      'NoSQL',
      'Files',
      'Object storage',
      'Cache',
    ]);
    await userEvent.click(within(kinds).getByRole('tab', { name: 'Analytical 3' }));
    expect(await screen.findByRole('button', { name: 'Connect: ClickHouse' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect: Trino' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /: PostgreSQL$/ })).toBeNull();
    expect(within(kinds).getByRole('tab', { name: 'Analytical 3' })).toHaveAttribute('aria-selected', 'true');
    // a search still looks everywhere
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search integrations' }), 'postgres');
    expect(await screen.findByRole('button', { name: /: PostgreSQL$/ })).toBeInTheDocument();
  });

  it('opens one kind of data source from its address', async () => {
    fakeBackend(routes());
    renderAt('/integrations/data/object-storage');
    expect(await screen.findByRole('button', { name: 'Read files: Cloudflare R2' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect: MongoDB' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Object storage 3' })).toHaveAttribute('aria-selected', 'true');
    // and the Data sources tab itself is the one open
    expect(screen.getByRole('tab', { name: 'Data sources' })).toHaveAttribute('aria-selected', 'true');
  });

  it('starts another form afresh, not with what the last one held', async () => {
    fakeBackend(routes());
    renderAt('/integrations/data');
    await userEvent.click(await screen.findByRole('button', { name: 'Connect: ClickHouse' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Connect: MongoDB' }));
    expect(drawer().getByLabelText('Database type')).toHaveValue('mongo');
    expect(drawer().getByLabelText('Port')).toHaveValue(27017);
  });

  it('connects Cloudflare R2, with its account ID', async () => {
    const { calls } = fakeBackend({
      ...routes(),
      'POST /api/v1/connections': () => connection('r2', 'duckdb'),
    });
    renderAt('/integrations/data');
    await userEvent.click(await screen.findByRole('button', { name: 'Read files: Cloudflare R2' }));
    await userEvent.type(drawer().getByLabelText('Name'), 'r2');
    await userEvent.type(drawer().getByLabelText('Account ID'), 'abc123');
    await userEvent.type(drawer().getByLabelText('Allowed paths'), 'r2://lake/');
    await userEvent.click(drawer().getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')!.body).toMatchObject({
      db: 'duckdb',
      database: ':memory:',
      options: { storage: 'r2', account_id: 'abc123', allowed_paths: ['r2://lake/'] },
    });
  });

  it('opens New destination and New webhook as the Delivery screens, coming back here', async () => {
    fakeBackend(routes());
    renderAt('/integrations/delivery');
    await userEvent.click(await screen.findByRole('button', { name: /: File exports$/ }));
    const destination = await screen.findByRole('form', { name: 'New destination' });
    expect(document.getElementById('drawer')).not.toHaveClass('open');
    expect(screen.getByRole('link', { name: '← Integrations' })).toHaveAttribute(
      'href',
      '/integrations/delivery',
    );
    await userEvent.click(within(destination).getByRole('link', { name: 'Cancel' }));
    // webhooks are on Events, beside the changes that come in
    await userEvent.click(await screen.findByRole('tab', { name: 'Events' }));
    expect(screen.getByRole('button', { name: /: Debezium Server$/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /: File exports$/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /: Webhooks$/ }));
    const webhook = await screen.findByRole('form', { name: 'New webhook' });
    expect(within(webhook).getByRole('link', { name: 'Cancel' })).toHaveAttribute(
      'href',
      '/integrations/events',
    );
  });

  it('writes the environment lines of a server setting, sending nothing', async () => {
    const { calls } = fakeBackend(routes());
    renderAt('/integrations/security');
    await userEvent.click(await screen.findByRole('button', { name: 'Set up: Console sign-in (SSO)' }));
    const lines = () => drawer().getByLabelText('Environment lines').textContent;
    const copy = drawer().getByRole('button', { name: 'Copy' });
    expect(copy).toBeDisabled();
    await userEvent.type(drawer().getByLabelText(/^Issuer/), 'https://idp.example.com');
    await userEvent.type(drawer().getByLabelText(/^Client ID/), 'qag');
    await userEvent.type(drawer().getByLabelText(/^Groups to roles/), 'owner=my team');
    const before = calls.length;
    expect(copy).toBeEnabled();
    expect(lines()).toBe(
      [
        'QUERYAPIGATE_SSO_ISSUER=https://idp.example.com',
        'QUERYAPIGATE_SSO_CLIENT_ID=qag',
        'QUERYAPIGATE_SSO_CLIENT_SECRET_FILE=/run/secrets/sso_client_secret',
        `QUERYAPIGATE_SSO_REDIRECT_URL=${window.location.origin}/auth/sso/callback`,
        "QUERYAPIGATE_SSO_ROLES='owner=my team'",
      ].join('\n'),
    );
    expect(drawer().queryByLabelText(/secret/i)).toBeNull(); // a secret is never typed here
    await userEvent.click(copy);
    expect(calls).toHaveLength(before);
  });

  it('shows what an AI client needs, at the port the MCP server has', async () => {
    fakeBackend(routes());
    renderAt('/integrations/agents');
    // one panel: the clients are its choice, each with what is connected through it
    const panel = await screen.findByRole('region', { name: 'Connect an AI agent' });
    await within(await card('Any MCP client')).findByRole('button', { name: 'support-bot' });
    expect(within(panel).getByRole('article', { name: 'Any MCP client' })).toBeInTheDocument();
    const clients = within(panel).getByRole('radiogroup', { name: 'AI client' });
    expect(
      within(clients)
        .getAllByRole('radio')
        .map((r) => r.textContent),
    ).toEqual([
      expect.stringContaining('Claude Code'),
      expect.stringContaining('Cursor'),
      expect.stringContaining('GitHub Copilot'),
      expect.stringContaining('Any MCP client'),
    ]);
    // no Clients section of cards beside it, and no second choice
    expect(screen.queryByRole('heading', { level: 2, name: 'Clients' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Connect: / })).toBeNull();
    // Claude Code to begin with, at the MCP server's port
    expect(within(clients).getByRole('radio', { name: /Claude Code/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(within(panel).getByLabelText('MCP client configuration')).toHaveTextContent(
      'claude mcp add --transport http queryapigate http://localhost:8765/mcp',
    );
    await userEvent.click(within(clients).getByRole('radio', { name: /GitHub Copilot/ }));
    await waitFor(() =>
      expect(within(clients).getByRole('radio', { name: /GitHub Copilot/ })).toHaveAttribute(
        'aria-checked',
        'true',
      ),
    );
    expect(within(panel).getByText('GitHub Copilot: In .vscode/mcp.json')).toBeInTheDocument();
    const text = within(panel).getByLabelText('MCP client configuration').textContent!;
    expect(JSON.parse(text).servers.queryapigate.url).toBe('http://localhost:8765/mcp');
    // and the URL is the one the client reaches the server by
    const url = within(panel).getByLabelText('The MCP server’s URL');
    await userEvent.clear(url);
    await userEvent.type(url, 'https://mcp.example.com/mcp');
    expect(
      JSON.parse(within(panel).getByLabelText('MCP client configuration').textContent!).servers.queryapigate
        .url,
    ).toBe('https://mcp.example.com/mcp');
  });

  it('picks the client a link names, from a search too', async () => {
    fakeBackend(routes());
    renderAt('/integrations/agents?client=cursor');
    const panel = await screen.findByRole('region', { name: 'Connect an AI agent' });
    expect(within(panel).getByRole('radio', { name: /Cursor/ })).toHaveAttribute('aria-checked', 'true');
    expect(within(panel).getByText(/~\/\.cursor\/mcp\.json/)).toBeInTheDocument();
    // a search result is a card, whose Connect picks it in the panel
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search integrations' }), 'langchain');
    await userEvent.click(await screen.findByRole('button', { name: 'Connect: Any MCP client' }));
    const again = await screen.findByRole('region', { name: 'Connect an AI agent' });
    await waitFor(() =>
      expect(within(again).getByRole('radio', { name: /Any MCP client/ })).toHaveAttribute(
        'aria-checked',
        'true',
      ),
    );
  });

  it('sets up the cache on a Redis-compatible server you run, and marks the one the server reaches', async () => {
    fakeBackend(routes());
    renderAt('/integrations/data/cache');
    const kinds = await screen.findByRole('tablist', { name: 'Data sources by kind' });
    expect(within(kinds).getByRole('tab', { name: 'Cache 4' })).toHaveAttribute('aria-selected', 'true');
    for (const name of ['Redis', 'Valkey', 'Dragonfly', 'Garnet'])
      expect(await card(name)).toBeInTheDocument();
    // the server named Valkey: only its card is connected
    await waitFor(() =>
      expect(within(screen.getByRole('article', { name: 'Valkey' })).getByText('Set')).toBeInTheDocument(),
    );
    expect(within(screen.getByRole('article', { name: 'Redis' })).queryByText('Set')).toBeNull();
    expect(screen.getByRole('article', { name: 'Garnet' })).toHaveTextContent('--lua true');
    await userEvent.click(
      within(screen.getByRole('article', { name: 'Dragonfly' })).getByRole('button', { name: /^Set up/ }),
    );
    await userEvent.type(drawer().getByLabelText(/^URL/), 'redis://df.internal:6379/1');
    expect(drawer().getByText(/QUERYAPIGATE_REDIS_URL=redis:\/\/df\.internal:6379\/1/)).toBeInTheDocument();
  });

  it("lists every instance's cache server together, each on its card", async () => {
    const inst = (id: string, url: string | null, server: string | null, me = false) => ({
      id,
      host: 'api-1',
      pid: Number(id.slice(1)),
      role: 'serve',
      version: '0.58.0',
      shared_limits: url !== null,
      started_at: '2026-12-11 12:00:00',
      last_seen: '2026-12-11 12:01:00',
      this: me,
      cache: url ? { url, server } : null,
    });
    fakeBackend({
      ...routes(),
      'GET /api/v1/instances': () => ({
        items: [
          inst('i1', 'redis://valkey.internal:6379/0', 'Valkey 8.1.12', true),
          inst('i2', 'redis://valkey.internal:6379/0', 'Valkey 8.1.12'),
          inst('i3', 'redis://df.internal:6379/0', 'Dragonfly 2.1'),
          inst('i4', 'redis://gone.internal:6379/0', null),
          inst('i5', null, null),
        ],
        problems: [],
      }),
    });
    renderAt('/integrations');
    await waitFor(() =>
      expect(names()).toEqual([
        'crm',
        'shop',
        'lake',
        'Not identified',
        'Valkey 8.1.12',
        'Dragonfly 2.1',
        'support-bot',
        'out',
      ]),
    );
    expect(screen.getByRole('row', { name: /^Valkey 8\.1\.12/ })).toHaveTextContent('2 instances, this one');
    expect(screen.getByRole('row', { name: /^Dragonfly 2\.1/ })).toHaveTextContent('1 instance');
    expect(screen.getByRole('row', { name: /^Not identified/ })).toHaveTextContent('Didn’t answer at start');
    await userEvent.click(screen.getByRole('button', { name: 'Details: Dragonfly 2.1' }));
    expect(await drawer().findByText('redis://df.internal:6379/0')).toBeInTheDocument();
    expect(drawer().getByText(/Another instance on this store uses it/)).toBeInTheDocument();
    expect(drawer().getByText(/serve on api-1 · pid 3/)).toBeInTheDocument();
  });

  it('puts an unreachable cache server on the Redis card, as not reachable', async () => {
    const base = routes();
    fakeBackend({
      ...base,
      'GET /api/v1/settings': () => ({
        items: [
          {
            id: 'cache',
            area: 'performance',
            title: 'Cache',
            description: '',
            rows: [
              row(
                'QUERYAPIGATE_REDIS_URL',
                'Redis (redis://gone.internal:6379/0) - not reachable now',
                'env',
              ),
            ],
          },
        ],
      }),
    });
    renderAt('/integrations');
    await waitFor(() =>
      expect(screen.getByRole('row', { name: /^Redis/ })).toHaveTextContent('Not reachable'),
    );
  });

  it('is searched in every tab, by what an entry is also called and what is connected', async () => {
    fakeBackend(routes());
    renderAt('/integrations');
    const search = await screen.findByRole('searchbox', { name: 'Search integrations' });
    const found = () => screen.getAllByRole('article').map((a) => a.getAttribute('aria-label'));
    await userEvent.type(search, 'shared instances');
    expect(found()).toEqual(['Redis', 'Valkey', 'Dragonfly', 'Garnet']);
    await userEvent.clear(search);
    await userEvent.type(search, 'mariadb');
    expect(found()).toEqual(['MySQL and MariaDB']);
    await userEvent.clear(search);
    await userEvent.type(search, 'crm');
    await waitFor(() => expect(found()).toEqual(['PostgreSQL']));
    await userEvent.click(screen.getByRole('tab', { name: /^Connected/ }));
    expect(search).toHaveValue('');
    expect(await screen.findByRole('button', { name: 'Details: crm' })).toBeInTheDocument();
  });

  it('gives a role only what it may do: no forms to one that reads, no server settings to a workspace', async () => {
    fakeBackend({ ...routes(), ...me(['connections.read']) });
    renderAt('/integrations/data');
    await card('PostgreSQL');
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'Sign-in' })).toBeNull());
    expect(screen.queryByRole('tab', { name: 'Secrets' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^(Connect|Set up|Read files|Export to it): / })).toBeNull();
    expect(screen.getByRole('link', { name: 'Guide: PostgreSQL' })).toBeInTheDocument();
  });
});

describe('the integrations catalog', () => {
  it('knows a files connection by its paths', () => {
    expect(filesEntry(['s3://b/'])).toBe('s3');
    expect(filesEntry(['gs://b/'])).toBe('gcs');
    expect(filesEntry(['r2://b/'])).toBe('r2');
    expect(filesEntry(['/data'])).toBe('local-files');
  });

  const items = ALL_ITEMS;

  it('names each entry once, with a mark that exists', () => {
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    for (const item of items) if (item.logo) expect(LOGOS[item.logo], item.id).toBeTruthy();
  });

  it('quotes what a shell or Compose would read as something else', () => {
    expect(envLine('A', 'redis://h:6379/0')).toBe('A=redis://h:6379/0');
    expect(envLine('A', 'pa$s #1')).toBe("A='pa$s #1'");
    expect(envLine('A', "it's")).toBe("A='it'\\''s'");
    expect(envLines([{ env: 'A', label: '', placeholder: '' }], { A: '  ' })).toEqual([]);
  });

  it('has a tab for sign-in and one for secrets - and the old shared tab opens Sign-in', async () => {
    fakeBackend(routes());
    renderAt('/integrations/security');
    expect(await screen.findByRole('tab', { name: 'Sign-in' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('button', { name: 'Set up: Console sign-in (SSO)' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Set up: HashiCorp Vault' })).toBeNull();
    await userEvent.click(screen.getByRole('tab', { name: 'Secrets' }));
    expect(await screen.findByRole('button', { name: 'Set up: HashiCorp Vault' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Set up: Console sign-in (SSO)' })).toBeNull();
  });
});
