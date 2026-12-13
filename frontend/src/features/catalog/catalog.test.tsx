import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

// The fixture's APIs: films (published v1, a draft v2, in the catalog collection - granted to the partner key - and a
// tool) and rentals (published, in no collection, taken off MCP); neither has tags.
const routes = () => ({
  ...baseRoutes(),
  'GET /api/v1/mcp/tools': () => ({
    items: [{ name: 'films', description: 'All films', kind: 'saved query', params: [], read_only: true }],
  }),
});

const table = () =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>('.cat-table');
    // the APIs, their collections' grants and the tools list: all three loaded
    if (
      !el?.textContent?.includes('rentals') ||
      !el.textContent.includes('1 key') ||
      !el.textContent.includes('Tool')
    )
      throw new Error('not yet');
    return el;
  });
const row = (t: HTMLElement, name: string) => within(t).getByRole('link', { name }).closest('tr')!;
const headers = (t: HTMLElement) =>
  within(t)
    .getAllByRole('columnheader')
    .map((h) => h.textContent?.trim());

describe('API Catalog', () => {
  it('lists every API as a row: status, where it is filed and granted, MCP, and its checks', async () => {
    fakeBackend(routes());
    renderAt('/catalog');
    const t = await table();
    // a tab of the API area, beside API Repository and API Designer
    expect(screen.getByRole('navigation', { name: 'API' })).toHaveTextContent('API Catalog');
    expect(headers(t)).toEqual([
      'Identifier',
      'Details',
      'Status',
      'Description',
      'Tags',
      'Collection',
      'Granted to',
      'Connection',
      'Type',
      'Last update',
      'Created',
      'Last used',
      'MCP',
      'Has description',
      'Has tags',
      'Checks passed',
    ]);
    const films = row(t, 'films');
    expect(films).toHaveTextContent('Draft pending');
    expect(films).toHaveTextContent('catalog');
    expect(films).toHaveTextContent('1 key');
    expect(films).toHaveTextContent('Tool');
    expect(films).toHaveTextContent('75%'); // published, described, filed - no tags
    const rentals = row(t, 'rentals');
    expect(rentals).toHaveTextContent('Published');
    expect(rentals).toHaveTextContent('Off MCP');
    expect(rentals).toHaveTextContent('50%'); // published, described
    expect(within(t).getByRole('link', { name: 'films' })).toHaveAttribute('href', '/queries/films');
    // under the columns: how each splits, and how many pass each check
    const foot = t.querySelector('tfoot')!;
    expect(
      within(foot).getByRole('img', { name: 'Status: Published 1 · Draft pending 1' }),
    ).toBeInTheDocument();
    expect(foot).toHaveTextContent('100%'); // has description
    expect(foot).toHaveTextContent('0%'); // has tags
    expect(screen.getByText('2 APIs')).toBeInTheDocument();
  });

  it('searches, sorts, and shows the columns chosen - remembered in this browser', async () => {
    fakeBackend(routes());
    const first = renderAt('/catalog');
    const t = await table();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search APIs' }), 'off mcp');
    expect(within(t).queryByRole('link', { name: 'films' })).toBeNull();
    expect(screen.getByText('1 of 2 APIs')).toBeInTheDocument();
    await userEvent.clear(screen.getByRole('searchbox', { name: 'Search APIs' }));
    await userEvent.click(within(t).getByRole('button', { name: /Status/ }));
    expect(
      within(t)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(['films', 'rentals']);
    await userEvent.click(screen.getByRole('button', { name: 'Columns' }));
    const chooser = screen.getByRole('dialog', { name: 'Columns' });
    expect(within(chooser).getByRole('checkbox', { name: 'Identifier' })).toBeDisabled();
    await userEvent.click(within(chooser).getByRole('checkbox', { name: 'Description' }));
    await userEvent.click(within(chooser).getByRole('checkbox', { name: 'Endpoint' }));
    expect(headers(t)).not.toContain('Description');
    expect(headers(t)).toContain('Endpoint');
    first.unmount();
    renderAt('/catalog');
    expect(headers(await table())).toContain('Endpoint');
  });

  it('filters by status, collection and more - shown as chips, each removable, and counted per option', async () => {
    fakeBackend(routes());
    renderAt('/catalog');
    const t = await table();
    await userEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const panel = screen.getByRole('dialog', { name: 'Filters' });
    // each option counts the APIs it leaves; one connection, no examples: those filters aren't offered
    const status = within(panel).getByRole('combobox', { name: 'Status' });
    expect(within(status).getByRole('option', { name: 'Published (1)' })).toBeEnabled();
    expect(within(status).getByRole('option', { name: 'Draft - never published (0)' })).toBeDisabled();
    expect(within(panel).queryByRole('combobox', { name: 'Connection' })).toBeNull();
    expect(within(panel).queryByRole('combobox', { name: 'Examples' })).toBeNull();
    await userEvent.selectOptions(status, 'Published');
    expect(within(t).queryByRole('link', { name: 'films' })).toBeNull();
    expect(screen.getByText('1 of 2 APIs')).toBeInTheDocument();
    const chips = screen.getByRole('list', { name: 'Filters set' });
    expect(chips).toHaveTextContent('Status: Published');
    expect(screen.getByRole('button', { name: 'Filters, 1 set' })).toBeInTheDocument();
    // with status set, the collection counts are of the published APIs
    const collection = within(screen.getByRole('dialog', { name: 'Filters, 1 set' })).getByRole('combobox', {
      name: 'Collection',
    });
    expect(within(collection).getByRole('option', { name: 'catalog (0)' })).toBeDisabled();
    await userEvent.selectOptions(collection, '-');
    expect(chips).toHaveTextContent('Collection: Not in a collection');
    expect(screen.getByText('1 of 2 APIs')).toBeInTheDocument();
    await userEvent.click(within(chips).getByRole('button', { name: 'Remove Status: Published' }));
    expect(chips).not.toHaveTextContent('Status');
    expect(within(t).getByRole('link', { name: 'rentals' })).toBeInTheDocument();
    // the no-match row clears the search and the filters together
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search APIs' }), 'films');
    expect(t).toHaveTextContent('Nothing filtered here matches “films”.');
    await userEvent.click(within(t).getByRole('button', { name: 'Clear the search and filters' }));
    expect(screen.getByText('2 APIs')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Filters set' })).toBeNull();
  });

  it('starts from the filters in its URL, so a filtered catalog can be shared', async () => {
    fakeBackend(routes());
    renderAt('/catalog?mcp=Off+MCP&collection=-&sort=x');
    const t = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.cat-table');
      if (!el?.textContent?.includes('rentals')) throw new Error('not yet');
      return el;
    });
    expect(within(t).queryByRole('link', { name: 'films' })).toBeNull();
    const chips = screen.getByRole('list', { name: 'Filters set' });
    expect(chips).toHaveTextContent('Collection: Not in a collection');
    expect(chips).toHaveTextContent('MCP: Off MCP');
    await userEvent.click(within(chips).getByRole('button', { name: 'Clear filters' }));
    expect(await within(t).findByRole('link', { name: 'films' })).toBeInTheDocument();
  });

  it('says when no API matches the filters, and clears them', async () => {
    fakeBackend(routes());
    renderAt('/catalog?status=Draft');
    const message = await screen.findByText(/No API matches these filters\./);
    expect(screen.getByText('0 of 2 APIs')).toBeInTheDocument();
    await userEvent.click(within(message).getByRole('button', { name: 'Clear the filters' }));
    expect(await screen.findByText('2 APIs')).toBeInTheDocument();
  });

  it("opens an API's flow in a popup from its Details eye, and closes it back to the eye", async () => {
    fakeBackend(routes());
    renderAt('/catalog');
    const t = await table();
    const eye = within(row(t, 'films')).getByRole('button', { name: 'Details of films' });
    await userEvent.click(eye);
    const popup = screen.getByRole('dialog', { name: 'films' });
    // the served version's flow (films has a draft v2 too), the same boxes as the Flow Diagram tab, without full view
    expect(within(popup).getByText(/Version 1, the one served/)).toBeInTheDocument();
    const flow = within(await within(popup).findByRole('group', { name: 'Everything films touches' }));
    await userEvent.click(
      within(flow.getByRole('region', { name: 'Who calls' })).getByRole('button', { name: /partner/ }),
    );
    expect(
      within(within(popup).getByRole('complementary', { name: 'Inspector' })).getByRole('link', {
        name: 'Open in API Keys →',
      }),
    ).toHaveAttribute('href', '/api-keys/partner');
    expect(within(popup).queryByRole('button', { name: 'Full view' })).toBeNull();
    expect(document.body).not.toHaveClass('flow-full'); // the Flow Diagram tab opens in full view; the popup doesn't
    expect(within(popup).getByRole('link', { name: 'Open in API Repository' })).toHaveAttribute(
      'href',
      '/queries/films',
    );
    await userEvent.click(within(popup).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'films' })).toBeNull();
    await userEvent.click(eye);
    expect(
      within(screen.getByRole('dialog', { name: 'films' })).getByRole('button', { name: 'Close' }),
    ).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'films' })).toBeNull();
    expect(eye).toHaveFocus();
    // and with ×, for another API
    await userEvent.click(within(row(t, 'rentals')).getByRole('button', { name: 'Details of rentals' }));
    await userEvent.click(
      within(screen.getByRole('dialog', { name: 'rentals' })).getByRole('button', { name: 'Close' }),
    );
    expect(screen.queryByRole('dialog', { name: 'rentals' })).toBeNull();
  });

  it('downloads what is shown as CSV', async () => {
    fakeBackend(routes());
    renderAt('/catalog');
    await table();
    let blob: Blob | undefined;
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: (b: Blob) => {
        blob = b;
        return 'blob:catalog';
      },
      revokeObjectURL: () => {},
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
    expect(click).toHaveBeenCalled();
    const lines = (await blob!.text()).trim().split('\n');
    expect(lines[0]).toBe(
      'Identifier,Status,Description,Tags,Collection,Granted to,Connection,Type,Last update,Created,Last used,MCP,Has description,Has tags,Checks passed',
    );
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/^films,Draft pending,About films,,catalog,key:partner,lite,SQL,/);
    vi.unstubAllGlobals();
  });

  it('downloads what is shown as JSON, each value as it is', async () => {
    fakeBackend(routes());
    renderAt('/catalog');
    await table();
    let blob: Blob | undefined;
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: (b: Blob) => {
        blob = b;
        return 'blob:catalog';
      },
      revokeObjectURL: () => {},
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await userEvent.click(screen.getByRole('button', { name: 'Download JSON' }));
    expect(click).toHaveBeenCalled();
    expect(blob!.type).toBe('application/json');
    const items = JSON.parse(await blob!.text()) as Record<string, unknown>[];
    expect(items).toHaveLength(2);
    // the columns shown, in their order
    expect(Object.keys(items[0]!)).toEqual([
      'name',
      'status',
      'description',
      'tags',
      'collection',
      'granted_to',
      'connection',
      'type',
      'updated_at',
      'created_at',
      'last_used_at',
      'mcp',
      'has_description',
      'has_tags',
      'checks_passed_percent',
    ]);
    // lists, objects, numbers and true/false - not the CSV's text
    expect(items[0]).toMatchObject({
      name: 'films',
      status: 'Draft pending',
      tags: [],
      collection: 'catalog',
      granted_to: { roles: [], keys: ['partner'] },
      connection: 'lite',
      type: 'SQL',
      has_description: true,
      has_tags: false,
    });
    expect(typeof items[0]!.checks_passed_percent).toBe('number');
    vi.unstubAllGlobals();
  });
});
