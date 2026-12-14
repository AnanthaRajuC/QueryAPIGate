import { api, expect, openInSection, test } from './fixtures';

// Workspaces (ADR 0023) end to end: a second workspace with its own connection, the switcher sending every screen
// there - and only there - and back again.

test('a second workspace: switch to it, see only its own, switch back', async ({ page }) => {
  const examples = await (await api(page, 'GET', '/api/v1/connections/examples')).json();
  expect((await api(page, 'POST', '/api/v1/workspaces', { name: 'e2e-team' })).status()).toBe(201);
  try {
    const created = await api(page, 'POST', '/w/e2e-team/api/v1/connections', {
      name: 'team-only',
      db: 'sqlite',
      database: examples.database,
      active: true,
    });
    expect(created.status()).toBe(201);

    await openInSection(page, '/connections', 'Data', /Connections/);
    const table = page.locator('#connections-table');
    await expect(table.locator('tr[data-name="examples"]')).toBeVisible();
    await page.locator('#workspace').selectOption('e2e-team');
    await openInSection(page, '/connections', 'Data', /Connections/);
    await expect(table.locator('tr[data-name="team-only"]')).toBeVisible();
    await expect(table.locator('tr[data-name="examples"]')).toHaveCount(0); // default's - not here

    await page.locator('#workspace').selectOption('default');
    await openInSection(page, '/connections', 'Data', /Connections/);
    await expect(table.locator('tr[data-name="examples"]')).toBeVisible();
    await expect(table.locator('tr[data-name="team-only"]')).toHaveCount(0);
  } finally {
    await api(page, 'DELETE', '/w/e2e-team/api/v1/connections/team-only', { reason: 'end-to-end test' });
    await api(page, 'DELETE', '/api/v1/workspaces/e2e-team');
  }
});

test('New workspace: a team with its own owner, opened once created', async ({ page }) => {
  expect((await api(page, 'POST', '/api/v1/administrators', { name: 'e2e-lead', role: null })).status()).toBe(
    201,
  );
  try {
    await openInSection(page, '/workspaces', 'Access', /Workspaces/);
    await page.locator('#new-workspace').click();
    await expect(page).toHaveURL(/\/console\/workspaces\/new$/);
    const form = page.getByRole('form', { name: 'New workspace' });
    await form.getByLabel('Name').fill('e2e-crm');
    await form.getByLabel('Description').fill('CRM team');
    await form.getByRole('tab', { name: /^Members/ }).click();
    await form.getByLabel('Role of e2e-lead').selectOption('owner');
    await form.getByRole('tab', { name: 'Then' }).click();
    await form.getByRole('radio', { name: /^Open it/ }).check();
    await expect(page.locator('#newworkspace-summary')).toContainText('Memberse2e-lead (Owner)');
    await form.getByRole('button', { name: 'Create workspace' }).click();
    // the tab moved into it
    await expect(page.locator('#workspace')).toHaveValue('e2e-crm');
    const members = await (await api(page, 'GET', '/api/v1/workspaces/e2e-crm/members')).json();
    expect(members.items).toEqual([expect.objectContaining({ admin: 'e2e-lead', role: 'owner' })]);
    await page.locator('#workspace').selectOption('default');
  } finally {
    await api(page, 'DELETE', '/api/v1/workspaces/e2e-crm/members/e2e-lead');
    await api(page, 'DELETE', '/api/v1/workspaces/e2e-crm');
    await api(page, 'DELETE', '/api/v1/administrators/e2e-lead');
  }
});
