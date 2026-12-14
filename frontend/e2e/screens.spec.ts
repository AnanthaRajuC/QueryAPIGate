import { expect, open, openInSection, test } from './fixtures';

// Every screen, reached through the sidebar as a person would: it renders, its data loads, and nothing fails.

const SCREENS: [string, string, string, string?][] = [
  // sidebar label, heading, something only that screen's data shows - and, for a section's screen, its tab
  ['Home', 'Home', 'Recent API requests'],
  ['Integrations', 'Integrations', 'examples'],
  ['Data', 'Data', 'examples', 'Connections'],
  ['Data', 'Data', 'Saved queries with cache_ttl set', 'Caching'],
  ['API', 'API', 'examples-dashboard', 'API Repository'],
  ['API', 'API', 'Recent Queries', 'API Designer'],
  ['Access', 'Access', 'example-partner', 'API keys'],
  ['Access', 'Access', 'example-partner', 'Roles'],
  ['Delivery', 'Delivery', 'No exports yet', 'Exports'],
  ['Delivery', 'Delivery', 'No destinations yet', 'Destinations'],
  ['Access', 'Access', 'API KEYS', 'Access map'],
  ['Access', 'Access', 'example-owner', 'Administrators'], // the example workspace's members
  ['Observability', 'Observability', 'What needs attention now', 'Alerts'],
  ['Observability', 'Observability', 'Latency by hour', 'Metrics'],
  ['Observability', 'Observability', 'load_examples', 'Audit log'],
  ['Settings', 'Settings', 'QUERYAPIGATE_HOME'],
  ['Help', 'Help', 'Quick reference'],
];

test('every sidebar screen renders its data', async ({ page, allowStatus }) => {
  allowStatus(404); // Help reads docs from GitHub at this version's tag, falling back to main
  await open(page, '/', 'Home');
  for (const [label, heading, marker, tab] of SCREENS) {
    if (label === 'Help') {
      // Help is in the Help and docs menu, with the API docs and OpenAPI links
      await page.getByRole('button', { name: 'Help and docs' }).click();
      await page.getByRole('menuitem', { name: 'Help' }).click();
    } else
      await page.locator('#tabs, .side-foot').getByRole('tab', { name: label, exact: false }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
    if (tab) {
      const link = page.getByRole('navigation', { name: heading }).getByRole('link', { name: tab });
      await link.click();
      await expect(link).toHaveAttribute('aria-current', 'page');
    }
    await expect(
      page.locator('main section').getByText(marker, { exact: false }).locator('visible=true').first(),
    ).toBeVisible();
  }
});

test('the breadcrumb, Ctrl+K search and sidebar collapse work', async ({ page }) => {
  await openInSection(page, '/api-keys', 'Access', /API keys/);
  await expect(page.locator('#crumb-page')).toHaveText('API keys');
  await page.keyboard.press('Control+k');
  await page.keyboard.type('example_top');
  // the first result is the query, once the list has loaded - Enter before then picks whatever was first
  await expect(page.locator('#pal-list .pal-item.on .nm')).toHaveText('example_top_films');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/console\/queries\/example_top_films$/);
  await page.keyboard.press('Control+b');
  await expect(page.locator('body')).toHaveClass(/side-collapsed|collapsed/);
  await page.keyboard.press('Control+b');
});

test("a query's SQL tab lays out its Query flow, and lights the way of a result column", async ({ page }) => {
  // the server's own analysis (sqlflow.describe_flow) of a real example, drawn: the Flow board's boxes once took
  // the diagram's class names, and its tables piled up on one another
  await open(page, '/queries/example_top_films', 'API');
  await page.locator('[data-subtab="sql"]').click();
  await page.locator('#sql-tab-flow').click();
  const panel = page.locator('#sql-flow');
  const box = (id: string) => panel.locator(`[data-qf="${id}"]`);
  await expect(box('t:film')).toContainText('category'); // a column it is read for
  await expect(box('j:0')).toContainText('rental ⋈ film');
  await expect(box('p:category')).toContainText('f.category = :category');
  await expect(box('o:3')).toContainText('= COUNT(*)');
  const rental = (await box('t:rental').boundingBox())!;
  const film = (await box('t:film').boundingBox())!;
  const join = (await box('j:0').boundingBox())!;
  const query = (await box('q').boundingBox())!;
  const title = (await box('o:0').boundingBox())!;
  expect(film.y).toBeGreaterThanOrEqual(rental.y + rental.height); // stacked, not piled
  expect(join.x).toBeGreaterThan(film.x + film.width);
  expect(query.x).toBeGreaterThan(join.x + join.width);
  expect(title.x).toBeGreaterThan(query.x + query.width);
  await expect(panel.locator('.qf-line')).toHaveCount(10); // 2 tables into the join, it and 2 parameters into the query, 5 out
  // pointing at a result column lights the table column it comes from, and dims what doesn't feed it
  await box('o:0').hover();
  await expect(box('t:film')).toHaveClass(/\bon\b/);
  await expect(box('t:film').getByText('title', { exact: true })).toHaveClass(/\bon\b/);
  await expect(box('t:rental')).toHaveClass(/\bdim\b/);
  await expect(panel.locator('.qf-line.on')).toHaveCount(3); // film > join > query > title
});

test('a larger font size scales the page and still fits the window', async ({ page }) => {
  await open(page, '/', 'Home');
  await page.locator('header.top').getByRole('button', { name: 'Large text' }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveCSS('zoom', '1.15');
  // zoom scales viewport units too; the sidebar must still end at the window's bottom edge, not below it
  const side = (await page.locator('aside.side').boundingBox())!;
  expect(Math.round(side.y + side.height)).toBe(page.viewportSize()!.height);
  await page.evaluate(() => localStorage.removeItem('queryapigate-ui-prefs'));
});

test('dark theme and compact density apply at once and survive a reload', async ({ page }) => {
  await open(page, '/settings', 'Settings');
  await page.getByRole('tab', { name: 'Appearance' }).click();
  await page.getByRole('group', { name: 'Theme' }).getByRole('button', { name: 'Dark' }).click();
  await page.getByRole('group', { name: 'Table density' }).getByRole('button', { name: 'Compact' }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await expect(page.locator('body')).toHaveClass(/compact/);
  await page.evaluate(() => localStorage.removeItem('queryapigate-ui-prefs'));
});

test('the top right switch turns the page dark and back, in its actual colours', async ({ page }) => {
  // Colours, not just color-scheme: a CSS build that turns light-dark() into a prefers-color-scheme media query
  // keeps color-scheme correct while the page stays the operating system's colours.
  await page.emulateMedia({ colorScheme: 'light' });
  await open(page, '/', 'Home');
  const body = page.locator('body');
  await expect(body).toHaveCSS('background-color', 'rgb(245, 245, 243)');
  await page.getByRole('button', { name: 'Switch to dark mode' }).click();
  await expect(body).toHaveCSS('background-color', 'rgb(19, 20, 22)');
  await page.reload();
  await expect(body).toHaveCSS('background-color', 'rgb(19, 20, 22)');
  await page.getByRole('button', { name: 'Switch to light mode' }).click();
  await expect(body).toHaveCSS('background-color', 'rgb(245, 245, 243)');
  await page.evaluate(() => localStorage.removeItem('queryapigate-ui-prefs'));
});

test('/ui, where the admin UI used to be, opens the Console', async ({ page }) => {
  await page.goto('/ui');
  await expect(page).toHaveURL(/\/console\/$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Home' })).toBeVisible();
});

test('/docs renders under its own policy, and "Try it out" reaches this server', async ({ page }) => {
  // the pinned Swagger UI loads with its integrity hashes, and the CSP blocks nothing it needs (a violation is a
  // console error, which fails the test)
  const res = await page.goto('/docs');
  expect(res?.headers()['content-security-policy']).toContain('swagger-ui-dist@');
  await expect(page.locator('.swagger-ui .info .title')).toContainText('QueryAPIGate');
  const health = page.locator('.opblock-get').filter({ hasText: '/health' }).first();
  // With this many operations Swagger UI renders only those near the viewport: scroll until /health is one of them
  for (let i = 0; i < 60 && !(await health.count()); i++) await page.mouse.wheel(0, 600);
  await health.locator('.opblock-summary').click();
  await health.getByRole('button', { name: 'Try it out' }).click();
  await health.getByRole('button', { name: 'Execute' }).click();
  await expect(health.locator('.live-responses-table tbody .response-col_status').first()).toHaveText('200');
});
