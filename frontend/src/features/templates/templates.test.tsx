import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { ETAG, FILMS, baseRoutes, version } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

import {
  TEMPLATES,
  ident,
  initialChoices,
  paramName,
  recentTemplates,
  templateById,
  type Table,
} from './templates';

vi.mock('@/components/SqlEditor', () => ({
  SqlEditor: ({ value, onChange, id }: { value: string; onChange?: (v: string) => void; id?: string }) => (
    <textarea id={id} aria-label="SQL" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

const ORDERS: Table = {
  name: 'orders',
  schema: 'sales',
  description: 'One row per order',
  columns: [
    { name: 'id', type: 'bigint', primary_key: true },
    { name: 'customer_email', type: 'text', description: 'Who ordered' },
    { name: 'status', type: 'text' },
    { name: 'amount', type: 'numeric(10,2)' },
    { name: 'ordered_at', type: 'timestamp' },
  ],
};

const build = (id: string, dialect = 'postgres', table = ORDERS, change = {}) => {
  const t = templateById(id)!;
  return t.build(dialect, table, { ...initialChoices(t, table), ...change });
};

describe('API templates - the SQL they build', () => {
  it('has the seventeen templates, each with a unique id', () => {
    expect(TEMPLATES).toHaveLength(17);
    expect(new Set(TEMPLATES.map((t) => t.id)).size).toBe(17);
  });

  it('pages a list with a keyset on the primary key, never by offset', () => {
    const b = build('paginated-list');
    expect(b.sql).toBe('SELECT *\nFROM sales.orders');
    expect(b.keyset).toEqual(['id']);
    expect(b.name).toBe('orders_list');
  });

  it('keeps the keyset columns in the result, and orders by a column then the key', () => {
    const b = build('paginated-list', 'postgres', ORDERS, {
      columns: ['status'],
      order: 'ordered_at',
      descending: true,
    });
    expect(b.keyset).toEqual(['ordered_at desc', 'id']);
    expect(b.sql).toBe('SELECT id, status, ordered_at\nFROM sales.orders');
  });

  it('refuses to page a table with no primary key until a column is picked', () => {
    const table = { ...ORDERS, columns: ORDERS.columns.map((c) => ({ ...c, primary_key: false })) };
    const t = templateById('paginated-list')!;
    expect(t.problem!(table, { ...initialChoices(t, table), order: '' })).toMatch(/no primary key/);
    expect(t.problem!(table, initialChoices(t, table))).toBeUndefined(); // the first column, picked for you
  });

  it('looks a row up by a required, typed parameter', () => {
    const b = build('lookup');
    expect(b.sql).toBe('SELECT *\nFROM sales.orders\nWHERE id = :id');
    expect(b.parameters).toEqual({ id: { type: 'int', required: true, description: 'The id to look up' } });
    expect(b.notes).toEqual([]);
  });

  it('makes each search filter an optional parameter bound as NULL when left out', () => {
    const b = build('search', 'postgres', ORDERS, { filters: ['status', 'amount'] });
    expect(b.sql).toContain(
      'WHERE (:status IS NULL OR status = :status)\n  AND (:amount IS NULL OR amount = :amount)',
    );
    expect(b.parameters.amount).toMatchObject({ type: 'float', required: false });
    expect(b.keyset).toEqual(['ordered_at desc', 'id']); // newest first, by default
  });

  it('caches a KPI for a minute and a time series for five', () => {
    expect(build('kpi').sql).toBe('SELECT COUNT(*) AS value\nFROM sales.orders');
    expect(build('kpi').extra).toEqual({ cache_ttl: 60 });
    expect(build('kpi', 'postgres', ORDERS, { measure: 'sum:amount' }).sql).toContain('SUM(amount) AS value');
    const series = build('time-series');
    expect(series.extra).toEqual({ cache_ttl: 300 });
    expect(series.sql).toContain('CAST(ordered_at AS DATE) AS day');
    expect(series.parameters.date_from).toMatchObject({
      type: 'str',
      pattern: String.raw`\d{4}-\d{2}-\d{2}`,
    });
    // SQLite keeps dates as text
    expect(build('time-series', 'sqlite').sql).toContain('date(ordered_at) AS day');
  });

  it('masks personal columns for a partner, limits the runs and puts it in a collection', () => {
    const b = build('partner-feed');
    expect(b.mask).toEqual([{ column: 'customer_email', action: 'mask' }]);
    expect(b.extra).toEqual({ rate_limit: '60/minute' });
    expect(b.collection).toBe('partner');
  });

  it('describes an agent tool from the schema, and says which columns still need a description', () => {
    const b = build('agent-tool');
    expect(b.description).toBe('One row per order');
    expect(b.extra).toEqual({ columns: { customer_email: 'Who ordered' } });
    expect(b.notes.join(' ')).toContain('No description yet for id, status, amount, ordered_at');
  });

  it('exports every row, or only what changed since a day', () => {
    expect(build('nightly-export').parameters).toEqual({});
    const since = build('nightly-export', 'postgres', ORDERS, { date: 'ordered_at' });
    expect(since.sql).toContain('WHERE (:since IS NULL OR ordered_at >= :since)');
    expect(since.parameters.since).toMatchObject({ required: false });
  });

  it('quotes only what needs quoting, as the dialect does', () => {
    expect(ident('postgres', 'status')).toBe('status');
    expect(ident('postgres', 'Order Date')).toBe('"Order Date"');
    expect(ident('mysql', 'order-date')).toBe('`order-date`');
    expect(paramName('Order Date')).toBe('order_date');
    expect(paramName('1st')).toBe('p_1st');
    const table = { ...ORDERS, schema: 'public', name: 'Line Items' };
    expect(build('kpi', 'postgres', table).sql).toBe('SELECT COUNT(*) AS value\nFROM "Line Items"');
  });
});

describe('API templates - the screens', () => {
  it('lists the templates by kind and filters them', async () => {
    fakeBackend(baseRoutes());
    renderAt('/templates');
    expect(await screen.findAllByRole('article')).toHaveLength(17);
    await userEvent.click(screen.getByRole('tab', { name: /For agents/ }));
    expect(screen.getAllByRole('article').map((a) => a.getAttribute('aria-label'))).toEqual(['Agent tool']);
    await userEvent.click(screen.getByRole('tab', { name: /All/ }));
    await userEvent.type(screen.getByLabelText('Filter templates'), 'mask');
    expect(screen.getAllByRole('article').map((a) => a.getAttribute('aria-label'))).toEqual(['Partner feed']);
    await userEvent.clear(screen.getByLabelText('Filter templates'));
    await userEvent.type(screen.getByLabelText('Filter templates'), 'zzz');
    expect(screen.getByText('No template matches “zzz”')).toBeInTheDocument();
  });

  it('builds a KPI on a table and opens New API with it, cache included', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'POST /api/v1/queries': () =>
        jsonResponse(
          { ...FILMS, name: 'film_count', latest_version: 1, versions: [version(1, 'published')] },
          201,
        ),
      'GET /api/v1/queries/film_count': () =>
        jsonResponse({ ...FILMS, name: 'film_count' }, 200, { ETag: ETAG }),
    });
    renderAt('/templates');
    await userEvent.click(await screen.findByRole('link', { name: 'Use template: KPI tile' }));
    const sql = await screen.findByLabelText('SQL');
    expect(sql).toHaveTextContent('SELECT COUNT(*) AS value FROM film');
    await userEvent.click(screen.getByRole('button', { name: 'Open in New API →' }));

    const form = await screen.findByRole('form', { name: 'New API' });
    expect(within(form).getByLabelText('Filename')).toHaveValue('film_count');
    expect(within(form).getByLabelText('Default connection')).toHaveValue('lite');
    expect(within(form).getByLabelText('SQL')).toHaveValue('SELECT COUNT(*) AS value\nFROM film');
    expect(document.getElementById('newapi-summary')).toHaveTextContent('Cache60 s');
    expect(within(form).getByRole('list', { name: 'Worth a second look' })).toHaveTextContent(
      'From the KPI tile template.',
    );
    expect(screen.getByRole('link', { name: '← KPI tile' })).toHaveAttribute('href', '/templates/kpi');
    await userEvent.type(within(form).getByLabelText('Author'), 'bob');
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/queries')).toBe(true),
    );
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/queries')!.body).toMatchObject({
      name: 'film_count',
      author: 'bob',
      cache_ttl: 60,
      tags: ['kpi', 'dashboard'],
      publish: true,
    });
    expect(recentTemplates().map((t) => t.id)).toEqual(['kpi']);
    await waitFor(() => expect(screen.queryByRole('form', { name: 'New API' })).toBeNull());
  });

  it('asks for a filter before a search can be made', async () => {
    fakeBackend(baseRoutes());
    renderAt('/templates/search');
    await userEvent.click(await screen.findByRole('tab', { name: /^What a caller may filter on/ }));
    const filters = screen.getByRole('group', { name: 'Filters' });
    const title = within(filters).getByRole('checkbox', { name: /title/ });
    // the first two columns that aren't a primary key, picked for you (this table marks none)
    expect(title).toBeChecked();
    await userEvent.click(title);
    await userEvent.click(within(filters).getByRole('checkbox', { name: /film_id/ }));
    expect(screen.getByText('Pick at least one column a caller may filter on.')).toHaveAttribute(
      'role',
      'status',
    );
    expect(screen.getByRole('button', { name: 'Open in New API →' })).toBeDisabled();
  });

  it('loads one example scenario, and says which are in', async () => {
    let scenarios: string[] = [];
    const status = () => ({
      loaded: false,
      partial: scenarios.length > 0,
      scenarios,
      connection: null,
      queries: [],
      roles: [],
      keys: [],
      collections: [],
      workspace: null,
    });
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/examples': status,
      'POST /api/v1/examples': () => {
        scenarios = ['examples-partner'];
        return {
          added: {
            connection: true,
            queries: ['example_film_lookup', 'example_film_search'],
            roles: [],
            keys: [],
            workspace: {
              name: 'example-stores',
              workspace: false,
              connection: false,
              queries: [],
              roles: [],
              keys: [],
              members: [],
            },
          },
          key_secrets: {},
          admin_tokens: {},
          status: status(),
        };
      },
    });
    renderAt('/templates?tab=scenarios');
    await userEvent.click(await screen.findByRole('button', { name: 'Load scenario: Partner API' }));
    expect(await screen.findByText('Loaded Partner API: 2 APIs')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/examples')!.body).toEqual({
      scenarios: ['examples-partner'],
    });
    expect(await screen.findByRole('button', { name: 'Open: Partner API' })).toBeInTheDocument();
  });

  it('says on the API Repository that some examples are loaded, and loads the rest', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/examples': () => ({
        loaded: false,
        partial: true,
        scenarios: ['examples-partner'],
        connection: 'examples',
        queries: ['example_film_lookup', 'example_film_search'],
        roles: ['example-partner'],
        keys: ['example-partner'],
        collections: ['examples-partner'],
        workspace: null,
      }),
      'POST /api/v1/examples': () => ({}),
    });
    renderAt('/queries/films');
    const strip = await waitFor(() => {
      const el = document.getElementById('examples-strip');
      if (!el || el.hidden) throw new Error('not shown yet');
      return el;
    });
    expect(strip).toHaveTextContent('Some of the example APIs are loaded: 1 scenario of 6, 2 queries.');
    await userEvent.click(within(strip).getByRole('button', { name: 'Load the rest' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/examples')).toBe(true),
    );
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/examples')!.body).toBeUndefined();
  });
});
