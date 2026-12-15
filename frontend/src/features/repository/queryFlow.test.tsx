import { fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { fakeBackend } from '@/test/fakeBackend';
import { baseRoutes, version } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';
import type { QueryFlow, QueryVersion } from './api';
import { tableFacts } from './flowFacts';
import { queryFlowModel, related } from './queryFlowModel';

// The SQL and Access tabs' Query flow: tables (with the columns read), CTEs, joins, parameters, the query, and its
// result columns (SQL tab) or callers (Access tab) - and what lights up when a box is pointed at.

const TOP: QueryFlow = {
  tables: ['rental', 'film'],
  // sources come in the order the SQL text first names them - an alias can put a table first
  sources: [
    { catalog: null, schema: null, table: 'film' },
    { catalog: null, schema: null, table: 'rental' },
  ],
  joins: [{ left: 'rental', right: 'film', type: 'JOIN', on: 'f.film_id = r.film_id' }],
  formatted: null,
  error: null,
  columns: [
    { table: 'film', columns: ['title', 'category', 'film_id'] },
    { table: 'rental', columns: ['film_id'] },
  ],
  parameters: [
    { name: 'category', clause: 'WHERE', text: ':category IS NULL' },
    { name: 'category', clause: 'WHERE', text: 'f.category = :category' },
    { name: 'top_n', clause: 'WHERE', text: 'rank <= :top_n' },
  ],
  outputs: [
    { name: 'title', sources: ['film.title'], expression: null },
    { name: 'category', sources: ['film.category'], expression: null },
    { name: 'rentals', sources: [], expression: 'COUNT(*)' },
  ],
  ctes: [],
  reads: ['rental', 'film'],
  clauses: ['SUBQUERY', 'JOIN', 'WHERE', 'GROUP BY', 'WINDOW', 'ORDER BY'],
  changes: [],
};

const V = version(1, 'published', {
  parameters: { top_n: { type: 'integer', required: false }, category: { type: 'string', required: false } },
  result_columns: {
    columns: [
      { name: 'title', kind: 'string', db_type: 'TEXT', nullable: true },
      { name: 'category', kind: 'string', db_type: 'TEXT', nullable: true },
      { name: 'rentals', kind: 'unknown', db_type: null, nullable: true },
    ],
    source: 'describe',
    described_at: '2026-12-13T06:38:15+05:30',
    error: null,
  },
});

describe('queryFlowModel', () => {
  it('orders tables as the joins take them, lists what each is read for, and draws the lines', () => {
    const m = queryFlowModel(TOP, V)!;
    expect(m.tables.map((t) => [t.name, t.columns])).toEqual([
      ['rental', ['film_id']],
      ['film', ['title', 'category', 'film_id']],
    ]);
    expect(m.params.map((p) => [p.name, p.type, p.uses.length])).toEqual([
      ['top_n', 'integer', 1],
      ['category', 'string', 2],
    ]);
    // a type the describe couldn't tell is left out, not shown as "unknown"
    expect(m.outputs.map((o) => [o.name, o.kind])).toEqual([
      ['title', 'TEXT'],
      ['category', 'TEXT'],
      ['rentals', undefined],
    ]);
    expect(m.clauses).not.toContain('JOIN'); // drawn as a box of its own
    expect(m.edges).toEqual([
      { from: 't:rental', to: 'j:0' },
      { from: 't:film', to: 'j:0' },
      { from: 'j:0', to: 'q' },
      { from: 'p:top_n', to: 'q', param: true },
      { from: 'p:category', to: 'q', param: true },
      { from: 'q', to: 'o:0' },
      { from: 'q', to: 'o:1' },
      { from: 'q', to: 'o:2' },
    ]);
  });

  it('lights the way of what is pointed at', () => {
    const m = queryFlowModel(TOP, V)!;
    // a result column: the table columns it comes from, and their way to the query
    const title = related(m, 'o:0')!;
    expect([...title.ids].sort()).toEqual(['j:0', 'o:0', 'q', 't:film']);
    expect([...title.columns]).toEqual(['film.title']);
    // COUNT(*): computed over every row the query reads
    expect([...related(m, 'o:2')!.ids].sort()).toEqual(['j:0', 'o:2', 'q', 't:film', 't:rental']);
    // a table's column: the result columns made from it
    expect([...related(m, 'c:film.category')!.ids].sort()).toEqual(['j:0', 'o:1', 'q', 't:film']);
    // a table: where its rows go, the result columns made from its columns, and those computed over every row
    expect([...related(m, 't:rental')!.ids].sort()).toEqual(['j:0', 'o:2', 'q', 't:rental']);
    expect([...related(m, 't:film')!.ids].sort()).toEqual(['j:0', 'o:0', 'o:1', 'o:2', 'q', 't:film']);
    expect([...related(m, 'p:top_n')!.ids].sort()).toEqual(['p:top_n', 'q']);
    expect(related(m, 'q')).toBeNull(); // the query itself: everything stays lit
  });

  it('runs a table a CTE reads through the CTE, beside it', () => {
    const flow: QueryFlow = {
      ...TOP,
      tables: ['busy', 'rental', 'customer'],
      sources: [
        { catalog: null, schema: null, table: 'customer' },
        { catalog: null, schema: null, table: 'rental' },
      ],
      joins: [{ left: 'busy', right: 'customer', type: 'JOIN', on: 'c.id = b.customer_id' }],
      ctes: [{ name: 'busy', reads: ['rental'] }],
      reads: ['busy', 'customer'],
      columns: [],
      outputs: [],
      parameters: [],
    };
    const m = queryFlowModel(flow, version(1, 'published'))!;
    expect(m.tables.map((t) => t.name)).toEqual(['rental', 'customer']);
    expect(m.ctes.map((c) => c.id)).toEqual(['cte:busy']);
    expect(m.edges.filter((e) => !e.param && e.to !== 'q' && !e.from.startsWith('q'))).toEqual([
      { from: 't:rental', to: 'cte:busy' },
      { from: 'cte:busy', to: 'j:0' },
      { from: 't:customer', to: 'j:0' },
    ]);
  });

  it("names a SELECT *'s described columns after its one table", () => {
    const flow: QueryFlow = {
      ...TOP,
      tables: ['orders'],
      sources: [{ catalog: null, schema: 'sales', table: 'orders' }],
      joins: [],
      outputs: [{ name: '*', sources: ['orders.*'], expression: null }],
    };
    const described = queryFlowModel(flow, V)!;
    expect(described.tables[0]!.schema).toBe('sales');
    expect(described.outputs.map((o) => o.sources)).toEqual([
      ['orders.title'],
      ['orders.category'],
      ['orders.rentals'],
    ]);
    const undescribed = queryFlowModel(
      flow,
      version(1, 'published', { result_columns: null } as Partial<QueryVersion>),
    )!;
    expect(undescribed.outputs).toEqual([]);
    expect(undescribed.starOf).toEqual(['orders']);
  });

  it('has nothing to draw with no tables', () => {
    expect(queryFlowModel({ ...TOP, tables: [], sources: [], ctes: [] }, V)).toBeNull();
  });
});

describe('the Flow board', () => {
  it('lists the columns a table is read for in its Inspector facts', () => {
    expect(tableFacts('film', TOP.joins, ['title', 'film_id'])[0]).toEqual({
      title: 'Table',
      rows: [
        ['Name', 'film'],
        ['Columns it reads', 'title, film_id'],
      ],
    });
    expect(tableFacts('film', [])[0]!.rows).toEqual([['Name', 'film']]);
  });
});

describe('Query flow panel', () => {
  const openFlow = async (tab: 'SQL' | 'Access') => {
    fakeBackend({ ...baseRoutes(), 'GET /api/v1/queries/*/versions/*/flow': () => TOP });
    renderAt('/queries/films');
    const detail = await waitFor(() => {
      const el = document.getElementById('query-detail')!;
      expect(el.querySelector('.subtabs')).not.toBeNull();
      return el;
    });
    await userEvent.click(within(detail).getByRole('tab', { name: tab }));
    await userEvent.click(within(detail).getByRole('tab', { name: 'Query flow' }));
    return within(detail)
      .findByRole('region', { name: 'The query' })
      .then(() => detail);
  };

  it('draws the lanes, the boxes in them, and says what it found', async () => {
    const detail = await openFlow('SQL');
    const lane = (name: string) => within(within(detail).getByRole('region', { name }));
    expect(lane('Tables').getByText('rental')).toBeInTheDocument();
    expect(lane('Tables').getByText('category')).toHaveClass('qf-chip');
    expect(lane('Joins, parameters').getByText('on f.film_id = r.film_id')).toBeInTheDocument();
    expect(lane('Joins, parameters').getByText('f.category = :category')).toBeInTheDocument();
    expect(lane('The query').getByText('groups')).toBeInTheDocument();
    expect(lane('Result columns').getByText('= COUNT(*)')).toBeInTheDocument();
    expect(lane('Result columns').getByText('from film.title')).toBeInTheDocument();
    // film_id is declared on the query, though this SQL doesn't use it
    expect(detail.querySelector('.qf-summary')).toHaveTextContent(
      '2 tables · 4 columns read · 1 join · 3 parameters · 3 result columns - point at a box to follow its data',
    );
    expect(lane('Joins, parameters').getByText('not found in the SQL')).toBeInTheDocument();
  });

  it('lights the way of a box pointed at, and dims the rest', async () => {
    const detail = await openFlow('SQL');
    const box = (id: string) => detail.querySelector(`[data-qf="${id}"]`)!;
    fireEvent.mouseEnter(box('o:0'));
    expect(box('o:0')).toHaveClass('on');
    expect(box('t:film')).toHaveClass('on');
    expect(box('t:rental')).toHaveClass('dim');
    expect(box('p:top_n')).toHaveClass('dim');
    expect(within(box('t:film') as HTMLElement).getByText('title')).toHaveClass('on');
    fireEvent.mouseLeave(box('o:0'));
    expect(box('t:rental')).not.toHaveClass('dim');
    // and by keyboard
    fireEvent.focus(box('p:top_n'));
    expect(box('p:top_n')).toHaveClass('on');
    expect(box('o:0')).toHaveClass('dim');
  });

  it('ends at who can call it on the Access tab', async () => {
    const detail = await openFlow('Access');
    expect(within(detail).getByRole('region', { name: 'Who can call it' })).toBeInTheDocument();
    expect(within(detail).queryByRole('region', { name: 'Result columns' })).toBeNull();
  });
});
