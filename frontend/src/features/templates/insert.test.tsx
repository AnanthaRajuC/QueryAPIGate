import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { ETAG, FILMS, baseRoutes, version } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

import {
  TEMPLATES,
  childTables,
  generatedKey,
  initialChoices,
  templateById,
  type Choices,
  type Table,
} from './templates';

vi.mock('@/components/SqlEditor', () => ({
  SqlEditor: ({ value, onChange, id }: { value: string; onChange?: (v: string) => void; id?: string }) => (
    <textarea id={id} aria-label="SQL" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

beforeEach(() => localStorage.clear());

// An order and its lines: the database makes each one's id.
const ORDERS: Table = {
  name: 'orders',
  columns: [
    { name: 'id', type: 'bigint', primary_key: true, nullable: false },
    { name: 'customer', type: 'text', nullable: false },
    { name: 'note', type: 'text', nullable: true },
  ],
};
const LINES: Table = {
  name: 'order_lines',
  columns: [
    { name: 'id', type: 'bigint', primary_key: true, nullable: false },
    { name: 'order_id', type: 'bigint', nullable: false, foreign_key: { table: 'orders', column: 'id' } },
    { name: 'sku', type: 'text', nullable: false },
    { name: 'qty', type: 'integer', nullable: false },
  ],
};
const TABLES = [ORDERS, LINES];

const choices = (id: string, change: Partial<Choices> = {}, table = ORDERS) => {
  const t = templateById(id)!;
  return { t, c: { ...initialChoices(t, table, TABLES), ...change } };
};
const build = (id: string, dialect: string, change: Partial<Choices> = {}, table = ORDERS) => {
  const { t, c } = choices(id, change, table);
  expect(t.problem?.(table, c, dialect)).toBeUndefined();
  return t.build(dialect, table, c);
};

describe('Insert templates - the steps they build', () => {
  it('are a category of three', () => {
    expect(TEMPLATES.filter((t) => t.category === 'insert').map((t) => t.id)).toEqual([
      'insert-row',
      'parent-children',
      'bulk-insert',
    ]);
  });

  it('leave out the key the database makes, and find the tables that refer to this one', () => {
    expect(generatedKey(ORDERS)).toBe('id');
    expect(choices('insert-row').c.columns).toEqual(['customer', 'note']);
    expect(childTables(ORDERS, TABLES)).toEqual([{ table: LINES, column: 'order_id', to: 'id' }]);
    expect(childTables(LINES, TABLES)).toEqual([]);
    const { c } = choices('parent-children');
    expect(c.child?.table).toBe(LINES);
    // neither its own id nor the one that points to the order: those are made
    expect(c.childColumns).toEqual(['sku', 'qty']);
  });

  it('inserts a row and gives its id back with RETURNING, typed parameters as the columns are', () => {
    const b = build('insert-row', 'postgres');
    expect(b.sql).toBe('');
    expect(b.steps).toEqual([
      {
        name: 'orders',
        sql: 'INSERT INTO orders (customer, note)\nVALUES (:customer, :note)\nRETURNING id',
        returns: 'one',
      },
    ]);
    expect(b.parameters).toEqual({
      customer: { type: 'str', required: true, description: "The new row's customer" },
      note: { type: 'str', required: false, description: "The new row's note" },
    });
    expect(b.name).toBe('orders_create');
    expect(b.tags).toEqual(['insert']);
  });

  it('gives the id back the way each database does', () => {
    expect(build('insert-row', 'h2').steps).toEqual([
      {
        name: 'orders',
        sql: 'SELECT id\nFROM FINAL TABLE (\n  INSERT INTO orders (customer, note)\n  VALUES (:customer, :note)\n)',
        returns: 'one',
      },
    ]);
    // MySQL and MariaDB: the id it made, read in the same transaction
    expect(build('insert-row', 'mysql').steps).toEqual([
      {
        name: 'insert_orders',
        sql: 'INSERT INTO orders (customer, note)\nVALUES (:customer, :note)',
        returns: 'none',
      },
      { name: 'orders', sql: 'SELECT id\nFROM orders\nWHERE id = LAST_INSERT_ID()', returns: 'one' },
    ]);
    // SQLite before 3.35 has no RETURNING: the row is read back, whatever its key is
    expect(build('insert-row', 'sqlite').steps).toEqual([
      {
        name: 'insert_orders',
        sql: 'INSERT INTO orders (customer, note)\nVALUES (:customer, :note)',
        returns: 'none',
      },
      { name: 'orders', sql: 'SELECT id\nFROM orders\nWHERE rowid = last_insert_rowid()', returns: 'one' },
    ]);
    // a generic JDBC database: no way the template can tell - it says how
    const jdbc = build('insert-row', 'jdbc');
    expect(jdbc.steps).toEqual([
      {
        name: 'orders',
        sql: 'INSERT INTO orders (customer, note)\nVALUES (:customer, :note)',
        returns: 'none',
      },
    ]);
    expect(jdbc.notes.join(' ')).toContain('OUTPUT INSERTED.id on SQL Server');
    // with the key given by the caller, the row is read back by it
    expect(build('insert-row', 'jdbc', { columns: ['id', 'customer'] }).steps!.at(-1)).toEqual({
      name: 'orders',
      sql: 'SELECT id\nFROM orders\nWHERE id = :id',
      returns: 'one',
    });
  });

  it('finds a SQLite row by a given key only when that key can’t be null', () => {
    const last = (nullable: boolean) => {
      const table: Table = {
        name: 'country',
        columns: [
          { name: 'code', type: 'text', primary_key: true, nullable },
          { name: 'name', type: 'text', nullable: false },
        ],
      };
      return build('insert-row', 'sqlite', { columns: ['code', 'name'] }, table).steps!.at(-1)!.sql;
    };
    // as in a table WITHOUT ROWID, which has no rowid to find the row by
    expect(last(false)).toBe('SELECT code\nFROM country\nWHERE code = :code');
    // id INTEGER PRIMARY KEY takes a null and makes the id: the value given wouldn't find the row
    expect(last(true)).toBe('SELECT code\nFROM country\nWHERE rowid = last_insert_rowid()');
  });

  it('refuses a database steps don’t run on', () => {
    const { t, c } = choices('insert-row');
    expect(t.problem!(ORDERS, c, 'clickhouse')).toMatch(/Inserts run as steps/);
    expect(t.problem!(ORDERS, c, 'trino')).toMatch(/not on this one/);
  });

  it('inserts a record, then each child with the new id, answered by the record', () => {
    const b = build('parent-children', 'postgres');
    expect(b.steps).toEqual([
      {
        name: 'orders',
        sql: 'INSERT INTO orders (customer, note)\nVALUES (:customer, :note)\nRETURNING id',
        returns: 'one',
      },
      {
        name: 'order_lines_rows',
        sql: 'INSERT INTO order_lines (order_id, sku, qty)\nVALUES (:orders.id, :item.sku, :item.qty)',
        returns: 'none',
        for_each: 'order_lines',
        as: 'item',
      },
    ]);
    expect(b.result).toBe('orders');
    expect(b.parameters.order_lines).toEqual({
      type: 'list',
      items: {
        sku: { type: 'str', required: true, description: 'sku' },
        qty: { type: 'int', required: true, description: 'qty' },
      },
      min_items: 0,
      max_items: 1000,
      required: false,
      description: 'The order_lines rows to add with it',
    });
    expect(b.name).toBe('orders_with_order_lines');
  });

  it('links the children by the id MySQL made, or by the one the caller gives', () => {
    const mysql = build('parent-children', 'mysql');
    expect(mysql.steps!.map((s) => s.name)).toEqual(['insert_orders', 'orders', 'order_lines_rows']);
    expect(mysql.steps![2]!.sql).toContain('VALUES (:orders.id, :item.sku, :item.qty)');
    expect(mysql.result).toBe('orders');

    const given = build('parent-children', 'jdbc', { columns: ['id', 'customer'] });
    expect(given.steps![given.steps!.length - 1]!.sql).toContain('VALUES (:id, :item.sku, :item.qty)');
  });

  it('asks a JDBC connection for the key, and a table with no children for none', () => {
    const { t, c } = choices('parent-children');
    expect(t.problem!(ORDERS, c, 'jdbc')).toMatch(/pick id in What the record gives/);
    expect(t.problem!(ORDERS, { ...c, childColumns: [] }, 'postgres')).toMatch(/at least one column/);
    const lone = choices('parent-children', {}, LINES);
    expect(lone.t.problem!(LINES, lone.c, 'postgres')).toMatch(/No table refers to order_lines/);
  });

  it('inserts many rows from a list, batched in one transaction', () => {
    const b = build('bulk-insert', 'sqlite', {}, LINES);
    expect(b.steps).toEqual([
      {
        name: 'insert_rows',
        sql: 'INSERT INTO order_lines (order_id, sku, qty)\nVALUES (:row.order_id, :row.sku, :row.qty)',
        returns: 'none',
        for_each: 'rows',
        as: 'row',
      },
    ]);
    expect(b.parameters.rows).toMatchObject({ type: 'list', min_items: 1, max_items: 1000, required: true });
    expect(b.notes[0]).toContain('no rows');
  });
});

describe('Insert templates - the screens', () => {
  const schema = () => ({
    truncated: false,
    tables: TABLES.map((t) => ({ ...t, type: 'table' })),
  });

  it('shows the steps, picks a child and its columns, and opens New API with them', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/connections/lite/schema': schema,
      'POST /api/v1/queries': () =>
        jsonResponse(
          {
            ...FILMS,
            name: 'orders_with_order_lines',
            latest_version: 1,
            versions: [version(1, 'published')],
          },
          201,
        ),
      'GET /api/v1/queries/orders_with_order_lines': () =>
        jsonResponse({ ...FILMS, name: 'orders_with_order_lines' }, 200, { ETag: ETAG }),
    });
    renderAt('/templates');
    await userEvent.click(await screen.findByRole('tab', { name: /Insert/ }));
    expect(screen.getAllByRole('article').map((a) => a.getAttribute('aria-label'))).toEqual([
      'Insert a row',
      'A record and its children',
      'Bulk insert',
    ]);
    await userEvent.click(screen.getByRole('link', { name: 'Use template: A record and its children' }));
    const steps = await screen.findByRole('list', { name: 'Steps' });
    expect(within(steps).getAllByRole('listitem')).toHaveLength(3);
    expect(steps).toHaveTextContent('WHERE rowid = last_insert_rowid()');
    expect(steps).toHaveTextContent('for each of order_lines, no rows');
    expect(screen.getByText('list of {sku, qty}, optional')).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'What it makes' })).toHaveTextContent(
      'QUERYAPIGATE_ALLOW_WRITES',
    );

    await userEvent.click(screen.getByRole('tab', { name: /^Its children/ }));
    expect(screen.getByRole('combobox', { name: 'Child table' })).toHaveValue('order_lines.order_id');
    await userEvent.click(
      within(screen.getByRole('group', { name: 'order_lines columns' })).getByRole('checkbox', {
        name: 'qty',
      }),
    );
    expect(steps).toHaveTextContent('VALUES (:orders.id, :item.sku)');

    await userEvent.click(screen.getByRole('button', { name: 'Open in New API →' }));
    const form = await screen.findByRole('form', { name: 'New API' });
    expect(within(form).getByLabelText('Filename')).toHaveValue('orders_with_order_lines');
    await userEvent.type(within(form).getByLabelText('Author'), 'bob');
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/queries')).toBe(true),
    );
    const body = calls.find((c) => c.method === 'POST' && c.path === '/api/v1/queries')!.body as Record<
      string,
      unknown
    >;
    expect(body.sql).toBeUndefined();
    expect(body.result).toBe('orders');
    expect(body.steps).toEqual([
      expect.objectContaining({ name: 'insert_orders', returns: 'none' }),
      expect.objectContaining({ name: 'orders', returns: 'one' }),
      expect.objectContaining({
        name: 'order_lines_rows',
        returns: 'none',
        for_each: 'order_lines',
        as: 'item',
        sql: 'INSERT INTO order_lines (order_id, sku)\nVALUES (:orders.id, :item.sku)',
      }),
    ]);
    expect(body.parameters).toMatchObject({ order_lines: { type: 'list', items: { sku: { type: 'str' } } } });
  });
});
