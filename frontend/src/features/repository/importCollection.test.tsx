import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, type Call } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

// Import collection: a bundle file, the dry run's preview - asked again when the choices change - and the import.

vi.mock('@/components/SqlEditor', () => ({
  SqlEditor: ({ value }: { value: string }) => <textarea aria-label="SQL" value={value} readOnly />,
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

const BUNDLE = {
  format: 'queryapigate-collection',
  format_version: 2,
  collection: 'field-reports',
  queries: [{ name: 'daily' }, { name: 'films' }],
};

type Body = { on_conflict: string; dry_run: boolean; collection: string | null };

/** What the server answers: daily is new (its connection isn't here), films exists in catalog. */
function answer(call: Call) {
  const body = call.body as Body;
  const films =
    body.on_conflict === 'skip' ? 'skipped' : body.on_conflict === 'new-version' ? 'conflict' : 'conflict';
  return {
    collection: body.collection ?? 'field-reports',
    on_conflict: body.on_conflict,
    dry_run: body.dry_run,
    queries: [
      {
        name: 'daily',
        outcome: 'created',
        current_collection: null,
        connection_name: 'field_db',
        description: 'Daily numbers',
        connection_missing: true,
      },
      {
        name: 'films',
        outcome: films,
        current_collection: 'catalog',
        connection_name: 'lite',
        description: null,
        connection_missing: false,
      },
    ],
    missing_connections: ['field_db'],
    gaining_access: { keys: [], roles: [] },
  };
}

async function openImport() {
  renderAt('/queries/films');
  await userEvent.click(await screen.findByRole('button', { name: 'Import collection' }));
  return screen.findByRole('form', { name: 'Import collection' });
}

const file = (content: string, name = 'field-reports.json') =>
  new File([content], name, { type: 'application/json' });

describe('Import collection', () => {
  it('previews the bundle, then imports it with the choice for existing queries', async () => {
    const { calls } = fakeBackend({ ...baseRoutes(), 'POST /api/v1/collections/import': answer });
    const form = await openImport();
    await userEvent.upload(within(form).getByLabelText('Bundle file'), file(JSON.stringify(BUNDLE)));
    expect(await within(form).findByLabelText('Into collection')).toHaveValue('field-reports');
    const preview = within(form).getByRole('region', { name: 'What the import would do' });
    // the default leaves existing queries alone: films is skipped, daily is new
    await waitFor(() => expect(preview).toHaveTextContent('1 new query · 0 new versions · 1 skipped'));
    expect(preview).toHaveTextContent('Not defined here: field_db.');
    expect(within(preview).getByRole('row', { name: /daily/ })).toHaveTextContent('field_db (not here)New');
    expect(within(preview).getByRole('row', { name: /films/ })).toHaveTextContent(
      'Skipped - exists (in catalog)',
    );
    const dry = calls.find((c) => c.path === '/api/v1/collections/import')!;
    expect(dry.body).toEqual({
      bundle: BUNDLE,
      on_conflict: 'skip',
      collection: 'field-reports',
      dry_run: true,
    });

    // stopping on an existing query blocks the import, and says why
    await userEvent.click(within(form).getByLabelText(/Stop the import/));
    await waitFor(() => expect(preview).toHaveTextContent('1 blocked'));
    expect(preview).toHaveTextContent('These already exist, so nothing would be imported.');
    expect(within(form).getByRole('button', { name: 'Import 1 query' })).toBeDisabled();

    await userEvent.click(within(form).getByLabelText(/Leave them as they are/));
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Import 1 query' })).toBeEnabled());
    await userEvent.click(within(form).getByRole('button', { name: 'Import 1 query' }));
    await waitFor(() =>
      expect(calls.some((c) => c.path === '/api/v1/collections/import' && !(c.body as Body).dry_run)).toBe(
        true,
      ),
    );
    expect(await screen.findByText('Imported into field-reports: 1 new query')).toBeInTheDocument();
  });

  it('says which imported queries have a plan to look at', async () => {
    const check = (query: string, findings: unknown[]) => ({
      query,
      version: 1,
      dialect: 'mysql',
      checked_at: '2026-12-04 10:00:00',
      rows: 10000,
      values: {},
      error: null,
      plan: null,
      findings,
    });
    fakeBackend({
      ...baseRoutes(),
      'POST /api/v1/collections/import': (call: Call) =>
        (call.body as Body).dry_run
          ? answer(call)
          : {
              ...answer(call),
              plan_checks: [
                check('daily', [
                  { kind: 'full_scan', table: 'facts', rows: 90000, message: 'reads facts whole' },
                ]),
              ],
              plan_checks_complete: false,
            },
    });
    const form = await openImport();
    await userEvent.upload(within(form).getByLabelText('Bundle file'), file(JSON.stringify(BUNDLE)));
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Import 1 query' })).toBeEnabled());
    expect(document.getElementById('import-plan-note')).toHaveTextContent('has its plan checked');
    await userEvent.click(within(form).getByRole('button', { name: 'Import 1 query' }));
    expect(
      await screen.findByText(
        'Imported into field-reports: 1 new query - 1 plan to look at (Query plan on the SQL tab): daily' +
          ' - some plans were not checked: queryapigate check-plans',
      ),
    ).toBeInTheDocument();
  });

  it('files them under another collection when asked', async () => {
    const { calls } = fakeBackend({ ...baseRoutes(), 'POST /api/v1/collections/import': answer });
    const form = await openImport();
    await userEvent.upload(within(form).getByLabelText('Bundle file'), file(JSON.stringify(BUNDLE)));
    const into = await within(form).findByLabelText('Into collection');
    await userEvent.clear(into);
    await userEvent.type(into, 'archive');
    expect(within(form).getByText('Instead of the bundle’s own, field-reports.')).toBeInTheDocument();
    await waitFor(() =>
      expect(calls.some((c) => (c.body as Body | undefined)?.collection === 'archive')).toBe(true),
    );
  });

  it('says when the file is not JSON, and asks nothing of the server', async () => {
    const { calls } = fakeBackend({ ...baseRoutes(), 'POST /api/v1/collections/import': answer });
    const form = await openImport();
    await userEvent.upload(within(form).getByLabelText('Bundle file'), file('not json', 'notes.txt'));
    expect(await within(form).findByRole('alert')).toHaveTextContent('notes.txt isn’t JSON');
    expect(calls.some((c) => c.path === '/api/v1/collections/import')).toBe(false);
  });

  it('shows the server’s reason when the bundle is refused', async () => {
    fakeBackend({
      ...baseRoutes(),
      'POST /api/v1/collections/import': () =>
        new Response(
          JSON.stringify({
            error: "Not a QueryAPIGate collection bundle (expected format 'queryapigate-collection')",
            code: 'invalid_bundle',
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    const form = await openImport();
    await userEvent.upload(within(form).getByLabelText('Bundle file'), file('{"queries": []}'));
    expect(await within(form).findByRole('alert')).toHaveTextContent('Not a QueryAPIGate collection bundle');
  });
});
