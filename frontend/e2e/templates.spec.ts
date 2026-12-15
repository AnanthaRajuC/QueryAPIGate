import { api, expect, openInSection, test } from './fixtures';

// API templates against a real server: the SQL a template builds must save, publish and answer on a real database -
// the example connection's SQLite file.

/** Show one of the template's choices: they are tabs, one shown at a time. */
async function tab(page: import('@playwright/test').Page, title: string) {
  await page.getByRole('tab', { name: new RegExp(`^${title}`) }).click();
}

async function useTemplate(
  page: import('@playwright/test').Page,
  template: string,
  table: string,
  name: string,
  choose?: () => Promise<void>,
  then: 'api' | 'webhook' = 'api',
) {
  await openInSection(page, '/templates', 'API', /Templates/);
  await page.getByRole('link', { name: `Use template: ${template}` }).click();
  await page.locator('#tp-connection').selectOption('examples');
  await page.locator('#tp-table').selectOption(table);
  await choose?.();
  await page.getByRole('button', { name: 'Open in New API →' }).click();
  const form = page.getByRole('form', { name: 'New API' });
  await expect(form.getByLabel('Filename')).toHaveValue(name);
  await form.getByLabel('Author').fill('e2e');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  if (then === 'api') await expect(page).toHaveURL(new RegExp(`/console/queries/${name}$`));
}

test('a paginated list from a template pages with a cursor', async ({ page }) => {
  await useTemplate(page, 'Paginated list', 'film', 'film_list');
  const first = await api(page, 'GET', '/q/film_list?page_size=5');
  expect(first.status()).toBe(200);
  const cursor = first.headers()['x-next-cursor'];
  expect(cursor).toBeTruthy();
  const next = await api(page, 'GET', `/q/film_list?page_size=5&cursor=${encodeURIComponent(cursor!)}`);
  expect(next.status()).toBe(200);
  const ids = async (r: typeof first) =>
    ((await r.json()) as { film_id: number }[]).map((row) => row.film_id);
  expect(Math.min(...(await ids(next)))).toBeGreaterThan(Math.max(...(await ids(first))));
});

test('a time series from a template counts rows per day between two dates', async ({ page }) => {
  await useTemplate(page, 'Time series', 'rental', 'rental_per_day', async () => {
    await tab(page, 'Per day of');
    await page.getByRole('combobox', { name: 'Per day of' }).selectOption('rental_date');
  });
  const res = await api(page, 'GET', '/q/rental_per_day?date_from=2000-01-01&date_to=2100-01-01');
  expect(res.status()).toBe(200);
  const rows = (await res.json()) as { day: string; value: number }[];
  expect(rows.length).toBeGreaterThan(0);
  expect(rows[0]!.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(rows[0]!.value).toBeGreaterThan(0);
});

test('a search joined to its related tables filters on a joined column and pages by cursor', async ({
  page,
}) => {
  await useTemplate(page, 'Search with optional filters', 'rental', 'rental_search', async () => {
    const add = page.getByRole('combobox', { name: 'Add a related table' });
    await add.selectOption({ label: 'film · by rental.film_id' });
    await add.selectOption({ label: 'customer · by rental.customer_id' });
    await tab(page, 'What a caller may filter on');
    const filters = page.getByRole('group', { name: 'Filters' });
    await filters.getByRole('checkbox', { name: 'rental.film_id' }).uncheck();
    await filters.getByRole('checkbox', { name: 'rental.customer_id' }).uncheck();
    await filters.getByRole('checkbox', { name: 'film.category' }).check();
    await expect(page.getByLabel('SQL')).toContainText('JOIN film ON film.film_id = rental.film_id');
  });
  const first = await api(page, 'GET', '/q/rental_search?category=Comedy&page_size=20');
  expect(first.status()).toBe(200);
  type Row = { rental_id: number; rental_date: string; title: string; category: string; first_name: string };
  const rows = (await first.json()) as Row[];
  expect(rows.length).toBe(20);
  expect(new Set(rows.map((r) => r.category))).toEqual(new Set(['Comedy']));
  expect(rows.every((r) => r.title && r.first_name)).toBe(true);
  const cursor = first.headers()['x-next-cursor']!;
  const next = (await (
    await api(
      page,
      'GET',
      `/q/rental_search?category=Comedy&page_size=20&cursor=${encodeURIComponent(cursor)}`,
    )
  ).json()) as Row[];
  // newest first: the next page starts where this one ended
  expect(next[0]!.rental_date <= rows[rows.length - 1]!.rental_date).toBe(true);
  expect(next.some((r) => rows.some((s) => s.rental_id === r.rental_id))).toBe(false);
});

test('a partner feed masks a joined table’s personal columns', async ({ page }) => {
  await useTemplate(page, 'Partner feed', 'rental', 'rental_partner_feed', async () => {
    await page
      .getByRole('combobox', { name: 'Add a related table' })
      .selectOption({ label: 'customer · by rental.customer_id' });
    await tab(page, 'Masked for the partner');
    await expect(
      page.getByRole('group', { name: 'Masked columns' }).getByRole('checkbox', { name: 'customer.email' }),
    ).toBeChecked();
  });
  const res = await api(page, 'GET', '/q/rental_partner_feed?page_size=5');
  expect(res.status()).toBe(200);
  const rows = (await res.json()) as { email: string; first_name: string; country: string }[];
  expect(rows.length).toBe(5);
  expect(rows.every((r) => r.email.includes('***'))).toBe(true);
  expect(rows.every((r) => r.country && !r.country.includes('***'))).toBe(true);
});

test('an event feed answers what came after the largest id seen, oldest first', async ({ page }) => {
  await useTemplate(page, 'Event feed', 'payment', 'payment_feed');
  type Row = { payment_id: number };
  const first = (await (await api(page, 'GET', '/q/payment_feed?page_size=5')).json()) as Row[];
  expect(first.map((r) => r.payment_id)).toEqual([...first.map((r) => r.payment_id)].sort((a, b) => a - b));
  expect(first).toHaveLength(5);
  const last = first[first.length - 1]!.payment_id;
  const next = (await (await api(page, 'GET', `/q/payment_feed?after=${last}&page_size=5`)).json()) as Row[];
  expect(next[0]!.payment_id).toBeGreaterThan(last);
});

test('event counts per hour, by a kind, on the real dates', async ({ page }) => {
  await useTemplate(page, 'Event counts', 'rental', 'rental_per_hour', async () => {
    await tab(page, 'Per');
    await page.getByRole('radio', { name: 'Hour' }).click();
    await tab(page, 'Of each kind');
    await page.getByRole('combobox', { name: 'Of each kind' }).selectOption('film_id');
  });
  const res = await api(page, 'GET', '/q/rental_per_hour?date_from=2000-01-01&date_to=2100-01-01');
  expect(res.status()).toBe(200);
  const rows = (await res.json()) as { hour: string; film_id: number; events: number }[];
  expect(rows.length).toBeGreaterThan(0);
  expect(rows[0]!.hour).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:00$/);
  expect(rows.every((r) => r.film_id && r.events > 0)).toBe(true);
});

test("latest per entity keeps each customer's newest rental", async ({ page }) => {
  await useTemplate(page, 'Latest per entity', 'rental', 'rental_latest', async () => {
    await tab(page, 'Whose event it is');
    await page.getByRole('combobox', { name: 'Whose event it is' }).selectOption('customer_id');
    await tab(page, 'Newest by');
    await page.getByRole('combobox', { name: 'Newest by' }).selectOption('rental_date');
  });
  type Row = { rental_id: number; customer_id: number; rental_date: string };
  const all = (await (await api(page, 'GET', '/q/rental_latest')).json()) as Row[];
  const customers = all.map((r) => r.customer_id);
  expect(new Set(customers).size).toBe(customers.length);
  const one = all[0]!;
  const theirs = (await (
    await api(page, 'GET', `/q/rental_latest?customer_id=${one.customer_id}`)
  ).json()) as Row[];
  expect(theirs).toEqual([one]);
});

test('an async report, once saved, opens New webhook for its job.finished events', async ({ page }) => {
  await useTemplate(
    page,
    'Async report',
    'payment',
    'payment_report',
    async () => {
      await tab(page, 'Of each kind');
      await page.getByRole('combobox', { name: 'Of each kind' }).selectOption('staff_id');
      await expect(page.getByRole('complementary', { name: 'What it makes' })).toContainText(
        'QUERYAPIGATE_JOBS',
      );
    },
    'webhook',
  );
  const hook = page.getByRole('form', { name: 'New webhook' });
  await expect(hook.getByLabel('Name')).toHaveValue('payment_report-finished');
  await expect(hook.getByRole('checkbox', { name: /job\.finished/ })).toBeChecked();
  await expect(page.locator('#newwebhook-summary')).toContainText('query payment_report');
  // the API itself answers synchronously too
  const res = await api(page, 'GET', '/q/payment_report?date_from=2000-01-01&date_to=2100-01-01');
  expect(res.status()).toBe(200);
  const rows = (await res.json()) as { staff_id: number; value: number }[];
  expect(rows.length).toBeGreaterThan(0);
  await hook.getByRole('link', { name: 'Cancel' }).click();
  await expect(page).toHaveURL(/\/console\/queries\/payment_report$/);
});

test('a record and its children: a store and its staff in one call, linked by the new id', async ({
  page,
}) => {
  await useTemplate(page, 'A record and its children', 'store', 'store_with_staff', async () => {
    await tab(page, 'Its children');
    await expect(page.getByRole('combobox', { name: 'Child table' })).toHaveValue('staff.store_id');
    await expect(page.getByRole('list', { name: 'Steps' })).toContainText('last_insert_rowid()');
  });
  const res = await api(page, 'POST', '/q/store_with_staff', {
    params: {
      city: 'Lisbon',
      country: 'Portugal',
      staff: [
        { first_name: 'Ana', last_name: 'Silva' },
        { first_name: 'Rui', last_name: 'Costa' },
      ],
    },
  });
  expect(res.status()).toBe(200);
  const [store] = (await res.json()) as { store_id: number }[];
  expect(store!.store_id).toBeGreaterThan(0);
  // Query flow: each value to its column, the new id from the first step to the second
  await page.goto('/console/queries/store_with_staff');
  await page.getByRole('tab', { name: 'SQL', exact: true }).click();
  const steps = page.getByRole('region', { name: 'Steps, in one transaction' });
  await expect(steps.getByRole('listitem', { name: 'Step 3: staff_rows' })).toContainText(':store.store_id');
  await expect(page.getByRole('region', { name: 'The call sends' })).toContainText('0 to 1000 items');
  await expect(page.getByRole('region', { name: 'The call gets back' })).toContainText('store_id');
  await expect(page.locator('.wf-loop')).toHaveCount(1);
  // a missing field refuses the call before anything is written
  const bad = await api(page, 'POST', '/q/store_with_staff', {
    params: { city: 'Porto', country: 'Portugal', staff: [{ first_name: 'Eva' }] },
  });
  expect(bad.status()).toBe(400);
});

test('a bulk insert adds every row of a list in one call', async ({ page }) => {
  await useTemplate(page, 'Bulk insert', 'category', 'category_bulk_insert');
  const res = await api(page, 'POST', '/q/category_bulk_insert', {
    params: { rows: [{ name: 'Documentary' }, { name: 'Musical' }, { name: 'Western' }] },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual([]);
});
