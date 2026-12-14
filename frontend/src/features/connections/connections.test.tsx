import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

afterEach(() => vi.unstubAllGlobals());

const conn = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  db: 'postgres',
  active: true,
  host: 'db.internal',
  port: 5432,
  database: 'shop',
  user: 'app',
  example: false,
  created_at: '2026-10-01 10:00:00',
  updated_at: '2026-10-02 10:00:00',
  usage: { queries: 4, errors: 1, rows: 40, avg_duration_ms: 2.5 },
  ...extra,
});

const routes = () => ({
  ...baseRoutes(),
  'GET /api/v1/connections': () => ({
    items: [
      conn('shop'),
      conn('old', { active: false, usage: { queries: 0, errors: 0, rows: 0, avg_duration_ms: null } }),
    ],
  }),
  'GET /api/v1/connections/deleted': () => ({
    items: [
      {
        name: 'gone',
        db: 'mysql',
        host: 'h',
        port: 3306,
        database: 'x',
        deleted_at: '2026-10-03',
        deleted_by: 'admin',
        reason: 'retired',
      },
    ],
  }),
  'GET /api/v1/connections/shop': () =>
    jsonResponse({ ...conn('shop'), password: '********', options: { sslmode: 'require' } }, 200, {
      ETag: '"c1"',
    }),
  'POST /api/v1/connections/databases': () => ({ databases: ['shop', 'analytics'] }),
});

const table = () => document.getElementById('connections-table')!;

describe('Connections', () => {
  it('lists connections with status and live usage, filtered by the All/Active/Inactive/Deleted segments', async () => {
    fakeBackend(routes());
    renderAt('/connections');
    await waitFor(() => expect(table().querySelector('tr[data-name="shop"]')).not.toBeNull());
    expect(table()).toHaveTextContent('4 queries · 1 failed · 2.5ms avg');
    expect(table()).toHaveTextContent('db.internal:5432');
    expect(document.getElementById('connections-foot')).toHaveTextContent('Showing 2 of 2 connections');
    await userEvent.click(
      within(document.getElementById('conn-tabs')!).getByRole('button', { name: /Inactive/ }),
    );
    expect(table().querySelector('tr[data-name="shop"]')).toBeNull();
    expect(table().querySelector('tr[data-name="old"]')).not.toBeNull();
    await userEvent.click(
      within(document.getElementById('conn-tabs')!).getByRole('button', { name: /Deleted/ }),
    );
    expect(table()).toHaveTextContent('retired');
  });

  it('draws a per-connection activity sparkline from run history', async () => {
    const recent = (daysAgo: number) =>
      new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
    fakeBackend({
      ...routes(),
      // History has no connection filter: the page fetches the window once and groups by connection_name.
      'GET /api/v1/history': () => ({
        items: [
          { executed_at: recent(1), status: 'success', connection_name: 'shop' },
          { executed_at: recent(1), status: 'error', connection_name: 'shop' },
          { executed_at: recent(6), status: 'success', connection_name: 'shop' },
        ],
        next_cursor: null,
      }),
    });
    renderAt('/connections');
    const shopRow = await waitFor(() => {
      const r = table().querySelector('tr[data-name="shop"]');
      if (!r) throw new Error('no row yet');
      return r as HTMLElement;
    });
    const spark = await within(shopRow).findByRole('img', { name: /shop: 3 runs over 30 days · 1 failed/ });
    expect(spark.querySelector('path.spark-line')).not.toBeNull();
    // A connection with no runs shows the empty baseline.
    expect(
      within(table().querySelector('tr[data-name="old"]') as HTMLElement).getByRole('img'),
    ).toHaveAccessibleName(/no activity in 30 days/i);
  });

  it("shows timestamps in the viewer's chosen zone and format, the exact time on hover", async () => {
    fakeBackend({
      ...routes(),
      'GET /health': () => ({
        status: 'ok',
        version: '9.9.9',
        time_zone: 'Asia/Kolkata',
        utc_offset: '+05:30',
      }),
    });
    renderAt('/connections');
    await waitFor(() => expect(table().querySelector('tr[data-name="shop"]')).not.toBeNull());
    const created = () => table().querySelector('tr[data-name="shop"] time')!;
    // Local by default - this computer is UTC under test, the server is 5:30 ahead
    await waitFor(() => expect(created()).toHaveTextContent('2026-10-01 04:30:00'));
    expect(created()).toHaveAttribute('dateTime', '2026-10-01T04:30:00.000Z');
    expect(created().getAttribute('title')).toContain("this computer's time zone");
    localStorage.setItem('queryapigate-ui-prefs', JSON.stringify({ timeZone: 'Server' }));
    window.dispatchEvent(new StorageEvent('storage'));
    await waitFor(() => expect(created()).toHaveTextContent('2026-10-01 10:00:00'));
    expect(created().getAttribute('title')).toContain('Asia/Kolkata');
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-01T06:30:00Z') });
    localStorage.setItem('queryapigate-ui-prefs', JSON.stringify({ timeFormat: 'Relative' }));
    window.dispatchEvent(new StorageEvent('storage'));
    await waitFor(() => expect(created()).toHaveTextContent('2 h ago'));
    expect(created().getAttribute('title')).toContain('2026-10-01 04:30:00');
    vi.useRealTimers();
    localStorage.clear();
  });

  it("generates a table's read queries, and saves the ones chosen as drafts", async () => {
    const generated = {
      queries: [
        {
          name: 'orders_list',
          connection_name: 'shop',
          description: 'Every row of public.orders, a page at a time',
          sql: 'SELECT "id", "customer_id" AS "customerId" FROM "public"."orders"',
          keyset: ['"id"'],
        },
        {
          name: 'orders_by_customer_id',
          connection_name: 'shop',
          description: 'The rows of public.orders by customer_id (index orders_customer_idx)',
          sql: 'SELECT "id", "customer_id" AS "customerId" FROM "public"."orders" WHERE "customer_id" = :customerId',
          parameters: { customerId: { type: 'int', description: 'public.orders.customer_id (integer)' } },
          keyset: ['"id"'],
        },
      ],
      notes: ["public.orders: no lookup by meta (index orders_meta_idx) - meta can't be a parameter (jsonb)"],
    };
    const { calls } = fakeBackend({
      ...routes(),
      'GET /api/v1/connections/shop/schema': () => ({
        tables: [
          { name: 'orders', type: 'table', columns: [] },
          { name: 'customers', type: 'table', columns: [] },
        ],
        truncated: false,
      }),
      'POST /api/v1/connections/shop/generate-queries': () => generated,
      'POST /api/v1/queries': () => jsonResponse({ name: 'orders_list' }, 201),
    });
    renderAt('/connections');
    const row = await waitFor(() => {
      const found = within(table())
        .getAllByRole('row')
        .find((r) => r.textContent?.includes('db.internal') && r.textContent?.includes('shop'));
      expect(found).toBeTruthy();
      return found!;
    });
    await userEvent.click(within(row).getByRole('button', { name: 'Generate' }));
    await userEvent.type(await screen.findByPlaceholderText('Filter tables'), 'ord');
    expect(screen.queryByText('customers')).toBeNull();
    await userEvent.click(screen.getByRole('checkbox', { name: 'orders' }));
    await userEvent.selectOptions(screen.getByLabelText('Names'), 'camel');
    await userEvent.click(screen.getByRole('button', { name: 'Generate queries' }));
    await waitFor(() => expect(document.getElementById('generated-queries')).not.toBeNull());
    const asked = calls.find((c) => c.path === '/api/v1/connections/shop/generate-queries')!;
    expect(asked.body).toEqual({ tables: ['orders'], names: 'camel', prefix: null, collection: null });
    expect(screen.getByText(/no lookup by meta/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'orders_list' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 1 as drafts' }));
    await waitFor(() =>
      expect(calls.some((c) => c.path === '/api/v1/queries' && c.method === 'POST')).toBe(true),
    );
    const saved = calls.filter((c) => c.path === '/api/v1/queries' && c.method === 'POST');
    expect(saved.map((c) => c.body)).toEqual([{ ...generated.queries[1], publish: false }]);
    expect(await screen.findByText(/Saved 1 query as drafts/)).toBeInTheDocument();
  });

  it.each([
    ['developer', ['connections.read', 'queries.read', 'queries.write', 'self'], true],
    ['admin', ['connections.read', 'queries.read', 'queries.write', 'access.write', 'self'], false],
  ])('generated queries: what a granted collection means for the %s', async (role, capabilities, refused) => {
    fakeBackend({
      ...routes(),
      'GET /api/v1/me': () => ({ name: 'a', role, via: 'token', capabilities, data_access: true }),
      'GET /api/v1/collections': () => ({
        items: [{ name: 'partner', queries: [], keys: ['acme'], roles: [] }],
        uncollected: [],
      }),
      'GET /api/v1/connections/shop/schema': () => ({
        tables: [{ name: 'orders', type: 'table', columns: [] }],
        truncated: false,
      }),
      'POST /api/v1/connections/shop/generate-queries': () => ({
        queries: [{ name: 'orders_list', connection_name: 'shop', description: 'd', sql: 'SELECT 1' }],
        notes: [],
      }),
    });
    renderAt('/connections');
    await userEvent.click((await screen.findAllByRole('button', { name: 'Generate' }))[0]!);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'orders' }));
    await userEvent.type(screen.getByLabelText('Collection'), 'partner');
    const said = () => screen.queryByText(/takes an owner or admin/) !== null;
    expect(await screen.findByText(/gain access to these queries/)).toHaveTextContent('acme');
    await waitFor(() => expect(said()).toBe(refused));
    await userEvent.click(screen.getByRole('button', { name: 'Generate queries' }));
    const save = await screen.findByRole('button', { name: 'Save 1 as drafts' });
    expect(said()).toBe(refused);
    expect(save).toHaveProperty('disabled', refused);
    expect(screen.getByRole('button', { name: 'Download file' })).toBeEnabled();
  });

  it('creates a connection from the form', async () => {
    const { calls } = fakeBackend({
      ...routes(),
      'POST /api/v1/connections': () => jsonResponse({ ...conn('films'), password: null, options: {} }, 201),
      'POST /api/v1/connections/test': () => ({ ok: true, elapsed_ms: 3 }),
    });
    renderAt('/connections');
    await userEvent.click(await screen.findByRole('button', { name: 'New connection' }));
    const form = await screen.findByRole('form', { name: 'New connection' });
    expect(document.getElementById('drawer')).not.toHaveClass('open');
    expect(document.querySelector('.section-tabs [data-tab="connections"]')).toHaveClass('active');
    await userEvent.type(within(form).getByLabelText('Name'), 'films');
    await userEvent.selectOptions(within(form).getByLabelText('Database type'), 'sqlite');
    await userEvent.type(within(form).getByLabelText('Default database'), '/data/films.db');
    const summary = document.getElementById('newconnection-summary')!;
    expect(summary).toHaveTextContent(/Address\s*\/data\/films\.db/);
    expect(summary).toHaveTextContent(/Password\s*None/);
    const cautions = () => within(form).queryByRole('list', { name: 'Worth a second look' });
    expect(cautions()).toHaveTextContent('Not tested yet');
    await userEvent.click(within(form).getByRole('button', { name: 'Test connection' }));
    expect(await within(form).findByText('✓ Connected (3 ms)')).toBeInTheDocument();
    expect(cautions()).toBeNull();
    await userEvent.click(within(form).getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/connections')).toBe(true),
    );
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/connections')!.body).toEqual({
      name: 'films',
      db: 'sqlite',
      password: '',
      database: '/data/films.db',
      active: true,
    });
    expect(await screen.findByText('Created films')).toBeInTheDocument();
    // back on Connections
    expect(await screen.findByRole('button', { name: 'New connection' })).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'New connection' })).toBeNull();
  });

  it('names where a password comes from when it is a ${ENV_VAR} reference', async () => {
    fakeBackend(routes());
    renderAt('/connections/new');
    const form = await screen.findByRole('form', { name: 'New connection' });
    await userEvent.type(within(form).getByLabelText('Password'), '$' + '{{PG_PASSWORD}');
    expect(document.getElementById('newconnection-summary')).toHaveTextContent(
      'From ${PG_PASSWORD} on the server',
    );
  });

  it('creates a DuckDB connection over files: allowed paths, storage settings and views', async () => {
    const { calls } = fakeBackend({
      ...routes(),
      'POST /api/v1/connections': () => jsonResponse({ ...conn('lake'), password: null, options: {} }, 201),
    });
    renderAt('/connections');
    await userEvent.click(await screen.findByRole('button', { name: 'New connection' }));
    const form = await screen.findByRole('form', { name: 'New connection' });
    expect(within(form).queryByLabelText('Allowed paths')).toBeNull(); // only for duckdb
    await userEvent.type(within(form).getByLabelText('Name'), 'lake');
    await userEvent.selectOptions(within(form).getByLabelText('Database type'), 'duckdb');
    await userEvent.type(within(form).getByLabelText('Default database'), ':memory:');
    await userEvent.type(within(form).getByLabelText('Access key ID'), 'AKIA1');
    await userEvent.type(
      within(form).getByLabelText('Allowed paths'),
      's3://sales/2026/{enter}https://x.io/p.csv',
    );
    await userEvent.type(within(form).getByLabelText('Region'), 'eu-west-1');
    await userEvent.click(within(form).getByLabelText('Use HTTPS for object storage'));
    await userEvent.click(within(form).getByLabelText('Views'));
    await userEvent.paste('{"orders": "SELECT 1"}');
    await userEvent.click(within(form).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({
      name: 'lake',
      db: 'duckdb',
      user: 'AKIA1',
      password: '',
      database: ':memory:',
      active: true,
      options: {
        allowed_paths: ['s3://sales/2026/', 'https://x.io/p.csv'],
        region: 'eu-west-1',
        use_ssl: false,
        views: { orders: 'SELECT 1' },
      },
    });
  });

  it('creates a Files connection: DuckDB with no database file, a view for each file', async () => {
    const { calls } = fakeBackend({
      ...routes(),
      'POST /api/v1/connections': () => jsonResponse({ ...conn('lake'), password: null, options: {} }, 201),
    });
    renderAt('/connections');
    await userEvent.click(await screen.findByRole('button', { name: 'New connection' }));
    const form = await screen.findByRole('form', { name: 'New connection' });
    await userEvent.type(within(form).getByLabelText('Name'), 'lake');
    await userEvent.selectOptions(within(form).getByLabelText('Database type'), 'Files (Parquet, CSV, JSON)');
    expect(within(form).getByLabelText('Default database')).not.toBeVisible();
    expect(within(form).getByLabelText(/A view for each file and folder/)).toBeChecked();
    await userEvent.type(within(form).getByLabelText('Allowed paths'), '/data/lake/');
    await userEvent.click(within(form).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({
      name: 'lake',
      db: 'duckdb',
      password: '',
      database: ':memory:',
      active: true,
      options: { allowed_paths: ['/data/lake/'], auto_views: true },
    });
  });

  it('edits a connection: the mask keeps the password, an emptied field is removed, If-Match is sent', async () => {
    const { calls } = fakeBackend({
      ...routes(),
      'PATCH /api/v1/connections/shop': () =>
        jsonResponse({ ...conn('shop'), password: '********', options: {} }),
    });
    renderAt('/connections');
    await waitFor(() => expect(table().querySelector('tr[data-name="shop"]')).not.toBeNull());
    await userEvent.click(
      within(table().querySelector('tr[data-name="shop"]')!).getByRole('button', { name: 'Edit' }),
    );
    const drawer = document.getElementById('drawer')!;
    await waitFor(() => expect(within(drawer).getByLabelText('Host')).toHaveValue('db.internal'));
    expect(within(drawer).getByLabelText('Password')).toHaveValue('********');
    // a saved connection of a switchable type loads its server's databases by itself
    await waitFor(() => expect(within(drawer).getByText('✓ 2 databases')).toBeInTheDocument());
    await userEvent.clear(within(drawer).getByLabelText('User'));
    await userEvent.click(within(drawer).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.headers.get('If-Match')).toBe('"c1"');
    expect(patch.body).toMatchObject({ host: 'db.internal', user: null, password: '********', active: true });
  });

  it('shows why a test connection failed, with the driver message', async () => {
    fakeBackend({
      ...routes(),
      'POST /api/v1/connections/test': () =>
        jsonResponse(
          {
            error: 'Could not connect',
            code: 'connection_failed',
            request_id: 'r',
            detail: 'timeout expired',
          },
          502,
        ),
    });
    renderAt('/connections');
    await userEvent.click(await screen.findByRole('button', { name: 'New connection' }));
    const form = await screen.findByRole('form', { name: 'New connection' });
    await userEvent.click(within(form).getByRole('button', { name: 'Test connection' }));
    expect(await within(form).findByText('✗ Could not connect: timeout expired')).toBeInTheDocument();
  });

  it('deletes only after a reason and the name typed back', async () => {
    const { calls } = fakeBackend({
      ...routes(),
      'DELETE /api/v1/connections/shop': () => new Response(null, { status: 204 }),
    });
    renderAt('/connections');
    await waitFor(() => expect(table().querySelector('tr[data-name="shop"]')).not.toBeNull());
    await userEvent.click(
      within(table().querySelector('tr[data-name="shop"]')!).getByRole('button', { name: 'Delete' }),
    );
    const drawer = document.getElementById('drawer')!;
    const button = within(drawer).getByRole('button', { name: 'Delete' });
    expect(button).toBeDisabled();
    await userEvent.type(within(drawer).getByLabelText('Reason'), 'moved to the new cluster');
    expect(button).toBeDisabled();
    await userEvent.type(within(drawer).getByLabelText('Type "shop" to confirm'), 'shop');
    expect(button).toBeEnabled();
    await userEvent.click(button);
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
    expect(calls.find((c) => c.method === 'DELETE')!.body).toEqual({ reason: 'moved to the new cluster' });
    expect(await screen.findByText('Deleted shop')).toBeInTheDocument();
  });

  it('creates a JDBC connection from its driver and URL, the class filled in for the database picked', async () => {
    const { calls } = fakeBackend({ ...routes(), 'POST /api/v1/connections': () => conn('sales') });
    renderAt('/connections');
    await userEvent.click(await screen.findByRole('button', { name: 'New connection' }));
    const form = within(await screen.findByRole('form', { name: 'New connection' }));
    await userEvent.type(form.getByLabelText('Name'), 'sales');
    await userEvent.type(form.getByLabelText('Host'), 'typed-before');
    await userEvent.selectOptions(form.getByLabelText('Database type'), 'jdbc');
    expect(form.getByLabelText('Host')).not.toBeVisible();
    expect(form.getByLabelText('Default database')).not.toBeVisible();
    await userEvent.selectOptions(form.getByLabelText('Database'), 'SQL Server');
    expect(form.getByLabelText('Driver class')).toHaveValue('com.microsoft.sqlserver.jdbc.SQLServerDriver');
    await userEvent.click(form.getByRole('button', { name: 'Create' })); // no jar, no URL
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    await userEvent.type(form.getByLabelText('JDBC URL'), 'jdbc:sqlserver://db:1433');
    await userEvent.type(form.getByLabelText('Driver jar'), '/opt/jdbc/mssql.jar');
    await userEvent.click(form.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const body = calls.find((c) => c.method === 'POST')!.body as Record<string, unknown>;
    expect(body).toMatchObject({
      name: 'sales',
      db: 'jdbc',
      options: {
        jar: '/opt/jdbc/mssql.jar',
        driver_class: 'com.microsoft.sqlserver.jdbc.SQLServerDriver',
        jdbc_url: 'jdbc:sqlserver://db:1433',
      },
    });
    expect(body).not.toHaveProperty('host');
  });

  it('edits a JDBC connection, sending a masked URL back as it was shown', async () => {
    const url = 'jdbc:oracle:thin:scott/********@//db:1521/X';
    const { calls } = fakeBackend({
      ...routes(),
      'GET /api/v1/connections/shop': () => ({
        ...conn('shop', { db: 'jdbc', host: null, port: null, database: null }),
        password: '********',
        options: { jar: '/opt/a.jar', driver_class: 'oracle.jdbc.OracleDriver', jdbc_url: url },
      }),
      'PATCH /api/v1/connections/shop': () => conn('shop'),
    });
    renderAt('/connections');
    await waitFor(() => expect(table().querySelector('tr[data-name="shop"]')).not.toBeNull());
    await userEvent.click(
      within(table().querySelector('tr[data-name="shop"]') as HTMLElement).getByRole('button', {
        name: 'Edit',
      }),
    );
    const drawer = within(document.getElementById('drawer')!);
    expect(await drawer.findByLabelText('Database type')).toHaveValue('jdbc');
    expect(drawer.getByLabelText('Database')).toHaveValue('oracle');
    expect(drawer.getByText(/password in it is hidden/)).toBeInTheDocument();
    await userEvent.clear(drawer.getByLabelText('Driver jar'));
    await userEvent.type(drawer.getByLabelText('Driver jar'), '/opt/b.jar');
    await userEvent.click(drawer.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body).toMatchObject({
      db: 'jdbc',
      host: null,
      options: { jar: '/opt/b.jar', driver_class: 'oracle.jdbc.OracleDriver', jdbc_url: url },
    });
  });
});
