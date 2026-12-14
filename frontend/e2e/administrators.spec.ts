import { ADMIN_KEY, api, expect, openInSection, test } from './fixtures';

// Named administrators (ADR 0003), end to end: an owner's shared key creates a developer in the Console, the developer
// signs in with the token shown once, and the Console then shows only what a developer may do.

test('a developer, created in the Console, signs in with their own token', async ({ page }) => {
  await openInSection(page, '/administrators', 'Access', /Administrators/);
  await page.locator('#new-administrator').click();
  // a screen of its own, its sections in tabs
  await expect(page).toHaveURL(/\/console\/administrators\/new$/);
  const form = page.getByRole('form', { name: 'New administrator' });
  await form.getByLabel('Name').fill('e2e-dev');
  await form.getByRole('tab', { name: /^Server-wide role/ }).click();
  await form.getByRole('radio', { name: /^Developer/ }).check();
  await form.getByRole('tab', { name: /^Data access/ }).click();
  await expect(form.getByRole('table', { name: 'Databases they can query' })).toContainText('examples');
  await expect(page.locator('#newadmin-summary')).toContainText('Server-wideDeveloper');
  await form.getByRole('button', { name: 'Create administrator' }).click();
  const created = page.getByRole('region', { name: 'Administrator created' });
  const secret = await created.locator('#k-secret').inputValue();
  expect(secret).toMatch(/^qagadm_/);
  await created.getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('#administrators-table tr[data-name="e2e-dev"]')).toContainText('Developer');

  try {
    // sign in as them, from the sidebar's account menu
    await page.getByRole('button', { name: /^Account:/ }).click();
    await page.locator('#key-change').click();
    await page.locator('#key').fill(secret);
    await page.locator('#save-key').click();
    await expect(page.locator('#key-state')).toHaveText('e2e-dev');
    await expect(page.getByRole('button', { name: 'Account: e2e-dev, Developer · this tab' })).toBeVisible();
    const nav = page.locator('#tabs');
    await expect(nav.getByRole('tab', { name: 'API', exact: true })).toBeVisible(); // the section holding API Repository
    // Access holds only the tabs a developer may open: not API keys
    await expect(
      page.getByRole('navigation', { name: 'Access' }).getByRole('link', { name: /API keys/ }),
    ).toHaveCount(0);
    await expect(page.locator('.side-foot').getByRole('tab', { name: 'Settings' })).toHaveCount(0);
    // their own account and tokens, not everyone's
    await expect(page.getByText('Your account and your admin tokens.')).toBeVisible();
    await expect(page.locator('#admin-tokens')).toContainText('first token');
    // the server agrees: a developer may not create API keys
    const refused = await api(page, 'POST', '/api/v1/api-keys', { name: 'nope' }, { 'X-API-Key': secret });
    expect(refused.status()).toBe(403);
    expect((await refused.json()).code).toBe('role_forbidden');
  } finally {
    await page.evaluate((key) => sessionStorage.setItem('queryapigate-key', key), ADMIN_KEY);
    await api(page, 'DELETE', '/api/v1/administrators/e2e-dev');
  }
});
