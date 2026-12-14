import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { baseRoutes, FILMS } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';
import { joinCandidates, makeSource, type Table } from '@/features/templates/templates';

import { buildQuery, newBuilder, withJoin, withoutJoin, type BuilderState, type Filter } from './builder';
import { resetDesignerState } from './state';

vi.mock('@/components/SqlEditor', () => ({
  SqlEditor: ({ value, onChange, id }: { value: string; onChange?: (v: string) => void; id?: string }) => (
    <textarea id={id} aria-label="SQL" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

beforeEach(() => resetDesignerState());
afterEach(() => vi.unstubAllGlobals());

const FILM: Table = {
  name: 'film',
  columns: [
    { name: 'film_id', type: 'INTEGER', primary_key: true },
    { name: 'title', type: 'TEXT' },
    { name: 'rating', type: 'TEXT' },
    { name: 'length', type: 'INTEGER' },
    { name: 'rental_rate', type: 'REAL' },
    { name: 'active', type: 'BOOLEAN' },
  ],
};
const RENTAL: Table = {
  name: 'rental',
  columns: [
    { name: 'rental_id', type: 'INTEGER', primary_key: true },
    { name: 'film_id', type: 'INTEGER', nullable: false, foreign_key: { table: 'film', column: 'film_id' } },
    { name: 'rental_date', type: 'TEXT' },
    { name: 'amount', type: 'REAL' },
  ],
};
const TABLES = [FILM, RENTAL];

const sql = (b: Partial<BuilderState>, dialect = 'postgres', table = FILM) =>
  buildQuery(dialect, TABLES, { ...newBuilder(table), ...b });
const filter = (f: Partial<Filter> & { column: string }): Filter => ({
  op: '=',
  from: 'required',
  value: '',
  ...f,
});

describe('Build - the SQL it writes', () => {
  it('starts as every column of the table', () => {
    expect(sql({}).sql).toBe('SELECT *\nFROM film');
    expect(sql({ columns: ['title', 'rating'] }).sql).toBe('SELECT title, rating\nFROM film');
    expect(sql({ columns: [] }).problem).toBe('Pick at least one column.');
  });

  it('makes what a caller gives a parameter - required, or optional and NULL when left out', () => {
    const b = sql({
      filters: [
        filter({ column: 'rating' }),
        filter({ column: 'length', op: '>=', from: 'optional' }),
        filter({ column: 'length', op: '<', from: 'optional' }),
      ],
    });
    expect(b.sql).toBe(
      'SELECT *\nFROM film\nWHERE rating = :rating\n  AND (:length_min IS NULL OR length >= :length_min)\n  AND (:length_under IS NULL OR length < :length_under)',
    );
    expect(b.parameters).toEqual({
      rating: { type: 'str', required: true, description: 'Rows whose rating is this' },
      length_min: {
        type: 'int',
        required: false,
        description: 'Rows whose length is at least this (leave out for all)',
      },
      length_under: {
        type: 'int',
        required: false,
        description: 'Rows whose length is less than this (leave out for all)',
      },
    });
  });

  it('names a second parameter on the same column apart', () => {
    const b = sql({ filters: [filter({ column: 'rating' }), filter({ column: 'rating' })] });
    expect(Object.keys(b.parameters)).toEqual(['rating', 'rating_2']);
  });

  it('writes contains and starts with as LIKE, joining text as the dialect does', () => {
    const contains = filter({ column: 'title', op: 'contains' });
    expect(sql({ filters: [contains] }).sql).toContain("WHERE title LIKE '%' || :title_contains || '%'");
    expect(sql({ filters: [contains] }, 'mysql').sql).toContain(
      "WHERE title LIKE CONCAT('%', :title_contains, '%')",
    );
    expect(sql({ filters: [filter({ column: 'title', op: 'starts' })] }).sql).toContain(
      "WHERE title LIKE :title_prefix || '%'",
    );
    // a count compared as text when it's a LIKE
    expect(
      sql({ filters: [filter({ column: 'length', op: 'contains' })] }).parameters.length_contains!.type,
    ).toBe('str');
  });

  it('quotes a fixed value as a literal, and refuses one that is not of the column’s type', () => {
    expect(sql({ filters: [filter({ column: 'title', from: 'fixed', value: "Bob's" })] }).sql).toContain(
      "WHERE title = 'Bob''s'",
    );
    expect(
      sql({ filters: [filter({ column: 'length', op: '>', from: 'fixed', value: '90' })] }).sql,
    ).toContain('WHERE length > 90');
    expect(sql({ filters: [filter({ column: 'active', from: 'fixed', value: 'true' })] }).sql).toContain(
      'WHERE active = TRUE',
    );
    expect(sql({ filters: [filter({ column: 'length', from: 'fixed', value: '90; DROP' })] }).problem).toBe(
      'length is a number: “90; DROP” isn’t one.',
    );
    // where a backslash escapes, it can't end the literal early
    const sneaky = filter({ column: 'title', from: 'fixed', value: "x\\' OR 1=1 --" });
    expect(sql({ filters: [sneaky] }, 'mysql').sql).toContain("WHERE title = 'x\\\\'' OR 1=1 --'");
    expect(sql({ filters: [sneaky] }, 'postgres').sql).toContain("WHERE title = 'x\\'' OR 1=1 --'");
    // a fixed value takes no parameter
    expect(sql({ filters: [filter({ column: 'title', from: 'fixed', value: 'x' })] }).parameters).toEqual({});
  });

  it('writes is empty and is not empty with no value', () => {
    const b = sql({
      filters: [filter({ column: 'rating', op: 'null' }), filter({ column: 'title', op: 'notnull' })],
    });
    expect(b.sql).toContain('WHERE rating IS NULL\n  AND title IS NOT NULL');
    expect(b.parameters).toEqual({});
  });

  it('totals, grouped, ordered by a total, with a limit', () => {
    const b = sql({
      summarize: true,
      group: ['rating'],
      totals: [
        { fn: 'count', column: '' },
        { fn: 'avg', column: 'length' },
        { fn: 'count_distinct', column: 'title' },
      ],
      order: [{ column: 'total:0', descending: true }],
      limit: '5',
    });
    expect(b.sql).toBe(
      [
        'SELECT rating, COUNT(*) AS count, AVG(length) AS avg_length, COUNT(DISTINCT title) AS count_distinct_title',
        'FROM film',
        'GROUP BY rating',
        'ORDER BY count DESC',
        'LIMIT 5',
      ].join('\n'),
    );
    // one total for every row
    expect(sql({ summarize: true }).sql).toBe('SELECT COUNT(*) AS count\nFROM film');
    expect(sql({ summarize: true, totals: [] }).problem).toBe('Add a total, or a column to group by.');
    expect(sql({ limit: '0' }).problem).toMatch(/whole number/);
    expect(sql({ limit: '10; DROP' }).problem).toMatch(/whole number/);
  });

  it('joins a related table, its columns qualified, and forgets them when the join goes', () => {
    const src = makeSource('postgres', RENTAL);
    const join = joinCandidates(src, TABLES)[0]!;
    let b = withJoin(RENTAL, newBuilder(RENTAL), join);
    b = {
      ...b,
      filters: [filter({ column: 'film.rating' })],
      order: [{ column: 'film.title', descending: false }],
    };
    const built = buildQuery('postgres', TABLES, b);
    expect(built.sql).toContain('FROM rental\nJOIN film ON film.film_id = rental.film_id');
    expect(built.sql).toContain('WHERE film.rating = :rating');
    expect(built.sql).toContain('ORDER BY film.title');
    expect(b.columns).toContain('film.title');
    expect(b.columns).not.toContain('film.film_id'); // the key it joins on: the row has it already
    const back = withoutJoin(b, 'film');
    expect(back.joins).toEqual([]);
    expect(back.filters).toEqual([]);
    expect(back.order).toEqual([]);
    expect(buildQuery('postgres', TABLES, back).sql).toBe('SELECT *\nFROM rental');
  });
});

const routes = () => ({
  ...baseRoutes(),
  'GET /api/v1/connections/lite/schema': () => ({
    truncated: false,
    tables: TABLES.map((t) => ({ ...t, type: 'table' })),
  }),
  'POST /execute_sql': () =>
    jsonResponse([{ rating: 'PG', count: 3 }], 200, {
      'X-Page': '1',
      'X-Page-Size': '10',
      'X-Has-More': 'false',
    }),
});

describe('Build - the screen', () => {
  it('builds a query from choices, runs it with its parameters and saves it as an API', async () => {
    const { calls } = fakeBackend({
      ...routes(),
      'POST /api/v1/queries': () => jsonResponse({ ...FILMS, name: 'by_rating', latest_version: 1 }, 201),
      'GET /api/v1/queries/by_rating': () => jsonResponse({ ...FILMS, name: 'by_rating' }),
    });
    renderAt('/designer');
    await userEvent.click(await screen.findByRole('radio', { name: 'Build' }));
    const build = await screen.findByRole('group', { name: 'Build the query' });
    expect(screen.getByLabelText('SQL')).toHaveTextContent('SELECT * FROM film');
    // only some columns; one filter a caller must give, one they may
    // the table's columns come from its schema: wait for them, as for each part that renders after a change
    const columns = await within(build).findByRole('group', { name: 'Columns' });
    await userEvent.click(await within(columns).findByRole('checkbox', { name: 'active' }));
    await userEvent.click(within(columns).getByRole('checkbox', { name: 'rental_rate' }));
    await userEvent.selectOptions(within(build).getByLabelText('Add a filter'), 'rating');
    await userEvent.selectOptions(within(build).getByLabelText('Add a filter'), 'length');
    await userEvent.selectOptions(within(build).getByLabelText('Filter 2: comparison'), '>=');
    await userEvent.selectOptions(within(build).getByLabelText('Filter 2: value'), 'optional');
    await userEvent.selectOptions(within(build).getByLabelText('Add a sort'), 'title');
    await waitFor(() => expect(screen.getByLabelText('SQL').textContent).toContain('ORDER BY title'));
    expect(screen.getByLabelText('SQL').textContent).toBe(
      [
        'SELECT film_id, title, rating, length',
        'FROM film',
        'WHERE rating = :rating',
        '  AND (:length_min IS NULL OR length >= :length_min)',
        'ORDER BY title',
      ].join('\n'),
    );
    // the parameter row has them, typed
    expect(await screen.findByLabelText('Type of :length_min')).toHaveValue('int');
    await userEvent.type(await screen.findByLabelText(':rating'), 'PG');
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('PG')).toBeInTheDocument();
    // the optional one left empty is bound as NULL - filtering nothing
    expect(calls.find((c) => c.path === '/execute_sql')!.body).toMatchObject({
      connection_name: 'lite',
      params: { rating: 'PG', length_min: null },
    });

    await userEvent.click(await screen.findByRole('button', { name: 'Save as API' }));
    const form = await screen.findByRole('form', { name: 'New API' });
    expect(
      JSON.parse((within(form).getByLabelText('query_parameters') as HTMLTextAreaElement).value),
    ).toEqual({
      rating: { type: 'str', required: true, description: 'Rows whose rating is this' },
      length_min: {
        type: 'int',
        required: false,
        description: 'Rows whose length is at least this (leave out for all)',
      },
    });
    await userEvent.type(within(form).getByLabelText('Filename'), 'by_rating');
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/queries')).toBe(true),
    );
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/queries')!.body).toMatchObject({
      name: 'by_rating',
      parameters: { length_min: { required: false } },
    });
  });

  it('asks before replacing SQL written by hand, and Edit as SQL goes on with what it wrote', async () => {
    fakeBackend(routes());
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    renderAt('/designer');
    await screen.findByRole('radio', { name: 'Build' });
    await userEvent.type(screen.getByLabelText('SQL'), 'SELECT 1');
    await userEvent.click(screen.getByRole('radio', { name: 'Build' }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('group', { name: 'Build the query' })).toBeNull(); // kept the hand-written SQL
    expect(screen.getByLabelText('SQL')).toHaveValue('SELECT 1');

    confirm.mockReturnValue(true);
    await userEvent.click(screen.getByRole('radio', { name: 'Build' }));
    const build = await screen.findByRole('group', { name: 'Build the query' });
    await userEvent.selectOptions(within(build).getByLabelText('Table'), 'rental');
    await userEvent.click(screen.getByRole('button', { name: 'Edit as SQL' }));
    expect(screen.getByLabelText('SQL')).toHaveValue('SELECT *\nFROM rental');
    // back to Build with the SQL unchanged: nothing to ask
    await userEvent.click(screen.getByRole('radio', { name: 'Build' }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole('group', { name: 'Build the query' })).toBeInTheDocument();
  });

  it('says what is missing instead of running', async () => {
    const { calls } = fakeBackend(routes());
    renderAt('/designer');
    await userEvent.click(await screen.findByRole('radio', { name: 'Build' }));
    const build = await screen.findByRole('group', { name: 'Build the query' });
    await userEvent.click(within(build).getByRole('radio', { name: 'Totals' }));
    await userEvent.click(within(build).getByRole('button', { name: 'Remove total 1' }));
    expect(screen.getByRole('status')).toHaveTextContent('Add a total, or a column to group by.');
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(calls.some((c) => c.path === '/execute_sql')).toBe(false);
  });
});
