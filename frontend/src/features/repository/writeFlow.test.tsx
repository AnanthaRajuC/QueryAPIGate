import { fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { fakeBackend } from '@/test/fakeBackend';
import { FILMS, baseRoutes, version } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';
import type { QueryFlow, QueryVersion } from './api';
import { writeFlowModel } from './writeFlowModel';

// Query flow for an API that writes, or runs steps: which value goes into which column, what a later statement takes
// from an earlier one, and what the call gets back.

type Change = QueryFlow['changes'][number];
type Step = NonNullable<QueryFlow['steps']>[number];

const src = (table: string) => ({ catalog: null, schema: null, table });
const EMPTY: QueryFlow = {
  tables: [],
  sources: [],
  joins: [],
  formatted: null,
  error: null,
  columns: [],
  parameters: [],
  outputs: [],
  ctes: [],
  reads: [],
  clauses: [],
  changes: [],
};
/** A column set to a value, with the parameters written in it. */
const set = (name: string | null, value: string, sources: string[] = []) => ({
  name,
  value,
  sources,
  parameters: [...value.matchAll(/:([\w.]+)/g)].map((m) => m[1]!),
});
const change = (operation: string, table: string, more: Partial<Change> = {}): Change => ({
  operation,
  table,
  cte: null,
  schema: null,
  columns: [],
  where: [],
  conflict: null,
  rows: operation === 'INSERT' ? 1 : null,
  gives: [],
  ...more,
});
const step = (name: string, more: Partial<Step>): Step => ({
  ...EMPTY,
  name,
  writes: null,
  for_each: null,
  as: null,
  gives: [],
  ...more,
});

// A customer, their addresses, an older record retired, and a read that answers. A step is named as its table is.
const STEPS: QueryFlow = {
  ...EMPTY,
  links: [
    { from: 'customer', column: 'id', to: 'addresses' },
    { from: 'customer', column: 'id', to: 'saved' },
  ],
  steps: [
    step('customer', {
      writes: 'INSERT',
      gives: ['id'],
      sources: [src('customer')],
      changes: [change('INSERT', 'customer', { columns: [set('name', ':name')], gives: ['id'] })],
    }),
    step('addresses', {
      writes: 'INSERT',
      for_each: 'addresses',
      as: 'address',
      sources: [src('address')],
      changes: [
        change('INSERT', 'address', {
          columns: [set('customer_id', ':customer.id'), set('city', ':address.city')],
        }),
      ],
    }),
    step('retire', {
      writes: 'UPDATE',
      sources: [src('customer')],
      changes: [
        change('UPDATE', 'customer', {
          columns: [set('active', '0')],
          where: [{ text: 'id = :old_id', parameters: ['old_id'], sources: ['customer.id'] }],
        }),
      ],
    }),
    step('saved', {
      sources: [src('customer'), src('address')],
      parameters: [{ name: 'customer.id', clause: 'WHERE', text: 'c.id = :customer.id' }],
      gives: ['addresses', 'id'],
      outputs: [
        { name: 'id', sources: ['customer.id'], expression: null },
        { name: 'addresses', sources: [], expression: 'COUNT(a.id)' },
      ],
    }),
  ],
};
const STEPS_V = version(1, 'published', {
  sql: null,
  parameters: {
    name: { type: 'string', required: true },
    old_id: { type: 'integer', required: false },
    extra: { type: 'string', required: false },
    addresses: {
      type: 'array',
      required: false,
      items: { city: { type: 'string', required: true } },
      min_items: 0,
      max_items: 20,
    },
  },
  steps: [
    { name: 'customer', sql: 'INSERT INTO customer (name) VALUES (:name) RETURNING id', returns: 'one' },
    {
      name: 'addresses',
      sql: 'INSERT INTO address ...',
      returns: 'none',
      for_each: 'addresses',
      as: 'address',
    },
    { name: 'retire', sql: 'UPDATE customer ...', returns: 'none', max_affected_rows: 1 },
    { name: 'saved', sql: 'SELECT ...', returns: 'one' },
  ],
  result: 'saved',
  result_columns: {
    columns: [
      { name: 'id', kind: 'integer', db_type: 'INTEGER', nullable: true },
      { name: 'addresses', kind: 'unknown', db_type: null, nullable: true },
    ],
    source: 'describe',
    described_at: '2026-12-15T08:30:59+05:30',
    error: null,
  },
} as Partial<QueryVersion>);

const plainVersion = (parameters: QueryVersion['parameters'] = {}) =>
  version(1, 'published', { parameters, result_columns: null } as Partial<QueryVersion>);

describe('writeFlowModel', () => {
  it('joins each value to the column it goes into, and a new id to the steps that use it', () => {
    const m = writeFlowModel(STEPS, STEPS_V);
    expect(m.transaction).toBe(true);
    expect(m.edges).toEqual([
      { from: 'p:name', to: 'r:s:1:s0', kind: 'in' },
      { from: 'g:s:1.id', to: 'r:s:2:s0', kind: 'loop' },
      { from: 'p:addresses.city', to: 'r:s:2:s1', kind: 'in' },
      // the retired row's condition reads the table customer, not the step of that name: no line from its id
      { from: 'p:old_id', to: 'r:s:3:w0', kind: 'in' },
      { from: 'g:s:1.id', to: 'r:s:4:u0', kind: 'loop' },
      { from: 'g:s:4.id', to: 'o:0', kind: 'out' },
      { from: 'g:s:4.addresses', to: 'o:1', kind: 'out' },
    ]);
    expect(m.inputs.map((i) => [i.list, i.hint, i.fields.map((f) => [f.name, f.used])])).toEqual([
      [
        null,
        '',
        [
          ['name', true],
          ['old_id', true],
          ['extra', false],
        ],
      ],
      ['addresses', '0 to 20 items', [['city', true]]],
    ]);
    expect(m.statements[2]!.notes).toEqual(['changes at most 1 row, or the call is undone']);
    expect(m.statements[3]).toMatchObject({ writes: null, table: null, reads: ['customer', 'address'] });
    expect(m.outputs).toEqual([
      { id: 'o:0', name: 'id', type: 'integer' },
      { id: 'o:1', name: 'addresses', type: undefined },
    ]);
  });

  it('draws one statement, and says when it changes every row', () => {
    const all = writeFlowModel({ ...EMPTY, changes: [change('DELETE', 'film')] }, plainVersion());
    expect(all.statements[0]).toMatchObject({ writes: 'DELETE', table: 'film', everyRow: true });
    expect(all.transaction).toBe(false);
    expect(all.outputs).toEqual([]);
    const where = [{ text: 'id = :id', parameters: ['id'], sources: ['film.id'] }];
    const one = writeFlowModel({ ...EMPTY, changes: [change('DELETE', 'film', { where })] }, plainVersion());
    expect(one.statements[0]!.everyRow).toBe(false);
  });

  it('draws a writable CTE before what reads its new id, and a read that ends the statement', () => {
    const p = change('INSERT', 'person', { cte: 'p', columns: [set('name', ':name')], gives: ['id'] });
    const contact = change('INSERT', 'contact', {
      rows: null,
      columns: [set('person_id', 'p.id', ['p.id'])],
    });
    const two = writeFlowModel({ ...EMPTY, changes: [p, contact] }, plainVersion());
    expect(two.statements.map((s) => [s.name, s.table])).toEqual([
      ['p', 'person'],
      [null, 'contact'],
    ]);
    expect(two.edges).toContainEqual({ from: 'g:s:1.id', to: 'r:s:2:s0', kind: 'loop' });
    const read = writeFlowModel(
      {
        ...EMPTY,
        changes: [p],
        reads: ['p'],
        outputs: [{ name: 'id', sources: [], expression: null }],
      },
      plainVersion(),
    );
    expect(read.statements[1]).toMatchObject({ writes: null, rows: [{ label: 'reads', value: 'p' }] });
    expect(read.edges.map((e) => e.kind)).toEqual(['in', 'loop', 'out']);
  });

  it('takes a read’s values from its SQL where it can’t be analyzed, and marks one from the caller’s token', () => {
    const flow: QueryFlow = {
      ...EMPTY,
      steps: [step('saved', { error: "SQL analysis isn't available for 'h2' connections", gives: ['ID'] })],
    };
    const v = version(1, 'published', {
      parameters: { who: { type: 'string', required: true, from_claim: 'sub' } },
      steps: [{ name: 'saved', sql: 'SELECT id, n::text FROM t WHERE who = :who', returns: 'many' }],
      result_columns: null,
    } as Partial<QueryVersion>);
    const m = writeFlowModel(flow, v);
    expect(m.statements[0]!.rows.map((r) => r.value)).toEqual([':who']);
    expect(m.statements[0]!.error).toContain('h2');
    expect(m.inputs[0]!.fields[0]).toMatchObject({ claim: 'sub', used: true });
  });
});

describe('Query flow panel, for an API that writes', () => {
  const openFlow = async (tab: 'SQL' | 'Access', flow: QueryFlow = STEPS, v = STEPS_V) => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/queries/films': () => ({ ...FILMS, versions: [v] }),
      'GET /api/v1/queries/*/versions/*/flow': () => flow,
    });
    renderAt('/queries/films');
    const detail = await waitFor(() => {
      const el = document.getElementById('query-detail')!;
      expect(el.querySelector('.subtabs')).not.toBeNull();
      return el;
    });
    await userEvent.click(within(detail).getByRole('tab', { name: tab }));
    await userEvent.click(within(detail).getByRole('tab', { name: 'Query flow' }));
    await within(detail).findByRole('region', { name: 'The call sends' });
    return detail;
  };

  it('shows what goes in, each step in order, and what comes back', async () => {
    const detail = await openFlow('SQL');
    const steps = within(detail).getByRole('region', { name: 'Steps, in one transaction' });
    expect(within(steps).getByText('One transaction: every step is kept, or none is')).toBeInTheDocument();
    const second = within(steps).getByRole('listitem', { name: 'Step 2: addresses' });
    expect(second).toHaveTextContent(/^2INSERT into\s*address/);
    expect(second).toHaveTextContent('once for each of addresses, as address');
    expect(second).toHaveTextContent('customer_id:customer.id');
    expect(within(detail).getByRole('region', { name: 'The call sends' })).toHaveTextContent(
      'extrastring optional - not used',
    );
    expect(within(detail).getByRole('region', { name: 'The call gets back' })).toHaveTextContent('idinteger');
    expect(detail.querySelector('.qf-summary')).toHaveTextContent(
      '3 writes and 1 read · 3 values in · 1 list in · 2 columns back - point at a row to follow its value',
    );
  });

  it('lights where a value goes, and dims the rest', async () => {
    const detail = await openFlow('SQL');
    const row = (id: string) => detail.querySelector(`[data-wf="${id}"]`)!;
    fireEvent.mouseEnter(row('g:s:1.id'));
    expect(row('r:s:2:s0')).toHaveClass('on');
    expect(row('r:s:4:u0')).toHaveClass('on');
    expect(row('r:s:3:w0')).toHaveClass('dim');
    fireEvent.mouseLeave(row('g:s:1.id'));
    expect(row('r:s:3:w0')).not.toHaveClass('dim');
    // by keyboard, a step lights all that goes into it
    fireEvent.focus(within(detail).getByRole('listitem', { name: 'Step 3: retire' }));
    expect(row('p:old_id')).toHaveClass('on');
    expect(row('p:name')).toHaveClass('dim');
  });

  it('says when every row changes and nothing comes back, and ends at who can call it on the Access tab', async () => {
    const flow = { ...EMPTY, changes: [change('UPDATE', 'film', { columns: [set('rating', ':rating')] })] };
    const v = plainVersion({ rating: { type: 'string', required: true } });
    const detail = await openFlow('SQL', flow, v);
    expect(within(detail).getByText('It has no condition: it changes every row.')).toBeInTheDocument();
    expect(within(detail).getByRole('region', { name: 'The call gets back' })).toHaveTextContent('No rows');
    await userEvent.click(within(detail).getByRole('tab', { name: 'Access' }));
    await userEvent.click(within(detail).getByRole('tab', { name: 'Query flow' }));
    expect(await within(detail).findByRole('region', { name: 'Who can call it' })).toBeInTheDocument();
    expect(within(detail).queryByRole('region', { name: 'The call gets back' })).toBeNull();
  });
});
