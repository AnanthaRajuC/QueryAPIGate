import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

import {
  addJoin,
  initialChoices,
  joinCandidates,
  makeSource,
  manualJoin,
  removeJoin,
  templateById,
  type Choices,
  type Table,
} from './templates';

vi.mock('@/components/SqlEditor', () => ({
  SqlEditor: ({ value, onChange, id }: { value: string; onChange?: (v: string) => void; id?: string }) => (
    <textarea id={id} aria-label="SQL" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

afterEach(() => vi.unstubAllGlobals());

// The sample database's shape: rental refers to film and customer; staff to store.
const fk = (table: string, column: string) => ({ table, column });
const FILM: Table = {
  name: 'film',
  columns: [
    { name: 'film_id', type: 'INTEGER', primary_key: true, nullable: false },
    { name: 'title', type: 'TEXT', nullable: false },
    { name: 'category', type: 'TEXT', nullable: false },
  ],
};
const CUSTOMER: Table = {
  name: 'customer',
  columns: [
    { name: 'customer_id', type: 'INTEGER', primary_key: true, nullable: false },
    { name: 'first_name', type: 'TEXT', nullable: false },
    { name: 'email', type: 'TEXT', nullable: false, description: 'Where receipts go' },
  ],
};
const RENTAL: Table = {
  name: 'rental',
  columns: [
    { name: 'rental_id', type: 'INTEGER', primary_key: true, nullable: false },
    { name: 'film_id', type: 'INTEGER', nullable: false, foreign_key: fk('film', 'film_id') },
    { name: 'customer_id', type: 'INTEGER', nullable: true, foreign_key: fk('customer', 'customer_id') },
    { name: 'rental_date', type: 'TEXT', nullable: false },
  ],
};
const STORE: Table = {
  name: 'store',
  columns: [
    { name: 'store_id', type: 'INTEGER', primary_key: true },
    { name: 'city', type: 'TEXT' },
  ],
};
const STAFF: Table = {
  name: 'staff',
  columns: [
    { name: 'staff_id', type: 'INTEGER', primary_key: true },
    { name: 'first_name', type: 'TEXT' },
    // SQLite may name no column: the reference is to the primary key
    { name: 'store_id', type: 'INTEGER', nullable: false, foreign_key: { table: 'store', column: null } },
  ],
};
const TABLES = [FILM, CUSTOMER, RENTAL, STORE, STAFF];

const choicesFor = (id: string, base: Table) => initialChoices(templateById(id)!, base);
const join = (base: Table, c: Choices, table: string) => {
  const found = joinCandidates(makeSource(undefined, base, c.joins), TABLES).find(
    (j) => j.table.name === table,
  )!;
  return addJoin(base, c, found);
};

describe('API templates - joining related tables', () => {
  it('offers the tables the foreign keys point to, inner for a key that is never null', () => {
    const found = joinCandidates(makeSource(undefined, RENTAL), TABLES);
    expect(found.map((j) => [j.table.name, j.from, j.on, j.left, j.checked])).toEqual([
      ['film', 'rental', { from: 'film_id', to: 'film_id' }, false, true],
      ['customer', 'rental', { from: 'customer_id', to: 'customer_id' }, true, true],
    ]);
    // a key naming no column reaches the primary key
    expect(joinCandidates(makeSource(undefined, STAFF), TABLES)[0]!.on).toEqual({
      from: 'store_id',
      to: 'store_id',
    });
  });

  it('adds the joined columns to a list, qualified, and keeps paging on the base key', () => {
    const c = join(RENTAL, choicesFor('paginated-list', RENTAL), 'film');
    const built = templateById('paginated-list')!.build('sqlite', RENTAL, c);
    expect(built.sql).toBe(
      [
        'SELECT rental.rental_id, rental.film_id, rental.customer_id, rental.rental_date, film.title, film.category',
        'FROM rental',
        'JOIN film ON film.film_id = rental.film_id',
      ].join('\n'),
    );
    expect(built.keyset).toEqual(['rental_id']);
    expect(built.description).toBe('Every row of rental, with film, a page at a time');
    expect(built.notes).toEqual([]); // following a key: nothing to warn of
  });

  it('left-joins a nullable key, and chains joins', () => {
    let c = join(RENTAL, choicesFor('paginated-list', RENTAL), 'customer');
    expect(templateById('paginated-list')!.build('sqlite', RENTAL, c).sql).toContain(
      'LEFT JOIN customer ON customer.customer_id = rental.customer_id',
    );
    c = join(STAFF, choicesFor('paginated-list', STAFF), 'store');
    expect(joinCandidates(makeSource(undefined, STAFF, c.joins), TABLES)).toEqual([]); // joined already
  });

  it('names a clashing joined column after its table', () => {
    let c = join(STAFF, choicesFor('lookup', STAFF), 'store');
    c = { ...c, columns: [...c.columns, 'store.store_id'] };
    const sql = templateById('lookup')!.build('postgres', STAFF, c).sql;
    expect(sql).toContain('store.store_id AS store_store_id');
    expect(sql).toContain('WHERE staff.staff_id = :staff_id');
  });

  it('filters a search on a joined column', () => {
    let c = join(RENTAL, choicesFor('search', RENTAL), 'film');
    c = { ...c, filters: ['film.category'], order: '' };
    const built = templateById('search')!.build('postgres', RENTAL, c);
    expect(built.sql).toContain('WHERE (:category IS NULL OR film.category = :category)');
    expect(built.parameters).toEqual({
      category: {
        type: 'str',
        required: false,
        description: 'Only rows whose category is this (leave out for all)',
      },
    });
  });

  it('masks a joined table’s personal columns by their table, so masking traces them through the join', () => {
    const c = join(RENTAL, choicesFor('partner-feed', RENTAL), 'customer');
    expect(templateById('partner-feed')!.build('sqlite', RENTAL, c).mask).toEqual([
      { column: 'customer.first_name', action: 'mask' },
      { column: 'customer.email', action: 'mask' },
    ]);
  });

  it('describes an agent tool’s joined columns from the schema too', () => {
    const c = join(RENTAL, choicesFor('agent-tool', RENTAL), 'customer');
    expect(templateById('agent-tool')!.build('sqlite', RENTAL, c).extra).toEqual({
      columns: { email: 'Where receipts go' },
    });
  });

  it('gives a table joined twice a second alias', () => {
    const ACCOUNT: Table = {
      name: 'account',
      columns: [
        { name: 'id', type: 'int', primary_key: true },
        { name: 'name', type: 'text' },
      ],
    };
    const TRANSFER: Table = {
      name: 'transfer',
      columns: [
        { name: 'id', type: 'int', primary_key: true },
        { name: 'from_account', type: 'int', nullable: false, foreign_key: fk('account', 'id') },
        { name: 'to_account', type: 'int', nullable: false, foreign_key: fk('account', 'id') },
      ],
    };
    let c = choicesFor('paginated-list', TRANSFER);
    for (let i = 0; i < 2; i++) {
      const next = joinCandidates(makeSource(undefined, TRANSFER, c.joins), [ACCOUNT, TRANSFER])[0]!;
      c = addJoin(TRANSFER, c, next);
    }
    const sql = templateById('paginated-list')!.build('mysql', TRANSFER, c).sql;
    expect(sql).toContain('JOIN account ON account.id = transfer.from_account');
    expect(sql).toContain('JOIN account account_2 ON account_2.id = transfer.to_account');
    expect(sql).toContain('account.name AS account_name, account_2.name AS account_2_name');
  });

  it('warns of a join by hand that may repeat rows, not of one on a primary key', () => {
    const src = makeSource(undefined, RENTAL);
    const onKey = addJoin(
      RENTAL,
      choicesFor('lookup', RENTAL),
      manualJoin(src, FILM, 'film_id', 'film_id', false),
    );
    expect(templateById('lookup')!.build('sqlite', RENTAL, onKey).notes).toEqual([]);
    const loose = addJoin(
      RENTAL,
      choicesFor('lookup', RENTAL),
      manualJoin(src, FILM, 'rental_date', 'title', true),
    );
    const built = templateById('lookup')!.build('sqlite', RENTAL, loose);
    expect(built.sql).toContain('LEFT JOIN film ON film.title = rental.rental_date');
    expect(built.notes).toEqual([
      "film is joined by hand on title, which isn't its primary key: if more than one of its rows matches, rows repeat.",
    ]);
  });

  it('removes a join with what was joined through it, and the choices that named them', () => {
    let c = join(STAFF, choicesFor('search', STAFF), 'store');
    c = { ...c, filters: [...c.filters, 'store.city'], order: 'store.city' };
    const back = removeJoin(STAFF, c, 'store');
    expect(back.joins).toEqual([]);
    expect(back.columns).toEqual(['staff_id', 'first_name', 'store_id']);
    expect(back.filters).toEqual(['first_name', 'store_id']);
    expect(back.order).toBe('');
  });

  it('writes no alias and no qualifier without joins: the SQL is as before', () => {
    const built = templateById('paginated-list')!.build(
      'sqlite',
      RENTAL,
      choicesFor('paginated-list', RENTAL),
    );
    expect(built.sql).toBe('SELECT *\nFROM rental');
  });
});

describe('API templates - joins on the screen', () => {
  const routes = () => ({
    ...baseRoutes(),
    'GET /api/v1/connections/lite/schema': () => ({
      truncated: false,
      tables: TABLES.map((t) => ({ ...t, type: 'table' })),
    }),
  });

  it('adds a related table from its foreign key, groups the columns by table, and removes it again', async () => {
    fakeBackend(routes());
    renderAt('/templates/paginated-list?connection=lite&table=rental');
    const add = await screen.findByRole('combobox', { name: 'Add a related table' });
    await userEvent.selectOptions(add, screen.getByRole('option', { name: 'film · by rental.film_id' }));
    expect(screen.getByLabelText('SQL')).toHaveTextContent('JOIN film ON film.film_id = rental.film_id');
    const joined = screen.getByRole('list', { name: 'Joined tables' });
    expect(joined).toHaveTextContent('JOIN film');
    await userEvent.click(screen.getByRole('tab', { name: /^What it answers/ })); // the choices are tabs
    const columns = screen.getByRole('group', { name: 'Columns' });
    expect(within(columns).getByRole('checkbox', { name: 'film.title' })).toBeChecked();
    expect(within(columns).getByRole('checkbox', { name: 'film.film_id' })).not.toBeChecked(); // the key it joins on
    await userEvent.click(within(columns).getByRole('checkbox', { name: 'film.title' }));
    expect(screen.getByLabelText('SQL')).not.toHaveTextContent('film.title');
    await userEvent.click(screen.getByRole('tab', { name: /^Where it reads/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove join: film' }));
    expect(screen.getByLabelText('SQL')).toHaveTextContent(/^SELECT \* FROM rental$/);
  });

  it('joins a table by hand, said to be unchecked', async () => {
    fakeBackend(routes());
    renderAt('/templates/lookup?connection=lite&table=rental');
    await userEvent.click(await screen.findByRole('button', { name: 'Join a table by hand…' }));
    const form = screen.getByRole('group', { name: 'Join by hand' });
    await userEvent.selectOptions(within(form).getByLabelText('Table to join'), 'customer');
    await userEvent.selectOptions(within(form).getByLabelText('Column of this query'), 'rental.customer_id');
    expect(within(form).getByLabelText('Column of the joined table')).toHaveValue('customer_id'); // the same name
    await userEvent.click(within(form).getByRole('button', { name: 'Add join' }));
    expect(screen.getByRole('list', { name: 'Joined tables' })).toHaveTextContent('by hand');
    expect(screen.getByLabelText('SQL')).toHaveTextContent(
      'JOIN customer ON customer.customer_id = rental.customer_id',
    );
  });

  it('offers no joins for a KPI tile', async () => {
    fakeBackend(routes());
    renderAt('/templates/kpi?connection=lite&table=rental');
    expect(await screen.findByLabelText('SQL')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Add a related table' })).toBeNull();
  });
});
