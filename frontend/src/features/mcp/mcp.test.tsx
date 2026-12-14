import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

beforeEach(() => localStorage.clear());

const tool = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: `About ${name}`,
  kind: 'saved query',
  query: name,
  params: [],
  parameters: [],
  columns: [],
  read_only: true,
  destructive: false,
  approval: false,
  ...extra,
});

const EXECUTE_SQL = tool('execute_sql', {
  description: 'Run SQL',
  kind: 'ad-hoc',
  query: null,
  params: ['connection', 'sql'],
  parameters: [
    { name: 'connection', type: 'string', required: true, description: 'A connection' },
    { name: 'sql', type: 'string', required: true, description: 'One statement' },
  ],
});
const FILMS = tool('films', {
  description: 'All films',
  params: ['limit'],
  parameters: [{ name: 'limit', type: 'integer', required: false, description: 'How many' }],
  columns: [
    { name: 'film_id', type: 'integer', description: null },
    { name: 'title', type: 'string', description: 'Its title' },
  ],
});

const SERVER = {
  port: 8765,
  resource_url: null,
  oauth: false,
  auth_server: null,
  scope: null,
  role: null,
  role_claim: null,
  workspace_claim: null,
  max_rows: 200,
  writes: false,
};

const routes = () => ({
  ...baseRoutes(),
  'GET /api/v1/mcp/tools': () => ({ items: [EXECUTE_SQL, FILMS] }),
  'GET /api/v1/mcp/server': () => SERVER,
  'GET /api/v1/mcp/status': () => jsonResponse({ reachable: false, port: 8765, version: null }),
  'GET /api/v1/api-keys/partner/mcp-tools': () => ({ items: [FILMS] }),
  // A tool's sparkline counts only its MCP calls: the page fetches the window once, groups by query, and keeps
  // only mcp-transport runs - so films has two (the rest run is excluded).
  'GET /api/v1/history': () => ({
    items: [
      { executed_at: recent(1), status: 'success', transport: 'mcp', query: 'films' },
      { executed_at: recent(4), status: 'success', transport: 'mcp', query: 'films' },
      { executed_at: recent(2), status: 'success', transport: 'rest', query: 'films' },
    ],
    next_cursor: null,
  }),
});

const recent = (daysAgo: number) =>
  new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');

describe('MCP page', () => {
  it('shows the server above three tabs, how to connect a client, and this workspace’s tools', async () => {
    fakeBackend(routes());
    renderAt('/mcp');
    expect(await screen.findByRole('heading', { name: 'MCP server' })).toBeInTheDocument();
    // the strip: where clients connect (this host, the MCP port), how agents sign in, the row cap, writes
    const strip = document.querySelector<HTMLElement>('dl.mcp-strip')!;
    expect(strip).toHaveAttribute('aria-label', 'The MCP server');
    expect(await within(strip).findByText('http://localhost:8765/mcp/')).toBeInTheDocument();
    expect(strip).toHaveTextContent('Agents sign in withan API key');
    expect(strip).toHaveTextContent('A result holdsup to 200 rows');
    expect(strip).toHaveTextContent('Writesoff');
    // three tabs, the Overview first and open
    expect(
      within(screen.getByRole('tablist', { name: 'MCP server' }))
        .getAllByRole('tab')
        .map((t) => t.textContent?.replace(/\d+$/, '')),
    ).toEqual(['Overview', 'Tools', 'Connect a client']);
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    // Connect a client: a snippet per client, with this server's URL and a placeholder for the key's secret
    await userEvent.click(screen.getByRole('tab', { name: 'Connect a client' }));
    const connect = within(screen.getByRole('tabpanel', { name: 'Connect a client' }));
    expect(connect.getByLabelText('Claude Code configuration')).toHaveTextContent(
      'claude mcp add --transport http queryapigate http://localhost:8765/mcp/ \\ --header "X-API-Key: <your API key>"',
    );
    await userEvent.click(connect.getByRole('button', { name: 'VS Code' }));
    expect(connect.getByLabelText('VS Code configuration')).toHaveTextContent('"type": "http"');
    await userEvent.click(connect.getByRole('button', { name: 'curl' }));
    expect(connect.getByLabelText('curl configuration')).toHaveTextContent('"method":"tools/list"');
    // OAuth is off on this server: its choice can't be picked
    expect(connect.getByRole('button', { name: 'Sign in (OAuth)' })).toBeDisabled();
    expect(screen.queryByText('execute_sql')).toBeNull();
    // the Tools tab counts them, and lists them
    const toolsTab = screen.getByRole('tab', { name: /Tools/ });
    expect(await within(toolsTab).findByText('2')).toBeInTheDocument();
    await userEvent.click(toolsTab);
    expect(await screen.findByText('execute_sql')).toBeInTheDocument();
    expect(screen.getByText('films')).toBeInTheDocument();
    const sqlRow = screen.getByText('execute_sql').closest('tr') as HTMLElement;
    expect(sqlRow).toHaveTextContent('connection*, sql*'); // required ones starred
    expect(sqlRow).toHaveTextContent('built in');
    // The saved-query tool shows a sparkline of its MCP calls (2 mcp runs; the rest run is excluded).
    const filmsRow = screen.getByText('films').closest('tr') as HTMLElement;
    expect(
      await within(filmsRow).findByRole('img', { name: /films: 2 runs over 30 days/ }),
    ).toBeInTheDocument();
    // The built-in ad-hoc tool isn't tracked per tool.
    expect(within(sqlRow).getByTitle(/Built-in tool/)).toHaveTextContent('—');
  });

  it('opens a tool to what an agent is told of it: arguments, result columns, the query it runs', async () => {
    fakeBackend(routes());
    renderAt('/mcp?tab=tools');
    const films = await screen.findByRole('button', { name: /films/ });
    expect(films).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(films);
    expect(films).toHaveAttribute('aria-expanded', 'true');
    const args = within(screen.getByRole('region', { name: 'Arguments of films' }));
    expect(args.getByText('limit').closest('tr')).toHaveTextContent('limitintegeroptionalHow many');
    const result = within(screen.getByRole('region', { name: 'Result of films' }));
    expect(result.getByText('film_id').closest('li')).toHaveTextContent('film_id integer');
    expect(result.getByText('title').closest('li')).toHaveAttribute('title', 'Its title');
    expect(result.getByText(/up to 200 a call/)).toBeInTheDocument();
    expect(result.getByRole('link', { name: 'Open in API Repository' })).toHaveAttribute(
      'href',
      '/queries/films',
    );
    await userEvent.click(screen.getByRole('button', { name: /execute_sql/ }));
    expect(
      within(screen.getByRole('region', { name: 'Result of execute_sql' })).queryByRole('link'),
    ).toBeNull();
  });

  it('shows the tools one key’s agent is listed, kept in the URL', async () => {
    const { calls } = fakeBackend(routes());
    renderAt('/mcp?tab=tools');
    await screen.findByText('execute_sql');
    const seeAs = await screen.findByRole('combobox', { name: 'See as' });
    await within(seeAs).findByRole('option', { name: 'partner' });
    await userEvent.selectOptions(seeAs, 'key:partner');
    expect(await screen.findByText(/What tools\/list returns to an agent using key/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'partner' })).toHaveAttribute('href', '/api-keys/partner');
    expect(screen.queryByText('execute_sql')).toBeNull(); // no connection grant: no built-in tools
    expect(screen.getByText('films')).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/v1/api-keys/partner/mcp-tools')).toBe(true);
  });

  it('gives an overview: tools by collection, what agents used most, what is off MCP, and who calls each tool', async () => {
    const agent = (name: string, queries: Record<string, number>, adhoc: number, last: string) => ({
      agent: name,
      calls: Object.values(queries).reduce((n, c) => n + c, 0) + adhoc,
      rows: 0,
      errors: 0,
      masked_calls: 0,
      first_seen: last,
      last_seen: last,
      connections: ['lite'],
      queries,
      adhoc_calls: adhoc,
      refusals: {},
      top_statements: [],
      writes: 0,
    });
    const { calls } = fakeBackend({
      ...routes(),
      'GET /api/v1/usage/agents': () => ({
        since: '2026-10-03 12:00:00',
        until: '2026-10-04 12:00:00',
        sample_rate: 1,
        truncated: false,
        items: [
          agent('claude-desktop', { films: 3 }, 2, '2026-10-04 10:00:00'),
          agent('cursor', { films: 1 }, 0, '2026-10-04 09:00:00'),
        ],
      }),
    });
    renderAt('/mcp');
    const overview = within(await screen.findByRole('tabpanel', { name: 'Overview' }));
    // the catalog collection, granted to the partner key, with its tool; and the built-in tools
    const byCollection = within(overview.getByRole('region', { name: 'Tools by collection' }));
    expect(byCollection.getByText('catalog').closest('tr')).toHaveTextContent('catalog1 keyfilms');
    expect(byCollection.getByText('Built in').closest('tr')).toHaveTextContent('execute_sql');
    // the last 24 hours, by collection, as ranked bars
    const used = within(overview.getByRole('region', { name: 'Most used, last 24 hours' }));
    expect(await used.findByText('6')).toBeInTheDocument();
    expect(used.getByText(/by 2 agents/)).toBeInTheDocument();
    expect(used.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['catalog4', 'Ad-hoc SQL2']);
    expect(calls.find((c) => c.path === '/api/v1/usage/agents')!.search.get('hours')).toBe('24');
    // rentals is published but no tool: taken off MCP
    const off = within(overview.getByRole('region', { name: 'Taken off MCP' }));
    expect(off.getByRole('link', { name: 'rentals' }).closest('tr')).toHaveTextContent('off MCP');
    // each tool, how many agents called it - opened, which ones
    const agents = within(overview.getByRole('region', { name: 'Agents using each tool, last 24 hours' }));
    const films = agents.getByRole('button', { name: /films/ });
    expect(films.closest('tr')).toHaveTextContent(/^films▸24/);
    expect(agents.getByRole('button', { name: /execute_sql/ }).closest('tr')).toHaveTextContent(
      /^execute_sql▸12/,
    );
    expect(films).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(films);
    expect(films).toHaveAttribute('aria-expanded', 'true');
    expect(agents.getByRole('link', { name: 'claude-desktop' }).closest('tr')).toHaveTextContent(
      'claude-desktop3',
    );
    expect(agents.getByRole('link', { name: 'cursor' })).toHaveAttribute('href', '/agents');
    // the totals as tiles; another window asks for its hours
    const tiles = within(overview.getByRole('group', { name: "Agents' calls, last 24 hours" }));
    expect(tiles.getByText('Calls').closest('.stat-tile')).toHaveTextContent('Calls6by 2 agents');
    expect(tiles.getByText('Ad-hoc SQL').closest('.stat-tile')).toHaveTextContent('Ad-hoc SQL2');
    await userEvent.click(overview.getByRole('button', { name: '7 days' }));
    expect(await overview.findByRole('region', { name: 'Most used, last 7 days' })).toBeInTheDocument();
    expect(
      calls
        .filter((c) => c.path === '/api/v1/usage/agents')
        .at(-1)!
        .search.get('hours'),
    ).toBe('168');
  });

  it('says why calls failed or were refused', async () => {
    fakeBackend({
      ...routes(),
      'GET /api/v1/usage/agents': () => ({
        since: '2026-10-03 12:00:00',
        until: '2026-10-04 12:00:00',
        sample_rate: 1,
        truncated: false,
        items: [
          {
            agent: 'cursor',
            calls: 5,
            rows: 40,
            errors: 3,
            masked_calls: 1,
            first_seen: null,
            last_seen: null,
            connections: [],
            queries: { films: 2 },
            adhoc_calls: 3,
            refusals: { table_not_allowed: 2, read_only: 1 },
            top_statements: [],
            writes: {},
          },
        ],
      }),
    });
    renderAt('/mcp');
    const why = within(await screen.findByRole('region', { name: 'Why calls failed or were refused' }));
    expect(why.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'table_not_allowed 2',
      'read_only 1',
    ]);
    const tiles = within(screen.getByRole('group', { name: "Agents' calls, last 24 hours" }));
    expect(tiles.getByText('Failed or refused').closest('.stat-tile')).toHaveTextContent('360% of calls');
  });

  it('checks the process only when asked, and names its version', async () => {
    let answer: unknown = { reachable: false, port: 8765, version: null };
    const { calls } = fakeBackend({ ...routes(), 'GET /api/v1/mcp/status': () => jsonResponse(answer) });
    renderAt('/mcp');
    expect(await screen.findByText('Not checked yet')).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/v1/mcp/status')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('Not reachable on port 8765')).toBeInTheDocument();
    answer = { reachable: true, port: 8765, version: null };
    await userEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('Something else answers on port 8765')).toBeInTheDocument();
    answer = { reachable: true, port: 8765, version: '9.9.9' }; // the Console's own version
    await userEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('Running, v9.9.9')).toBeInTheDocument();
    answer = { reachable: true, port: 8765, version: '1.0.0' };
    await userEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText(/the Console runs v9\.9\.9/)).toBeInTheDocument();
  });

  it('opens the Overview for the old Reachability tab', async () => {
    fakeBackend(routes());
    renderAt('/mcp?tab=reachability');
    expect(await screen.findByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
  });

  it('opens the tab the URL names', async () => {
    fakeBackend(routes());
    renderAt('/mcp?tab=tools');
    expect(await screen.findByText('execute_sql')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Tools/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('sorts and filters the tools', async () => {
    fakeBackend(routes());
    renderAt('/mcp?tab=tools');
    await screen.findByText('execute_sql');
    const names = () =>
      [...document.querySelectorAll('#mcp-tools tbody tr')].map(
        (r) => r.querySelector('td .mono')?.textContent,
      );
    // Parameters: most first on the second click
    const params = within(screen.getByRole('columnheader', { name: 'Parameters' })).getByRole('button');
    await userEvent.click(params);
    await userEvent.click(params);
    expect(names()).toEqual(['execute_sql', 'films']);
    await userEvent.type(screen.getByRole('searchbox', { name: 'Filter tools' }), 'saved query');
    expect(names()).toEqual(['films']);
  });
});
