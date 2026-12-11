import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { baseRoutes, FILMS } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

import { candidateAt, literalToValue, mongoDocParams, resetDesignerState } from './state';

// CodeMirror needs layout APIs jsdom lacks; a textarea with the same contract stands in for it.
vi.mock('@/components/SqlEditor', () => ({
  SqlEditor: ({
    value,
    onChange,
    id,
    onRun,
  }: {
    value: string;
    onChange?: (v: string) => void;
    id?: string;
    onRun?: () => void;
  }) => (
    <textarea
      id={id}
      aria-label="SQL"
      value={value}
      onChange={(e) => onChange?.(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.ctrlKey) onRun?.();
      }}
    />
  ),
}));

const conn = (name: string, db: string, host: string | null, database: string) => ({
  name,
  db,
  active: true,
  host,
  port: host ? 5432 : null,
  database,
  user: null,
  example: false,
  created_at: null,
  updated_at: null,
  usage: { queries: 0, errors: 0, rows: 0, avg_duration_ms: null },
});

const routes = () => ({
  ...baseRoutes(),
  'GET /api/v1/connections': () => ({
    items: [
      {
        ...conn('lite', 'sqlite', null, '/data/films.db'),
        usage: { queries: 3, errors: 1, rows: 9, avg_duration_ms: 4.5 },
      },
      conn('warehouse', 'postgres', 'pg.internal', 'dw'),
    ],
  }),
  'POST /api/v1/connections/databases': () => ({ databases: ['dw', 'staging'] }),
  'POST /execute_sql': () =>
    jsonResponse([{ id: 1, title: 'Alpha' }], 200, {
      'X-Page': '1',
      'X-Page-Size': '10',
      'X-Has-More': 'false',
    }),
});

beforeEach(() => resetDesignerState());
afterEach(() => vi.unstubAllGlobals());

const waitForLite = () =>
  waitFor(() => expect(screen.getByRole('button', { name: 'Connection: lite' })).toBeInTheDocument());

describe('API Designer', () => {
  it('picks a connection from one list, grouped by type and searchable, naming the picked one', async () => {
    fakeBackend(routes());
    renderAt('/designer');
    const picker = await screen.findByRole('button', { name: 'Connection: lite' });
    expect(picker).toHaveTextContent('/data/films.db · 3 queries · 1 failed · 4.5ms avg');
    await userEvent.click(picker);
    const list = screen.getByRole('listbox', { name: 'Connections' });
    expect(
      within(list)
        .getAllByRole('group')
        .map((g) => g.getAttribute('aria-label')),
    ).toEqual(['PostgreSQL', 'SQLite']);
    expect(within(list).getByRole('option', { name: /lite/ })).toHaveAttribute('aria-selected', 'true');
    await userEvent.type(screen.getByLabelText('Find a connection'), 'pg.internal');
    expect(within(list).getAllByRole('option')).toHaveLength(1);
    await userEvent.keyboard('{Enter}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByRole('button', { name: 'Connection: warehouse' })).toHaveFocus();
    await waitFor(() => expect(screen.getByLabelText('Database')).not.toBeDisabled());
    expect(
      within(screen.getByLabelText('Database'))
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['dw', 'staging']);
  });

  it('finds nothing to pick when the search matches nothing, and Escape closes the list', async () => {
    fakeBackend(routes());
    renderAt('/designer');
    await userEvent.click(await screen.findByRole('button', { name: 'Connection: lite' }));
    await userEvent.type(screen.getByLabelText('Find a connection'), 'nothing-like-it');
    expect(screen.getByText('Nothing matches.')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByRole('button', { name: 'Connection: lite' })).toHaveFocus();
  });

  it('runs the SQL with its parameters, typed from what is written, and records it in Recent Queries', async () => {
    const { calls } = fakeBackend(routes());
    renderAt('/designer');
    await waitForLite();
    expect(document.getElementById('run-refs')).toHaveTextContent(
      'None. Write :name in the query to add one.',
    );
    await userEvent.type(screen.getByLabelText('SQL'), 'SELECT id, title FROM film WHERE id = :id');
    await userEvent.type(screen.getByLabelText(':id'), '1');
    expect(screen.getByLabelText('Type of :id')).toHaveValue('int');
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    const run = calls.find((c) => c.path === '/execute_sql')!;
    expect(run.body).toEqual({
      sql: 'SELECT id, title FROM film WHERE id = :id',
      connection_name: 'lite',
      params: { id: 1 },
    });
    expect(run.search.get('page_size')).toBe('10');
    expect(document.querySelector('.resbar')).toHaveTextContent('200'); // status shows in the results bar, once
    await userEvent.click(document.querySelector('.side-tab[data-side-tab="recent"]')!);
    expect(screen.getByRole('button', { name: /SELECT id, title FROM film/ })).toHaveTextContent('1 row');
  });

  it('keeps a parameter as text when its type says so, and shows the same values as JSON', async () => {
    const { calls } = fakeBackend(routes());
    renderAt('/designer');
    await waitForLite();
    await userEvent.type(screen.getByLabelText('SQL'), 'SELECT 1 WHERE :code = :code AND :on');
    await userEvent.type(screen.getByLabelText(':code'), '007');
    expect(screen.getByLabelText('Type of :code')).toHaveValue('str'); // a leading zero is not a number
    await userEvent.selectOptions(screen.getByLabelText('Type of :code'), 'int');
    await userEvent.type(screen.getByLabelText(':on'), 'true');
    await userEvent.click(screen.getByRole('button', { name: 'As JSON' }));
    expect(JSON.parse((screen.getByLabelText('Bound parameters JSON') as HTMLTextAreaElement).value)).toEqual(
      {
        code: 7,
        on: true,
      },
    );
    await userEvent.click(screen.getByRole('button', { name: 'As fields' }));
    expect(screen.getByLabelText(':code')).toHaveValue('7');
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/execute_sql')).toBe(true));
    expect(calls.find((c) => c.path === '/execute_sql')!.body).toMatchObject({
      params: { code: 7, on: true },
    });
  });

  it('sends the preview with a column mask when one is set in Settings', async () => {
    const { calls } = fakeBackend(routes());
    renderAt('/designer');
    await waitForLite();
    await userEvent.type(screen.getByLabelText('SQL'), 'SELECT title FROM film');
    await userEvent.click(document.querySelector('.side-tab[data-side-tab="settings"]')!);
    await userEvent.click(screen.getByRole('button', { name: 'Add a masking rule' }));
    await userEvent.type(screen.getByLabelText('Masked column 1'), 'film.title');
    await userEvent.selectOptions(screen.getByLabelText('Masking action 1'), 'hash');
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/execute_sql')).toBe(true));
    expect(calls.find((c) => c.path === '/execute_sql')!.body).toMatchObject({
      mask: [{ column: 'film.title', action: 'hash' }],
    });
  });

  it('Explain prefixes EXPLAIN and Ctrl+Enter runs', async () => {
    const { calls } = fakeBackend(routes());
    renderAt('/designer');
    await waitForLite();
    await userEvent.type(screen.getByLabelText('SQL'), 'SELECT 1');
    await userEvent.click(screen.getByRole('button', { name: 'Explain' }));
    await waitFor(() => expect(calls.filter((c) => c.path === '/execute_sql')).toHaveLength(1));
    expect(calls.find((c) => c.path === '/execute_sql')!.body).toMatchObject({ sql: 'EXPLAIN SELECT 1' });
    await userEvent.type(screen.getByLabelText('SQL'), '{Control>}{Enter}{/Control}');
    await waitFor(() => expect(calls.filter((c) => c.path === '/execute_sql')).toHaveLength(2));
    expect(calls.filter((c) => c.path === '/execute_sql')[1]!.body).toMatchObject({ sql: 'SELECT 1' });
  });

  it('runs again in another format from the results bar', async () => {
    const { calls } = fakeBackend(routes());
    renderAt('/designer');
    await waitForLite();
    await userEvent.type(screen.getByLabelText('SQL'), 'SELECT 1');
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Format'), 'csv');
    await waitFor(() => expect(calls.filter((c) => c.path === '/execute_sql')).toHaveLength(2));
    expect(calls.filter((c) => c.path === '/execute_sql')[1]!.search.get('format')).toBe('csv');
  });

  it('refuses bound parameters that are not a JSON object, before sending anything', async () => {
    const { calls } = fakeBackend(routes());
    renderAt('/designer');
    await waitForLite();
    await userEvent.type(screen.getByLabelText('SQL'), 'SELECT 1');
    await userEvent.click(screen.getByRole('button', { name: 'As JSON' }));
    await userEvent.clear(screen.getByLabelText('Bound parameters JSON'));
    await userEvent.type(screen.getByLabelText('Bound parameters JSON'), '{{oops');
    expect(document.getElementById('run-refs')).toHaveTextContent('The JSON doesn’t parse');
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(document.getElementById('error-banner')).toHaveTextContent(
      'Bound parameters must be a JSON object',
    );
    expect(calls.some((c) => c.path === '/execute_sql')).toBe(false);
  });

  it('Save as API opens New API filled in from the editor, and saves from there', async () => {
    const { calls } = fakeBackend({
      ...routes(),
      'POST /api/v1/queries': () => jsonResponse({ ...FILMS, name: 'by_id', latest_version: 1 }, 201),
      'GET /api/v1/queries/by_id': () => jsonResponse({ ...FILMS, name: 'by_id' }),
    });
    renderAt('/designer');
    await waitForLite();
    await userEvent.type(screen.getByLabelText('SQL'), 'SELECT * FROM film WHERE id = :id');
    await userEvent.type(screen.getByLabelText(':id'), '1');
    await userEvent.click(document.querySelector('.side-tab[data-side-tab="settings"]')!);
    await userEvent.click(screen.getByRole('button', { name: 'Add a masking rule' }));
    await userEvent.type(screen.getByLabelText('Masked column 1'), 'film.title');
    await userEvent.click(screen.getByRole('button', { name: 'Save as API' }));
    const form = await screen.findByRole('form', { name: 'New API' });
    expect(screen.getByRole('link', { name: '← API Designer' })).toHaveAttribute('href', '/designer');
    expect(within(form).getByLabelText('SQL')).toHaveValue('SELECT * FROM film WHERE id = :id');
    expect(within(form).getByLabelText('Default connection')).toHaveValue('lite');
    expect(
      JSON.parse((within(form).getByLabelText('query_parameters') as HTMLTextAreaElement).value),
    ).toEqual({
      id: { type: 'int' },
    });
    await userEvent.type(within(form).getByLabelText('Filename'), 'by_id');
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/queries')).toBe(true),
    );
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/queries')!.body).toMatchObject({
      name: 'by_id',
      sql: 'SELECT * FROM film WHERE id = :id',
      connection_name: 'lite',
      parameters: { id: { type: 'int' } },
      mask: [{ column: 'film.title' }],
      publish: true,
    });
    expect(await screen.findByText('Saved by_id v1')).toBeInTheDocument();
  });

  it('Save as API says when the run used another database than the connection’s own', async () => {
    fakeBackend(routes());
    renderAt('/designer');
    await waitForLite();
    await userEvent.click(screen.getByRole('button', { name: 'Connection: lite' }));
    await userEvent.click(screen.getByRole('option', { name: /warehouse/ }));
    await waitFor(() => expect(screen.getByLabelText('Database')).not.toBeDisabled());
    await userEvent.selectOptions(screen.getByLabelText('Database'), 'staging');
    await userEvent.type(screen.getByLabelText('SQL'), 'SELECT 1');
    await userEvent.click(screen.getByRole('button', { name: 'Save as API' }));
    const form = await screen.findByRole('form', { name: 'New API' });
    expect(form).toHaveTextContent('Tried on database staging: the API runs on warehouse’s own, dw.');
  });

  it('Save as API asks for a query first', async () => {
    fakeBackend(routes());
    renderAt('/designer');
    await waitForLite();
    await userEvent.click(screen.getByRole('button', { name: 'Save as API' }));
    expect(document.getElementById('error-banner')).toHaveTextContent('Write a query first.');
    expect(screen.queryByRole('form', { name: 'New API' })).toBeNull();
  });
});

describe('Parameterize', () => {
  it('finds the `column op literal` under a double-click, on the column or the value', () => {
    const sql = "SELECT * FROM t WHERE rating = 'PG' AND length > 90";
    const onValue = candidateAt(sql, sql.indexOf('PG'), sql.indexOf('PG') + 2)!;
    expect(onValue).toMatchObject({ name: 'rating', valueText: "'PG'" });
    expect(sql.slice(onValue.absStart, onValue.absEnd)).toBe("'PG'");
    const onColumn = candidateAt(sql, sql.indexOf('length'), sql.indexOf('length') + 6)!;
    expect(onColumn).toMatchObject({ name: 'length', valueText: '90' });
    expect(candidateAt(sql, 0, 6)).toBeNull(); // SELECT
  });

  it('turns the literal into a JSON value', () => {
    expect(literalToValue("'it''s'")).toBe("it's");
    expect(literalToValue('42')).toBe(42);
    expect(literalToValue('NULL')).toBeNull();
    expect(literalToValue('true')).toBe(true);
  });

  it('finds :name parameters in a Mongo find() document', () => {
    expect(
      mongoDocParams('{"collection": "o", "filter": {"status": ":status", "n": {"$gt": ":min"}}}'),
    ).toEqual(['status', 'min']);
    expect(mongoDocParams('not json')).toEqual([]);
  });

  it('describes a table and its columns from the schema browser, for agents too', async () => {
    const { calls } = fakeBackend({
      ...routes(),
      'GET /api/v1/connections/lite/schema': () => ({
        truncated: false,
        notes: 'Every film has one title.',
        tables: [
          {
            name: 'film',
            type: 'table',
            description: 'One row per film',
            columns: [
              { name: 'film_id', type: 'INTEGER' },
              { name: 'title', type: 'TEXT', description: 'As released' },
            ],
          },
        ],
      }),
      'PATCH /api/v1/connections/lite/descriptions': () => ({ items: [] }),
    });
    renderAt('/designer');
    await userEvent.click(document.querySelector('.side-tab[data-side-tab="schema"]')!);
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for film' }));
    expect(
      within(screen.getByRole('menu', { name: 'Actions for film' }))
        .getAllByRole('menuitem')
        .map((i) => i.textContent),
    ).toEqual(['Starter query', 'Preview rows', 'CREATE TABLE', 'Change its description']);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Change its description' }));
    expect(screen.getByLabelText('film')).toHaveValue('One row per film');
    expect(screen.getByLabelText('title')).toHaveValue('As released');
    await userEvent.type(screen.getByLabelText('film_id'), 'The film');
    await userEvent.clear(screen.getByLabelText('title'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({
      items: [
        { table: 'film', column: 'film_id', description: 'The film' },
        { table: 'film', column: 'title', description: null },
      ],
    });
  });

  it('keeps the describe buttons from a role that cannot change connections', async () => {
    fakeBackend({
      ...routes(),
      'GET /api/v1/me': () => ({
        name: 'dev-1',
        role: 'developer',
        via: 'token',
        capabilities: ['connections.read', 'queries.read', 'queries.write', 'self'],
        data_access: true,
      }),
    });
    renderAt('/designer');
    await userEvent.click(document.querySelector('.side-tab[data-side-tab="schema"]')!);
    expect(await screen.findByText('film')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Actions for film' }));
    expect(screen.queryByRole('menuitem', { name: /Describe/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Describe connection/ })).not.toBeInTheDocument();
  });

  it("imports the database's comments from the connection's notes", async () => {
    const { calls } = fakeBackend({
      ...routes(),
      'GET /api/v1/connections/warehouse/schema': () => ({
        truncated: false,
        tables: [{ name: 'orders', type: 'table', columns: [{ name: 'amt', type: 'numeric' }] }],
      }),
      'POST /api/v1/connections/warehouse/descriptions/import': () => ({
        found: 3,
        imported: 2,
        kept: 1,
        items: [],
      }),
    });
    renderAt('/designer');
    await userEvent.click(await screen.findByRole('button', { name: 'Connection: lite' }));
    await userEvent.click(screen.getByRole('option', { name: /warehouse/ }));
    await userEvent.click(document.querySelector('.side-tab[data-side-tab="schema"]')!);
    await userEvent.click(await screen.findByRole('button', { name: /Describe connection/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Import comments' }));
    expect(await screen.findByText('Found 3 comments: 2 imported, 1 kept as they were')).toBeInTheDocument();
    expect(calls.find((c) => c.path.endsWith('/descriptions/import'))!.body).toEqual({ overwrite: false });
  });
});
