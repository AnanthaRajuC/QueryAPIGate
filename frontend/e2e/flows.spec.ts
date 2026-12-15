import { api, ADMIN_KEY, expect, open, openInSection, test } from './fixtures';

// The main things a person does in the Console, end to end against a real server.

test('a connection: create, test, edit, delete with a reason', async ({ page, allowStatus }) => {
  allowStatus(502); // the failing test below
  await openInSection(page, '/connections', 'Data', /Connections/);
  await page.getByRole('button', { name: 'New connection' }).click();
  await expect(page).toHaveURL(/\/connections\/new$/);
  const form = page.getByRole('form', { name: 'New connection' });
  await form.getByLabel('Name').fill('e2e-lite');
  await form.getByLabel('Database type').selectOption('sqlite');
  await form.getByLabel('Default database').fill('/nonexistent/dir/x.db');
  await form.getByRole('button', { name: 'Test connection' }).click();
  await expect(form.getByText(/^✗ /)).toBeVisible();
  const examples = await (await api(page, 'GET', '/api/v1/connections/examples')).json();
  await form.getByLabel('Default database').fill(examples.database); // a SQLite file that exists
  await form.getByRole('button', { name: 'Test connection' }).click();
  await expect(form.getByText(/^✓ /)).toBeVisible();
  await form.getByRole('button', { name: 'Create' }).click();
  const drawer = page.locator('#drawer');
  const row = page.locator('#connections-table tr[data-name="e2e-lite"]');
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Edit' }).click();
  await drawer.getByLabel('Active').uncheck();
  await drawer.getByRole('button', { name: 'Save' }).click();
  await expect(row).toContainText('Inactive');
  await row.getByRole('button', { name: 'Delete' }).click();
  await drawer.getByLabel('Reason').fill('end-to-end test');
  await drawer.getByLabel('Type "e2e-lite" to confirm').fill('e2e-lite');
  await drawer.getByRole('button', { name: 'Delete' }).click();
  await expect(row).toHaveCount(0);
  await page
    .locator('#conn-tabs')
    .getByRole('button', { name: /Deleted/ })
    .click();
  await expect(page.locator('#connections-table')).toContainText('end-to-end test');
});

test('an API key: create from explicit grants, use its secret once, revoke it', async ({
  page,
  allowStatus,
}) => {
  allowStatus(401);
  await openInSection(page, '/api-keys', 'Access', /API keys/);
  await page.getByRole('button', { name: 'New API key' }).click();
  // a screen of its own (/api-keys/new), with a summary beside the form
  await expect(page).toHaveURL(/\/console\/api-keys\/new$/);
  const form = page.getByRole('form', { name: 'New API key' });
  await form.getByLabel('Name').fill('e2e-key');
  // its sections are tabs, one shown at a time
  await form.getByRole('tab', { name: 'What it can reach' }).click();
  await form.getByLabel('All connections').uncheck();
  await form.getByRole('checkbox', { name: 'examples', exact: true }).check();
  await form.getByRole('tab', { name: 'Limits' }).click();
  await form.getByLabel('Rate limit').fill('30/minute');
  await expect(form.locator('#newkey-summary')).toContainText('Connectionsexamples');
  await form.getByRole('button', { name: 'Create key' }).click();
  const created = page.getByRole('region', { name: 'API key created' });
  await expect(created).toContainText('Created e2e-key');
  const secret = await created.getByLabel('Secret key').inputValue();
  expect(secret).toMatch(/^sk_/);
  const run = await page.request.post('/execute_sql', {
    headers: { 'X-API-Key': secret },
    data: { sql: 'SELECT 1 AS one', connection_name: 'examples' },
  });
  expect(run.status()).toBe(200);
  await created.getByRole('button', { name: 'Done' }).click(); // to the key's own page
  await expect(page).toHaveURL(/\/console\/api-keys\/e2e-key$/);
  await openInSection(page, '/api-keys', 'Access', /API keys/);
  const row = page.locator('#apikeys-table tr[data-name="e2e-key"]');
  await expect(row).toContainText('conn: examples');
  await expect(row).toContainText('30/minute');
  page.once('dialog', (dialog) => dialog.accept());
  await row.getByRole('button', { name: 'Revoke' }).click();
  await expect(row).toHaveCount(0);
  expect((await page.request.get('/catalog', { headers: { 'X-API-Key': secret } })).status()).toBe(401);
});

test("an API key's secret: rotate it, both work, end the old one", async ({ page, allowStatus }) => {
  allowStatus(401);
  const created = await (
    await api(page, 'POST', '/api/v1/api-keys', { name: 'e2e-rotate', connections: ['examples'] })
  ).json();
  const run = (secret: string) =>
    page.request.post('/execute_sql', {
      headers: { 'X-API-Key': secret },
      data: { sql: 'SELECT 1 AS one', connection_name: 'examples' },
    });
  await openInSection(page, '/api-keys', 'Access', /API keys/);
  const row = page.locator('#apikeys-table tr[data-name="e2e-rotate"]');
  await row.getByRole('button', { name: 'Edit' }).click();
  const drawer = page.locator('#drawer');
  await drawer.getByLabel('Secret').selectOption('1440');
  await drawer.getByRole('button', { name: 'Rotate secret' }).click();
  await expect(page.locator('#drawer-title')).toHaveText('Secret rotated');
  const secret = await drawer.getByLabel('New secret').inputValue();
  expect(secret).toMatch(/^sk_/);
  expect(secret).not.toBe(created.secret);
  expect((await run(secret)).status()).toBe(200);
  expect((await run(created.secret)).status()).toBe(200); // the old one, in its grace period
  await drawer.getByRole('button', { name: 'Done' }).click();
  await expect(row).toContainText('rotating');
  await row.getByRole('button', { name: 'Edit' }).click();
  await expect(drawer).toContainText('The old secret works until');
  page.once('dialog', (dialog) => dialog.accept());
  await drawer.getByRole('button', { name: 'End now' }).click();
  await expect(page.getByText('The old secret of e2e-rotate stopped working')).toBeVisible();
  expect((await run(created.secret)).status()).toBe(401);
  expect((await run(secret)).status()).toBe(200);
  await api(page, 'DELETE', '/api/v1/api-keys/e2e-rotate');
});

test('a role, and a key created from it', async ({ page }) => {
  await openInSection(page, '/roles', 'Access', /Roles/);
  await page.getByRole('button', { name: 'New role' }).click();
  const newRole = page.getByRole('form', { name: 'New role' });
  await expect(page).toHaveURL(/\/roles\/new$/);
  await newRole.getByLabel('Name').fill('e2e-role');
  await newRole.getByRole('tab', { name: 'Network' }).click();
  await newRole.getByLabel('Allowed IPs').fill('10.0.0.0/8');
  await expect(page.locator('#newrole-summary')).toContainText('10.0.0.0/8');
  await newRole.getByRole('button', { name: 'Create role' }).click();
  const row = page.locator('#roles-table tr[data-name="e2e-role"]');
  await row.getByRole('button', { name: 'New key from this' }).click();
  const form = page.getByRole('form', { name: 'New API key' });
  await expect(form.getByLabel('Start from')).toHaveValue('e2e-role');
  await form.getByLabel('Name').fill('e2e-from-role');
  await form.getByRole('button', { name: 'Create key' }).click();
  await page.getByRole('button', { name: 'Done' }).click();
  await openInSection(page, '/roles', 'Access', /Roles/);
  await expect(row.locator('td').nth(5)).toHaveText('1'); // keys created from it
  page.on('dialog', (dialog) => dialog.accept());
  await row.getByRole('button', { name: 'Delete' }).click();
  await expect(row).toHaveCount(0);
  await api(page, 'DELETE', '/api/v1/api-keys/e2e-from-role');
});

test('API Designer to a published API: run, save as API, draft, publish, call it', async ({
  page,
  allowStatus,
}) => {
  allowStatus(404); // the draft isn't served yet
  await openInSection(page, '/designer', 'API', /API Designer/);
  await expect(page.getByRole('button', { name: 'Connection: examples' })).toBeVisible();
  const editor = page.locator('#run-sql');
  await editor.click();
  await page.keyboard.type('SELECT title FROM film WHERE film_id = :id');
  await page.locator('#run-param-id').fill('1');
  await expect(page.getByLabel('Type of :id')).toHaveValue('int');
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('.resbar').first()).toContainText('200 OK');
  await page.getByRole('button', { name: 'Save as API' }).click();
  const form = page.getByRole('form', { name: 'New API' });
  await expect(form.getByLabel('Default connection')).toHaveValue('examples');
  await expect(form.getByLabel('query_parameters')).toHaveValue(/"type": "int"/);
  await form.getByLabel('Filename').fill('e2e_film_title');
  await form.getByLabel('Author').fill('e2e');
  await form.getByLabel('Description').fill('One film title');
  await page.getByRole('button', { name: 'Save as draft' }).click();
  await expect(page).toHaveURL(/\/console\/queries\/e2e_film_title$/);
  expect(
    (await page.request.get('/q/e2e_film_title?id=1', { headers: { 'X-API-Key': ADMIN_KEY } })).status(),
  ).toBe(404);
  await page
    .locator('#query-detail')
    .getByRole('button', { name: /^Publish v\d+$/ })
    .click();
  await expect(page.locator('#query-detail')).toContainText('Published');
  const served = await page.request.get('/q/e2e_film_title?id=1', { headers: { 'X-API-Key': ADMIN_KEY } });
  expect(served.status()).toBe(200);
  page.on('dialog', (dialog) => dialog.accept());
  await api(page, 'DELETE', '/api/v1/queries/e2e_film_title');
});

test('a query with steps built in New API: the statement becomes the first step, a second uses its row', async ({
  page,
}) => {
  await openInSection(page, '/designer', 'API', /API Designer/);
  await expect(page.getByRole('button', { name: 'Connection: examples' })).toBeVisible();
  await page.locator('#run-sql').click();
  await page.keyboard.type('SELECT film_id AS id, title FROM film WHERE film_id = :id');
  await page.locator('#run-param-id').fill('1');
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('.resbar').first()).toContainText('200 OK');
  await page.getByRole('button', { name: 'Save as API' }).click();
  const form = page.getByRole('form', { name: 'New API' });
  await form.getByLabel('Filename').fill('e2e_film_steps');
  await form.getByLabel('Author').fill('e2e');
  await form.getByLabel('Description').fill('A film, then its title again from its row');
  await form.getByRole('tab', { name: /What it runs/ }).click();
  await form.getByRole('button', { name: /^Steps/ }).click();
  await form.getByLabel('Name of step 1').fill('film');
  await form.getByLabel('What step 1 returns').selectOption('one');
  await form.getByRole('button', { name: 'Add step' }).click();
  await form.locator('#q-step-1-sql').click();
  await page.keyboard.type('SELECT title AS again FROM film WHERE film_id = :film.id');
  await expect(form.getByRole('link', { name: ':film.id ← step film' })).toBeVisible();
  await expect(page.locator('#newapi-summary')).toContainText('2 in one transaction');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveURL(/\/console\/queries\/e2e_film_steps$/);
  const served = await page.request.get('/q/e2e_film_steps?id=1', { headers: { 'X-API-Key': ADMIN_KEY } });
  expect(served.status()).toBe(200);
  expect(Object.keys(((await served.json()) as Record<string, unknown>[])[0]!)).toEqual(['again']);
  page.on('dialog', (dialog) => dialog.accept());
  await api(page, 'DELETE', '/api/v1/queries/e2e_film_steps');
});

test('API Designer Build: totals over a join, an optional filter, run and saved as an API', async ({
  page,
}) => {
  await openInSection(page, '/designer', 'API', /API Designer/);
  await expect(page.getByRole('button', { name: 'Connection: examples' })).toBeVisible();
  await page.getByRole('radio', { name: 'Build' }).click();
  const build = page.getByRole('group', { name: 'Build the query' });
  await build.getByRole('combobox', { name: 'Table', exact: true }).selectOption('rental');
  await build
    .getByRole('combobox', { name: 'Add a related table' })
    .selectOption({ label: 'film · by rental.film_id' });
  await build.getByRole('radio', { name: 'Totals' }).click();
  await build
    .getByRole('group', { name: 'Group by' })
    .getByRole('checkbox', { name: 'film.category' })
    .check();
  await build.getByRole('button', { name: '+ Add a total' }).click();
  await build.getByRole('combobox', { name: 'Total 2: what' }).selectOption('sum');
  await build.getByRole('combobox', { name: 'Add a filter' }).selectOption({ label: 'film.rating' });
  await build.getByRole('combobox', { name: 'Filter 1: value' }).selectOption('optional');
  await build.getByRole('combobox', { name: 'Add a sort' }).selectOption({ label: 'count' });
  await build.getByRole('combobox', { name: 'Sort 1: direction' }).selectOption('desc');
  await expect(page.getByLabel('SQL')).toContainText('SUM(rental.amount) AS sum_amount');
  // left empty, the optional rating filters nothing
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page.locator('.resbar').first()).toContainText('200 OK');
  await expect(page.locator('#run-results-panel')).toContainText('sum_amount');
  await page.getByRole('button', { name: 'Save as API' }).click();
  const form = page.getByRole('form', { name: 'New API' });
  await expect(form.getByLabel('query_parameters')).toHaveValue(/"required": false/);
  await form.getByLabel('Filename').fill('e2e_rentals_by_category');
  await form.getByLabel('Author').fill('e2e');
  await form.getByLabel('Description').fill('Rentals and takings per category');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveURL(/\/console\/queries\/e2e_rentals_by_category$/);
  type Row = { category: string; count: number; sum_amount: number };
  const all = (await (await api(page, 'GET', '/q/e2e_rentals_by_category')).json()) as Row[];
  const pg = (await (await api(page, 'GET', '/q/e2e_rentals_by_category?rating=PG')).json()) as Row[];
  expect(all.length).toBeGreaterThan(1);
  expect(all.map((r) => r.count)).toEqual([...all.map((r) => r.count)].sort((a, b) => b - a));
  const total = (rows: Row[]) => rows.reduce((n, r) => n + r.count, 0);
  expect(total(pg)).toBeGreaterThan(0);
  expect(total(pg)).toBeLessThan(total(all));
  // off its page first: the page still reads its metrics, and would get 404s once it's gone
  await openInSection(page, '/designer', 'API', /API Designer/);
  await api(page, 'DELETE', '/api/v1/queries/e2e_rentals_by_category');
});

test('Home updates live when a query runs elsewhere', async ({ page }) => {
  await open(page, '/', 'Home');
  await expect(page.locator('#home-requests-panel')).toBeVisible();
  await page.request.get('/q/example_monthly_revenue', { headers: { 'X-API-Key': ADMIN_KEY } });
  await expect(page.locator('#home-requests-panel tbody tr').first()).toContainText(
    'example_monthly_revenue',
    {
      timeout: 10_000,
    },
  );
  await page
    .locator('#home-requests-panel')
    .getByRole('link', { name: 'example_monthly_revenue' })
    .first()
    .click();
  await expect(page.locator('#query-detail button[data-subtab="history"]')).toHaveClass(/on/);
});

test('Caching: a cached response is listed, viewable and evictable', async ({ page }) => {
  const query = await (await api(page, 'GET', '/api/v1/queries/example_top_films')).json();
  const patched = await api(
    page,
    'PATCH',
    `/api/v1/queries/example_top_films/versions/${query.published_version}`,
    {
      cache_ttl: 300,
    },
  );
  expect(patched.status()).toBe(200);
  expect(
    (await page.request.get('/q/example_top_films', { headers: { 'X-API-Key': ADMIN_KEY } })).status(),
  ).toBe(200);
  await openInSection(page, '/caching', 'Data', /Caching/);
  const entries = page.locator('#cache-entries-panel');
  await expect(entries).toContainText('1 live entry right now.');
  await entries.getByRole('button', { name: 'example_top_films' }).click();
  await expect(page.locator('#drawer')).toContainText('200 OK');
  await page.keyboard.press('Escape');
  await entries.getByRole('button', { name: 'Delete' }).click();
  await expect(entries).toContainText('0 live entries right now.');
});

test("API Catalog: a row's Details opens its flow in a popup", async ({ page }) => {
  await openInSection(page, '/catalog', 'API', /API Catalog/);
  const row = page.locator('.cat-table tbody tr', {
    has: page.getByRole('link', { name: 'example_top_films' }),
  });
  await row.getByRole('button', { name: 'Details of example_top_films' }).click();
  const popup = page.getByRole('dialog', { name: 'example_top_films' });
  await expect(popup.getByRole('group', { name: 'Everything example_top_films touches' })).toBeVisible();
  await expect(popup.getByRole('region', { name: 'Tables' })).toContainText('rental');
  await expect(popup.locator('.flow-lines path').first()).toBeAttached();
  // the room goes to the board: the popup fills the window, and the board runs to near its foot
  const screen = page.viewportSize()!;
  const box = (await popup.boundingBox())!;
  const board = (await popup.locator('.fg-canvas').boundingBox())!;
  expect(box.width).toBeGreaterThan(screen.width - 40);
  expect(box.height).toBeGreaterThan(screen.height - 40);
  expect(board.y + board.height).toBeGreaterThan(box.y + box.height - 40);
  await expect(popup.getByRole('button', { name: /Live/ })).toBeVisible(); // in the board's toolbar
  await page.keyboard.press('Escape');
  await expect(popup).toBeHidden();
});

test('API Catalog: Filters narrow the table, kept in the URL', async ({ page }) => {
  await openInSection(page, '/catalog', 'API', /API Catalog/);
  const rows = page.locator('.cat-table tbody tr');
  await expect(rows.first()).toBeVisible();
  const all = await rows.count();
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const panel = page.getByRole('dialog', { name: 'Filters' });
  // the panel holds its selects, inside the window
  const screen = page.viewportSize()!;
  const box = (await panel.boundingBox())!;
  const select = (await panel.getByLabel('Collection', { exact: true }).boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(screen.width);
  expect(select.x + select.width).toBeLessThanOrEqual(box.x + box.width);
  await panel.getByLabel('Collection', { exact: true }).selectOption('examples-reporting');
  await expect(page).toHaveURL(/[?&]collection=examples-reporting/);
  const chips = page.getByRole('list', { name: 'Filters set' });
  await expect(chips).toContainText('Collection: examples-reporting');
  await expect(rows.filter({ has: page.getByRole('link', { name: 'example_top_films' }) })).toHaveCount(1);
  expect(await rows.count()).toBeLessThan(all);
  // a reload keeps them
  await page.reload();
  await expect(chips).toContainText('Collection: examples-reporting');
  await chips.getByRole('button', { name: 'Remove Collection: examples-reporting' }).click();
  await expect(rows).toHaveCount(all);
  await expect(page).not.toHaveURL(/collection=/);
});

test('MCP server: a tool opened to its arguments, and the tools one key gets', async ({ page }) => {
  await open(page, '/mcp?tab=tools', 'MCP server');
  const strip = page.locator('dl.mcp-strip');
  await expect(strip.locator('.mcp-url')).toHaveText(/^http:\/\/.+:\d+\/mcp\/$/);
  await expect(strip).toContainText('up to 200 rows');
  const rows = page.locator('#mcp-tools tbody tr');
  await expect(rows.first()).toBeVisible();
  const all = await rows.count();
  await page.getByRole('button', { name: /example_film_lookup/ }).click();
  const args = page.getByRole('region', { name: 'Arguments of example_film_lookup' });
  await expect(args.getByRole('row', { name: /film_id/ })).toContainText('required');
  await expect(page.getByRole('region', { name: 'Result of example_film_lookup' })).toContainText(
    'Open in API Repository',
  );
  await page.getByLabel('See as').selectOption('key:example-partner');
  await expect(page).toHaveURL(/as=key%3Aexample-partner|as=key:example-partner/);
  await expect(page.getByText(/What tools\/list returns to an agent using key/)).toBeVisible();
  await expect(page.getByRole('button', { name: /example_film_lookup/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /example_kpi_overdue/ })).toHaveCount(0);
  expect(await rows.count()).toBeLessThan(all);
});

test('Access map: the table drill-down and View in Access map', async ({ page }) => {
  await openInSection(page, '/access-map', 'Access', /Access map/);
  await page.getByLabel('Connection', { exact: true }).selectOption('examples');
  await page.getByLabel('Table').selectOption('rental');
  await expect(page.locator('#accessmap-body tbody tr').first()).toBeVisible();
  const touching = await page.locator('#accessmap-body tbody tr').count();
  expect(touching).toBeGreaterThan(0);
  await page.getByLabel('Connection', { exact: true }).selectOption('');
  await page.goto('/console/queries/example_top_films');
  await page.locator('#query-detail button[data-subtab="access"]').click();
  await page.getByRole('button', { name: 'View in Access map' }).click();
  await expect(page.getByPlaceholder('Filter by query or key…')).toHaveValue('example_top_films');
  await expect(page.locator('#accessmap-body tbody tr')).toHaveCount(1);
});

test('a collection: rename it and its grants follow', async ({ page }) => {
  await openInSection(page, '/queries/example_kpi_overdue', 'API', /API Repository/);
  await page.getByRole('button', { name: 'Collection actions' }).click();
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  const drawer = page.locator('#drawer');
  await drawer.getByLabel('New name').fill('e2e-dashboard');
  await drawer.getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByText('Renamed examples-dashboard → e2e-dashboard')).toBeVisible();
  const role = await (await api(page, 'GET', '/api/v1/roles/example-dashboard')).json();
  expect(role.collections).toEqual(['e2e-dashboard']);
  await api(page, 'PATCH', '/api/v1/collections/e2e-dashboard', { name: 'examples-dashboard' });
});

test('a collection: create it from a query, granted to a key at once', async ({ page }) => {
  const before = await (await api(page, 'GET', '/api/v1/api-keys/example-partner')).json();
  try {
    await openInSection(page, '/queries/new/collection', 'API', /API Repository/);
    const form = page.getByRole('form', { name: 'New collection' });
    await form.getByLabel('Name').fill('e2e-ops');
    await form.getByRole('searchbox', { name: 'Filter queries' }).fill('overdue');
    await form.getByRole('checkbox', { name: 'example_kpi_overdue', exact: true }).check();
    await form.getByRole('checkbox', { name: 'Grant key example-partner' }).check();
    await expect(page.locator('#newcollection-summary')).toContainText('key example-partner');
    await form.getByRole('button', { name: 'Create collection' }).click();
    await expect(page.getByText('Created e2e-ops with 1 query, granted to 1 key or role')).toBeVisible();
    await expect(page).toHaveURL(/\/queries\/example_kpi_overdue$/);
    const key = await (await api(page, 'GET', '/api/v1/api-keys/example-partner')).json();
    expect([...key.collections].sort()).toEqual([...before.collections, 'e2e-ops'].sort());
    const query = await (await api(page, 'GET', '/api/v1/queries/example_kpi_overdue')).json();
    expect(query.collection).toBe('e2e-ops');
  } finally {
    await api(page, 'PATCH', '/api/v1/queries/example_kpi_overdue', { collection: 'examples-dashboard' });
    await api(page, 'PATCH', '/api/v1/api-keys/example-partner', { collections: before.collections });
  }
});

test('a collection: import a bundle - the preview, then the queries', async ({ page }) => {
  const bundle = {
    format: 'queryapigate-collection',
    format_version: 2,
    collection: 'e2e-imported',
    queries: [
      {
        name: 'e2e_film_count',
        sql: 'SELECT COUNT(*) AS films FROM film',
        description: 'How many films',
        connection_name: 'examples',
      },
      // exists already, in examples-dashboard: left alone by default
      {
        name: 'example_kpi_overdue',
        sql: 'SELECT 1 AS x',
        description: 'Not this one',
        connection_name: 'examples',
      },
    ],
  };
  await openInSection(page, '/queries/example_kpi_overdue', 'API', /API Repository/);
  await page.getByRole('button', { name: 'Import collection' }).click();
  const form = page.getByRole('form', { name: 'Import collection' });
  await form.getByLabel('Bundle file').setInputFiles({
    name: 'e2e-imported.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(bundle)),
  });
  const preview = form.getByRole('region', { name: 'What the import would do' });
  await expect(preview).toContainText('1 new query · 0 new versions · 1 skipped');
  await expect(preview.getByRole('row', { name: /example_kpi_overdue/ })).toContainText(
    'Skipped - exists (in examples-dashboard)',
  );
  await form.getByRole('button', { name: 'Import 1 query' }).click();
  await expect(page.getByText('Imported into e2e-imported: 1 new query')).toBeVisible();
  await expect(page).toHaveURL(/\/console\/queries\/e2e_film_count$/);
  const run = await api(page, 'GET', '/q/e2e_film_count');
  expect(run.status()).toBe(200);
  const kept = await (await api(page, 'GET', '/api/v1/queries/example_kpi_overdue')).json();
  expect(kept.versions).toHaveLength(1); // left as it was
  await api(page, 'DELETE', '/api/v1/queries/e2e_film_count');
});

test("a query's History: keep its runs' parameter values, then see them", async ({ page }) => {
  await openInSection(page, '/queries/example_film_search', 'API', /API Repository/);
  await page.locator('#query-detail button[data-subtab="history"]').click();
  const keep = page.getByLabel(/Keep each run’s parameter values/);
  await expect(keep).not.toBeChecked(); // off by default
  await keep.click();
  await expect(keep).toBeChecked();
  const run = await page.request.get('/q/example_film_search?text=space%20story', {
    headers: { 'X-API-Key': ADMIN_KEY },
  });
  expect(run.status()).toBe(200);
  await page.reload();
  await page.locator('#query-detail button[data-subtab="history"]').click();
  await expect(page.locator('td.history-params').first()).toHaveText('text="space story"');
  await page.getByLabel(/Keep each run’s parameter values/).click(); // back off, as it was
  await expect(page.getByLabel(/Keep each run’s parameter values/)).not.toBeChecked();
});

test('a query with steps: saved through the API, shown read-only, run with a JSON body, its steps in history', async ({
  page,
}) => {
  const created = await api(page, 'POST', '/api/v1/queries', {
    name: 'e2e_film_and_labels',
    description: 'A film, then each label with its id',
    connection_name: 'examples',
    publish: true,
    steps: [
      { name: 'film', sql: 'SELECT film_id AS id, title FROM film WHERE film_id = :film_id', returns: 'one' },
      {
        name: 'labels',
        sql: 'SELECT :film.id AS film_id, :label.text AS label',
        for_each: 'labels',
        as: 'label',
      },
    ],
    parameters: {
      film_id: 'int',
      labels: { type: 'list', min_items: 0, max_items: 5, items: { text: { type: 'str' } } },
    },
  });
  expect(created.status()).toBe(201);
  await open(page, '/queries/e2e_film_and_labels', 'API');
  await page.getByRole('tab', { name: 'SQL', exact: true }).click();
  await page
    .getByRole('tablist', { name: 'SQL sections' })
    .getByRole('tab', { name: 'Query', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: 'Steps 2' })).toBeVisible();
  await expect(page.getByText('for each label in labels')).toBeVisible();
  await expect(page.getByRole('link', { name: ':film.id ← step film' })).toBeVisible();
  await page
    .getByRole('tablist', { name: 'SQL sections' })
    .getByRole('tab', { name: 'Query flow', exact: true })
    .click();
  const steps = page.getByRole('region', { name: 'Steps, in one transaction' });
  await expect(steps.getByRole('listitem', { name: 'Step 1: film' })).toContainText('film_id = :film_id');
  await expect(steps.getByRole('listitem', { name: 'Step 2: labels' })).toContainText(':film.id');
  await expect(page.locator('.wf-loop')).toHaveCount(1); // the film's id, taken by the second step

  await page.getByRole('tab', { name: 'Run', exact: true }).click();
  await page.getByLabel('film_id').fill('1');
  await page
    .getByRole('textbox', { name: 'labels', exact: true })
    .fill('[{"text": "classic"}, {"text": "family"}]');
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page.locator('.resbar').first()).toContainText('200 OK');
  await expect(page.getByRole('cell', { name: 'family', exact: true })).toBeVisible();

  // history is written in the background: once the run is there, the tab shows it
  await expect
    .poll(async () => {
      const res = await api(page, 'GET', '/api/v1/queries/e2e_film_and_labels/history');
      return ((await res.json()) as { items: { steps?: unknown[] }[] }).items[0]?.steps?.length;
    })
    .toBe(2);
  await page.reload();
  await page.locator('#query-detail button[data-subtab="history"]').click();
  await expect(page.getByText('2 steps').first()).toBeVisible();
  await openInSection(page, '/designer', 'API', /API Designer/);
  await api(page, 'DELETE', '/api/v1/queries/e2e_film_and_labels');
});
