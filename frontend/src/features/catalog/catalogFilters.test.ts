import { describe, expect, it } from 'vitest';

import { summary } from '@/test/fixtures';

import {
  applyFilters,
  filterChoices,
  filterLabel,
  filtersFrom,
  withFilters,
  type CatalogRow,
} from './catalogFilters';

const NOW = Date.parse('2026-10-31T12:00:00Z');
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();

const row = (
  name: string,
  extra: Partial<Omit<CatalogRow, 'checks'>> & { checks?: Partial<CatalogRow['checks']> } = {},
): CatalogRow => {
  const { checks, ...rest } = extra;
  return {
    ...summary(name, 1, 1),
    status: 'Published',
    grants: null,
    mcp: 'Tool',
    ...rest,
    checks: { described: true, tagged: true, filed: true, published: true, ...checks },
  };
};

// films: published, filed in catalog, tagged, used today; rentals: a draft, in no collection, untagged, off MCP,
// never used; stores: a draft pending on another connection, used 20 days ago; an example used 40 days ago.
const ROWS: CatalogRow[] = [
  row('films', { tags: ['film'], last_used_at: daysAgo(0) }),
  row('rentals', {
    status: 'Draft',
    collection: null,
    mcp: 'Off MCP',
    checks: { tagged: false, filed: false, published: false },
  }),
  row('stores', {
    status: 'Draft pending',
    connection_name: 'pg',
    tags: ['film', 'store'],
    last_used_at: daysAgo(20),
  }),
  row('example_top', {
    example: true,
    collection: 'examples',
    query_type: 'mongo',
    last_used_at: daysAgo(40),
  }),
];
const names = (rows: CatalogRow[]) => rows.map((r) => r.name);

describe('catalog filters', () => {
  it('reads the filters the catalog knows from the URL, and writes them back keeping the rest', () => {
    const params = new URLSearchParams('status=Draft&tag=film&sort=name&bogus=1');
    expect(filtersFrom(params)).toEqual({ status: 'Draft', tag: 'film' });
    const next = withFilters(params, { status: undefined, collection: 'catalog', tag: 'film' });
    expect(next.toString()).toBe('tag=film&sort=name&bogus=1&collection=catalog');
    expect(params.get('status')).toBe('Draft'); // the given params aren't changed
  });

  it('lets through the rows every filter set allows', () => {
    const only = (f: Parameters<typeof applyFilters>[1]) => names(applyFilters(ROWS, f, NOW));
    expect(only({})).toEqual(['films', 'rentals', 'stores', 'example_top']);
    expect(only({ status: 'Draft' })).toEqual(['rentals']);
    expect(only({ collection: '-' })).toEqual(['rentals']);
    expect(only({ collection: 'catalog' })).toEqual(['films', 'stores']);
    expect(only({ connection: 'pg' })).toEqual(['stores']);
    expect(only({ type: 'mongo' })).toEqual(['example_top']);
    expect(only({ tag: 'film' })).toEqual(['films', 'stores']);
    expect(only({ tag: '-' })).toEqual(['rentals', 'example_top']);
    expect(only({ mcp: 'Off MCP' })).toEqual(['rentals']);
    expect(only({ checks: 'passed' })).toEqual(['films', 'stores', 'example_top']);
    expect(only({ checks: 'failed' })).toEqual(['rentals']);
    expect(only({ checks: 'filed' })).toEqual(['rentals']); // the "filed" check failed: not in a collection
    expect(only({ checks: 'nonsense' })).toEqual([]);
    expect(only({ used: '7d' })).toEqual(['films']);
    expect(only({ used: '30d' })).toEqual(['films', 'stores']);
    expect(only({ used: 'idle30' })).toEqual(['rentals', 'example_top']);
    expect(only({ used: 'never' })).toEqual(['rentals']);
    expect(only({ example: 'hide' })).toEqual(['films', 'rentals', 'stores']);
    expect(only({ example: 'only' })).toEqual(['example_top']);
    // together, each narrowing the others
    expect(only({ tag: 'film', used: '7d' })).toEqual(['films']);
    expect(only({ status: 'Bogus' })).toEqual([]);
  });

  it("counts each option's APIs given the other filters, not its own", () => {
    const choices = filterChoices(ROWS, { status: 'Published', tag: 'film' }, NOW);
    const counts = (key: string) =>
      Object.fromEntries(choices.find((c) => c.key === key)!.options.map((o) => [o.value, o.n]));
    // status leaves itself out: the film-tagged APIs are films (Published) and stores (Draft pending)
    expect(counts('status')).toEqual({ Published: 1, 'Draft pending': 1, Draft: 0 });
    // tag leaves itself out: the published APIs are films and the example
    expect(counts('tag')).toEqual({ film: 1, store: 0, '-': 1 });
    expect(counts('collection')).toEqual({ catalog: 1, examples: 0, '-': 0 });
  });

  it('offers the examples filter only with examples, and the connection filter only with a choice', () => {
    const keys = (rows: CatalogRow[], f = {}) => filterChoices(rows, f, NOW).map((c) => c.key);
    expect(keys(ROWS)).toEqual([
      'status',
      'collection',
      'connection',
      'type',
      'tag',
      'mcp',
      'checks',
      'used',
      'example',
    ]);
    const oneConnection = ROWS.filter((r) => r.connection_name === 'lite' && !r.example);
    expect(keys(oneConnection)).not.toContain('connection');
    expect(keys(oneConnection)).not.toContain('example');
    // set in the URL, the connection filter stays, so it can be changed back
    expect(keys(oneConnection, { connection: 'lite' })).toContain('connection');
  });

  it('keeps a value set in the URL that no API has as an option, so its select shows it', () => {
    const collection = filterChoices(ROWS, { collection: 'gone' }, NOW).find((c) => c.key === 'collection')!;
    expect(collection.options.at(-1)).toEqual({ value: 'gone', label: 'gone', n: 0 });
  });

  it("puts a set filter in words for its chip, with its option's label", () => {
    expect(filterLabel('status', 'Draft', ROWS)).toBe('Status: Draft - never published');
    expect(filterLabel('collection', '-', ROWS)).toBe('Collection: Not in a collection');
    expect(filterLabel('used', 'idle30', ROWS)).toBe('Last used: Not in 30 days, or never');
    expect(filterLabel('tag', 'gone', ROWS)).toBe('Tag: gone');
  });
});
