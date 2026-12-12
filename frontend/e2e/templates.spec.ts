import { api, expect, openInSection, test } from './fixtures';

// API templates against a real server: the SQL a template builds must save, publish and answer on a real database -
// the example connection's SQLite file.

async function useTemplate(
  page: import('@playwright/test').Page,
  template: string,
  table: string,
  name: string,
  choose?: () => Promise<void>,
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
  await expect(page).toHaveURL(new RegExp(`/console/queries/${name}$`));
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
