import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { api, expect, openInSection, test } from './fixtures';

// Exports end to end (ADR 0004): a folder destination made and tested in the Console, an export of an example query
// defined and run there, and the Parquet file it wrote, on disk.

test('a destination, an export, a run - and the file it wrote', async ({ page }) => {
  const folder = mkdtempSync(join(tmpdir(), 'qag-e2e-drop-'));
  try {
    await openInSection(page, '/destinations', 'Delivery', /Destinations/);
    await page.locator('#new-destination').click();
    // New destination and New export are screens of their own
    let form = page.getByRole('form', { name: 'New destination' });
    await form.getByLabel('Name').fill('e2e-drop');
    await form.getByLabel('Writes under').fill(folder + '/');
    await form.getByRole('button', { name: 'Test' }).click();
    await expect(form.locator('.test-ok')).toContainText('_queryapigate_probe.csv');
    await form.getByRole('button', { name: 'Create' }).click();
    await expect(page.locator('#destinations-table tr[data-name="e2e-drop"]')).toContainText(folder);

    await openInSection(page, '/exports', 'Delivery', /Exports/);
    await page.locator('#new-export').click();
    form = page.getByRole('form', { name: 'New export' });
    await form.getByLabel('Name').fill('e2e-rentals');
    await form.getByLabel('Saved query').selectOption('example_rentals_since');
    await form.getByLabel('Destination').selectOption('e2e-drop');
    await form.getByLabel('File path').fill('rentals/{date}/rentals_{run}.parquet');
    await form.getByRole('button', { name: 'Create' }).click();
    const row = page.locator('#exports-table tr[data-name="e2e-rentals"]');
    await expect(row).toContainText('example_rentals_since');

    await row.getByRole('button', { name: 'Run now' }).click();
    await expect(page.getByText(/rows written to .*rentals_.*\.parquet/)).toBeVisible();
    const [day] = readdirSync(join(folder, 'rentals'));
    expect(readdirSync(join(folder, 'rentals', day!)).filter((f) => f.endsWith('.parquet'))).toHaveLength(1);

    await row.getByRole('button', { name: 'Runs' }).click();
    await expect(page.locator('#export-runs')).toContainText('success');
  } finally {
    await api(page, 'DELETE', '/api/v1/exports/e2e-rentals');
    await api(page, 'DELETE', '/api/v1/destinations/e2e-drop');
    rmSync(folder, { recursive: true, force: true });
  }
});
