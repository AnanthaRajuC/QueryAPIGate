import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend } from '@/test/fakeBackend';
import { apiKey, baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

import { buckets, identify, refusal } from './agentsModel';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

afterEach(() => vi.unstubAllGlobals());

const usage = (agent: Record<string, unknown>) => ({
  agent: 'x',
  calls: 0,
  rows: 0,
  errors: 0,
  masked_calls: 0,
  first_seen: '2026-10-10 09:12:44',
  last_seen: '2026-10-11 10:40:03',
  connections: [],
  queries: {},
  adhoc_calls: 0,
  refusals: {},
  top_statements: [],
  writes: { pending: 0, approved: 0, done: 0, failed: 0, rejected: 0, expired: 0 },
  ...agent,
});

const alice = usage({
  agent: 'jwt:alice',
  calls: 41,
  rows: 1830,
  errors: 3,
  masked_calls: 12,
  connections: ['examples'],
  queries: { example_top_films: 20 },
  adhoc_calls: 21,
  refusals: { mask_unresolvable: 2, table_not_allowed: 1 },
  top_statements: [
    {
      sql: 'SELECT first_name, email FROM customer LIMIT 2',
      sql_sha256: null,
      count: 9,
      rows: 18,
      errors: 0,
    },
  ],
});

const partner = usage({
  agent: 'partner',
  calls: 10,
  rows: 40,
  errors: 1,
  queries: { films: 10 },
  refusals: { too_many_concurrent: 1 },
  writes: { pending: 2, approved: 0, done: 1, failed: 0, rejected: 0, expired: 0 },
});

const shared = usage({
  agent: 'admin',
  calls: 4,
  rows: 4,
  errors: 1,
  adhoc_calls: 4,
  refusals: { read_only: 1 },
});

const report = (items: unknown[]) => ({
  since: '2026-10-10T10:42:07+00:00',
  until: '2026-10-11T10:42:07+00:00',
  sample_rate: 1,
  truncated: false,
  items,
});

describe('Agents', () => {
  it('lists each agent with who it signs in as, its totals and how its failures split, and opens one', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/usage/agents': () => report([alice, partner, shared]),
    });
    renderAt('/agents');
    const row = (await screen.findByRole('button', { name: 'jwt:alice' })).closest('tr')!;
    expect(row).toHaveTextContent('1,830');
    expect(within(row).getByText('Signed-in user')).toBeInTheDocument();
    expect(
      within(row).getByRole('img', {
        name: 'jwt:alice failed: mask_unresolvable × 2, table_not_allowed × 1',
      }),
    ).toBeInTheDocument();
    const adminRow = screen.getByRole('button', { name: 'admin' }).closest('tr')!;
    expect(within(adminRow).getByText(/The shared admin key/)).toHaveTextContent('⚠');
    const partnerRow = screen.getByRole('button', { name: 'partner' }).closest('tr')!;
    expect(within(partnerRow).getByText('API key')).toBeInTheDocument();

    const tiles = screen.getByRole('group', { name: 'Agents, last 24 hours' });
    expect(tiles).toHaveTextContent('⚠ 1 on a shared or full-rights credential');
    expect(within(tiles).getByText('55')).toBeInTheDocument();
    expect(within(tiles).getByRole('link', { name: 'approve or reject' })).toHaveAttribute(
      'href',
      '/approvals',
    );

    await userEvent.click(within(row).getByRole('button', { name: 'jwt:alice' }));
    expect(within(row).getByRole('button', { name: 'jwt:alice' })).toHaveAttribute('aria-expanded', 'true');
    const detail = screen.getByRole('region', { name: 'Agent jwt:alice' });
    await userEvent.click(within(detail).getByRole('tab', { name: /Tools used/ }));
    expect(within(detail).getByRole('link', { name: 'example_top_films' })).toHaveAttribute(
      'href',
      '/queries/example_top_films',
    );
    await userEvent.click(within(detail).getByRole('button', { name: 'execute_sql' }));
    expect(within(detail).getByText('9 calls · 18 rows')).toBeInTheDocument();
    await userEvent.click(within(detail).getByRole('tab', { name: /Failed or refused/ }));
    const refused = within(detail).getByRole('row', { name: /mask_unresolvable/ });
    expect(refused).toHaveTextContent('Refused by its grant');

    expect(calls.find((c) => c.path === '/api/v1/usage/agents')!.search.get('hours')).toBe('24');
    await userEvent.click(screen.getByRole('button', { name: '7 days' }));
    await waitFor(() =>
      expect(
        calls.filter((c) => c.path === '/api/v1/usage/agents').map((c) => c.search.get('hours')),
      ).toContain('168'),
    );
    expect(screen.getByRole('button', { name: '7 days' })).toHaveAttribute('aria-pressed', 'true');
  });

  it("opens the agent in the URL, reads its latest MCP calls from history, and links its key's tools", async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/api-keys': () => ({
        items: [
          apiKey('partner', { connections: [], collections: ['catalog'], expires_at: '2027-06-30 00:00:00' }),
        ],
      }),
      'GET /api/v1/api-keys/partner/mcp-tools': () => ({
        items: [{ name: 'films' }, { name: 'execute_sql' }],
      }),
      'GET /api/v1/usage/agents': () => report([partner]),
      'GET /api/v1/history': () => ({
        items: [
          {
            run_id: 'r1',
            executed_at: '2026-10-11 10:40:03',
            query: 'films',
            status: 'error',
            code: 'too_many_concurrent',
            rows: null,
            duration_ms: 3,
            transport: 'mcp',
          },
          {
            run_id: 'r2',
            executed_at: '2026-10-11 10:39:00',
            query: 'films',
            status: 'ok',
            rows: 4,
            duration_ms: 12,
            transport: 'mcp',
          },
          {
            run_id: 'r3',
            executed_at: '2026-10-11 10:38:00',
            query: 'rentals',
            status: 'ok',
            rows: 1,
            duration_ms: 5,
            transport: 'http',
          },
        ],
        next_cursor: null,
      }),
    });
    renderAt('/agents?agent=partner');
    const detail = await screen.findByRole('region', { name: 'Agent partner' });
    expect(await within(detail).findByText('API key')).toBeInTheDocument();
    expect(detail).toHaveTextContent('active, expires 2027-06-30');
    expect(await within(detail).findByText(/Its agent is listed 2 tools/)).toBeInTheDocument();
    expect(within(detail).getByRole('link', { name: 'See them' })).toHaveAttribute(
      'href',
      '/mcp?tab=tools&as=key%3Apartner',
    );
    const history = calls.find((c) => c.path === '/api/v1/history')!;
    expect(history.search.get('key')).toBe('partner');
    expect(history.search.get('since')).toBe('2026-10-10T10:42:07+00:00');

    await userEvent.click(within(detail).getByRole('tab', { name: /Latest calls/ }));
    const table = within(detail).getByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(within(table).getByText('too_many_concurrent')).toBeInTheDocument();
    expect(within(table).queryByText('rentals')).not.toBeInTheDocument();

    await userEvent.click(within(detail).getByRole('tab', { name: /Writes asked/ }));
    expect(within(detail).getByText('pending').parentElement).toHaveTextContent('2 pending');
  });

  it('says when the agent in the URL made no call in the window', async () => {
    fakeBackend({ ...baseRoutes(), 'GET /api/v1/usage/agents': () => report([partner]) });
    renderAt('/agents?agent=gone&window=7d');
    expect(await screen.findByText(/gone made no call in this window/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText(/gone made no call/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '7 days' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('says when history is sampled, and when nobody called', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/usage/agents': () => ({
        since: 'x',
        until: 'y',
        sample_rate: 0.25,
        truncated: false,
        items: [],
      }),
    });
    renderAt('/agents');
    expect(await screen.findByText('No agent called the MCP server in this window')).toBeInTheDocument();
    expect(screen.getByText(/keeps 25% of successful runs/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect a client' })).toHaveAttribute(
      'href',
      '/mcp?tab=connect',
    );
  });
});

describe('agentsModel', () => {
  it('names who an agent signs in as', () => {
    const keys = {
      old: apiKey('old', { expired: true }),
      off: apiKey('off', { active: false }),
      bot: apiKey('bot', { created_from_role: 'analyst' }),
    } as never;
    expect(identify('old', keys, [])).toMatchObject({ kind: 'key', state: 'expired' });
    expect(identify('off', keys, [])).toMatchObject({ kind: 'key', state: 'inactive' });
    expect(identify('bot', keys, [])).toMatchObject({
      label: 'API key, from role analyst',
      state: 'active, never expires',
      href: '/api-keys/bot',
    });
    expect(identify('jwt:alice', keys, [])).toMatchObject({ kind: 'user', label: 'Signed-in user' });
    expect(identify('admin', keys, []).warn).toBeTruthy();
    expect(identify('-', keys, [])).toMatchObject({ kind: 'open', label: 'No credential' });
    expect(identify('root', keys, ['root'])).toMatchObject({ kind: 'admin', href: '/administrators' });
    expect(identify('ghost', keys, [])).toMatchObject({ kind: 'unknown', label: 'A key since removed' });
    expect(identify('ghost', undefined, undefined).label).toBe('API key or administrator');
  });

  it('sorts refusal codes into kinds, unknown ones by their name', () => {
    expect(refusal('table_not_allowed').kind).toBe('grant');
    expect(refusal('param_required').kind).toBe('call');
    expect(refusal('quota_exceeded').kind).toBe('limit');
    expect(refusal('upstream_failed').kind).toBe('failed');
    expect(refusal('schema_not_allowed').kind).toBe('grant');
    expect(refusal('something_odd').kind).toBe('failed');
  });

  it('buckets runs across the window', () => {
    const run = (at: string, status = 'ok') => ({ executed_at: at, status }) as never;
    const bars = buckets(
      [run('2026-10-11T00:30:00Z'), run('2026-10-11T00:40:00Z', 'error'), run('2026-10-11T03:10:00Z')],
      '2026-10-11T00:00:00Z',
      '2026-10-11T04:00:00Z',
      4,
    );
    expect(bars.map((b) => [b.calls, b.failed])).toEqual([
      [2, 1],
      [0, 0],
      [0, 0],
      [1, 0],
    ]);
  });
});
