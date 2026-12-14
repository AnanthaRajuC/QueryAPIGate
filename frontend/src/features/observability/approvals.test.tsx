import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

import { inPlace, literal, outcome, ruleText, statement, timeLeft } from './approvalsModel';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

afterEach(() => vi.unstubAllGlobals());

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString().replace(/\.\d+Z$/, 'Z');

const request = (extra = {}) => ({
  id: 'wr_7f3a9c',
  query: 'close_ticket',
  version: 1,
  caller: 'support-bot',
  status: 'pending',
  created_at: at(-3),
  expires_at: at(12),
  mode: 'approval',
  connection: 'helpdesk',
  sql: "UPDATE tickets SET status = :status WHERE id = :id AND note <> ':id'",
  arguments: { status: 'done', id: 42 },
  max_affected_rows: 1,
  decided_by: null,
  decided_via: null,
  decided_at: null,
  reason: null,
  result: null,
  ...extra,
});

const COUNTS = { pending: 2, approved: 0, running: 0, done: 1, failed: 1, rejected: 0, expired: 0 };

const failed = request({
  id: 'wr_failed',
  query: 'reassign_tickets',
  caller: 'helpdesk-bot',
  status: 'failed',
  decided_by: 'alice',
  decided_via: 'sso',
  decided_at: at(-2),
  result: { error: 'This write would have changed 2 rows', code: 'too_many_rows_affected' },
});

/** The list as the server filters it, by ?status=, with the counts of every status. */
const list =
  (items: ReturnType<typeof request>[]) =>
  ({ search }: { search: URLSearchParams }) => ({
    items: items.filter((r) => !search.get('status') || r.status === search.get('status')),
    next_cursor: null,
    counts: COUNTS,
  });

const element = (selector: string) =>
  waitFor(() => {
    const found = document.querySelector<HTMLElement>(selector);
    if (!found) throw new Error(`no ${selector} yet`);
    return found;
  });

describe('Approvals', () => {
  it('lists the writes waiting, and approves one after showing exactly what it will run', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/write-requests': list([
        request(),
        request({ id: 'wr_2', caller: 'admin', query: 'delete_ticket' }),
      ]),
      'GET /api/v1/write-requests/wr_7f3a9c': () => request(),
      'GET /api/v1/queries/close_ticket/versions/1': () => ({
        parameters: {
          id: { type: 'integer', min: 1, description: 'The ticket to close' },
          status: { type: 'string' },
        },
      }),
      'POST /api/v1/write-requests/wr_7f3a9c/approve': () =>
        request({ status: 'approved', decided_by: 'alice', decided_via: 'sso' }),
    });
    renderAt('/approvals');
    const row = await element('tr[data-request="wr_7f3a9c"]');
    expect(row).toHaveTextContent('support-bot');
    expect(row).toHaveTextContent('status = "done"');
    expect(row).toHaveTextContent('id = 42');
    expect(row).toHaveTextContent('UPDATE tickets · helpdesk');
    expect(row).toHaveTextContent(/expires in 1[12] min/);
    // the shared admin key asking is flagged
    expect(await element('tr[data-request="wr_2"]')).toHaveTextContent('⚠ The shared admin key');

    const tiles = screen.getByRole('group', { name: 'Write requests, last 30 days' });
    expect(within(tiles).getByText('the oldest for 3 min')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Failed 1' })).toBeInTheDocument();

    await userEvent.click(within(row).getByRole('button', { name: 'Review' }));
    const drawer = await element('#drawer');
    await waitFor(() => expect(drawer).toHaveTextContent('Waiting for a person'));
    const sql = within(drawer).getByLabelText('The SQL with these arguments');
    // each :name read in place - not the one inside a string literal
    expect(sql).toHaveTextContent("UPDATE tickets SET status = 'done' WHERE id = 42 AND note <> ':id'");
    expect(drawer).toHaveTextContent('UPDATE tickets on helpdesk');
    expect(drawer).toHaveTextContent('1 row - past that, rolled back');
    expect(await within(drawer).findByText('integer, ≥ 1')).toBeInTheDocument();
    expect(within(drawer).getByText('The ticket to close')).toBeInTheDocument();
    await userEvent.click(within(drawer).getByRole('button', { name: 'As saved' }));
    await waitFor(() => expect(drawer).toHaveTextContent('WHERE id = :id'));
    await userEvent.click(within(drawer).getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Approved - support-bot may run it now')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/approve'))).toBe(true);
  });

  it('switches status from the tabs, kept in the URL, and narrows to one agent', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/write-requests': list([request(), failed]),
    });
    renderAt('/approvals?status=failed');
    const row = await element('tr[data-request="wr_failed"]');
    expect(screen.getByRole('button', { name: 'Failed 1' })).toHaveAttribute('aria-pressed', 'true');
    expect(row).toHaveTextContent('too_many_rows_affected');
    expect(row).toHaveTextContent('approved by alice');
    expect(
      calls.some((c) => c.path === '/api/v1/write-requests' && c.search.get('status') === 'failed'),
    ).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: 'All 4' }));
    await element('tr[data-request="wr_7f3a9c"]');
    const again = await element('tr[data-request="wr_failed"]');
    await userEvent.click(within(again).getByRole('button', { name: 'helpdesk-bot' }));
    await waitFor(() => expect(document.querySelector('tr[data-request="wr_7f3a9c"]')).toBeNull());
    const chips = screen.getByRole('list', { name: 'Narrowed to' });
    expect(chips).toHaveTextContent('Agent: helpdesk-bot');
    await userEvent.click(within(chips).getByRole('button', { name: 'Remove Agent helpdesk-bot' }));
    await element('tr[data-request="wr_7f3a9c"]');
  });

  it('a decided request says what became of it, and what happened when', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/write-requests': list([failed]),
      'GET /api/v1/write-requests/wr_failed': () => failed,
    });
    renderAt('/approvals/wr_failed');
    const drawer = await element('#drawer');
    await waitFor(() =>
      expect(drawer).toHaveTextContent('then failed: This write would have changed 2 rows'),
    );
    expect(within(drawer).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    const steps = within(drawer)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(steps.some((s) => s?.startsWith('Asked by helpdesk-bot'))).toBe(true);
    expect(steps.some((s) => s?.startsWith('Approved by alice (sso)'))).toBe(true);
    expect(steps.some((s) => s?.startsWith('Failed - too_many_rows_affected'))).toBe(true);
    expect(within(drawer).getByRole('link', { name: 'What it did over MCP →' })).toHaveAttribute(
      'href',
      '/agents?agent=helpdesk-bot&window=7d',
    );
  });

  it('the link an agent hands out opens its request, and a rejection carries its reason', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/write-requests': () => ({ items: [], next_cursor: null, counts: COUNTS }),
      'GET /api/v1/write-requests/wr_7f3a9c': () => request(),
      'POST /api/v1/write-requests/wr_7f3a9c/reject': () => request({ status: 'rejected' }),
    });
    renderAt('/approvals/wr_7f3a9c');
    const drawer = await element('#drawer');
    await userEvent.type(await within(drawer).findByLabelText(/Reason/), 'Ticket 42 is still open');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/reject'))).toBe(true));
    expect(calls.find((c) => c.path.endsWith('/reject'))!.body).toEqual({
      reason: 'Ticket 42 is still open',
    });
  });

  it('a request with steps shows each step, the rows it may change, and the values earlier steps give', async () => {
    const steps = request({
      id: 'wr_steps',
      query: 'register_person',
      sql: null,
      max_affected_rows: null,
      arguments: { full_name: 'Ada', contacts: [{ kind: 'phone', value: '555' }] },
      steps: [
        {
          name: 'person',
          sql: 'INSERT INTO person (full_name) VALUES (:full_name) RETURNING id',
          returns: 'one',
          max_affected_rows: 1,
        },
        {
          name: 'contacts',
          sql: 'INSERT INTO contact (person_id, kind) VALUES (:person.id, :contact.kind)',
          returns: 'none',
          for_each: 'contacts',
          as: 'contact',
          max_affected_rows: 1000,
        },
        { name: 'saved', sql: 'SELECT * FROM person WHERE id = :person.id', returns: 'one' },
      ],
    });
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/write-requests': list([steps]),
      'GET /api/v1/write-requests/wr_steps': () => steps,
      'GET /api/v1/queries/register_person/versions/1': () => ({ parameters: {} }),
    });
    renderAt('/approvals');
    const row = await element('tr[data-request="wr_steps"]');
    expect(row).toHaveTextContent('INSERT person +1 · helpdesk');
    await userEvent.click(within(row).getByRole('button', { name: 'Review' }));
    const drawer = await element('#drawer');
    await waitFor(() => expect(drawer).toHaveTextContent('The steps - 3 in one transaction'));
    expect(drawer).toHaveTextContent('INSERT person, INSERT contact on helpdesk');
    expect(drawer).toHaveTextContent("each step's own ceiling");
    expect(drawer).toHaveTextContent('changes at most 1,000 rows');
    expect(drawer).toHaveTextContent('for each contact in contacts');
    const [first, second] = within(drawer).getAllByLabelText('The SQL with these arguments');
    expect(first).toHaveTextContent("VALUES ('Ada') RETURNING id");
    expect(second).toHaveTextContent('VALUES (:person.id, :contact.kind)');
    expect(second!.querySelectorAll('mark.missing')).toHaveLength(0);
    expect(second!.querySelectorAll('mark.earlier')).toHaveLength(2);
  });

  it('counts the writes waiting in the sidebar, for a role that may decide them', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/write-requests': () => ({ items: [request(), request({ id: 'wr_2' })] }),
    });
    renderAt('/');
    const nav = await screen.findByRole('tablist', { name: 'Sections' });
    // on Observability in the sidebar (no alerts are open, so writes waiting are its badge), and on its tab
    const observability = within(nav).getByRole('tab', { name: /^Observability/ });
    await waitFor(() => expect(observability).toHaveTextContent('Observability2'));
    expect(observability.querySelector('.count')).toHaveClass('attention', 'accent');
    await userEvent.click(observability);
    await userEvent.click(
      within(await screen.findByRole('navigation', { name: 'Observability' })).getByRole('link', {
        name: /Approvals/,
      }),
    );
    const tab = within(screen.getByRole('navigation', { name: 'Observability' })).getByRole('link', {
      name: /Approvals/,
    });
    await waitFor(() => expect(tab).toHaveTextContent('Approvals2'));
  });
});

describe('approvalsModel', () => {
  it('reads what a statement changes', () => {
    expect(statement("UPDATE tickets SET status = 'closed' WHERE id = :id")).toEqual({
      verb: 'UPDATE',
      table: 'tickets',
    });
    expect(statement('-- update x\nDELETE FROM "public"."tickets" WHERE id = :id')).toEqual({
      verb: 'DELETE',
      table: 'public.tickets',
    });
    expect(statement('INSERT OR IGNORE INTO notes (body) VALUES (:body)')).toEqual({
      verb: 'INSERT',
      table: 'notes',
    });
    expect(statement('CALL archive(:id)')).toEqual({ verb: 'CALL', table: null });
  });

  it('puts arguments in place of their :names, skipping literals, comments and casts', () => {
    const parts = inPlace("SELECT :a::text, ':a', /* :a */ :b, :c", { a: "it's", b: [1, 2] });
    expect(parts.map((p) => ('text' in p ? p.text : p.value)).join('')).toBe(
      "SELECT 'it''s'::text, ':a', /* :a */ (1, 2), :c",
    );
    expect(parts.filter((p) => 'name' in p && p.missing)).toHaveLength(1);
    // one statement reads :a.b as :a then ".b"; a step reads it as a value from an earlier step
    const plainParts = inPlace('SELECT :a.b', { a: 1 });
    expect(plainParts.map((p) => ('text' in p ? p.text : p.value)).join('')).toBe('SELECT 1.b');
    const stepParts = inPlace('SELECT :person.id, :a', { a: 1 }, true);
    expect(stepParts.map((p) => ('text' in p ? p.text : p.value)).join('')).toBe('SELECT :person.id, 1');
    expect(stepParts.filter((p) => 'name' in p && p.earlier)).toHaveLength(1);
    expect(literal(null)).toBe('NULL');
    expect(literal(true)).toBe('true');
  });

  it('says the time left, the outcome and a rule in words', () => {
    expect(timeLeft(Date.now() + 30_000, Date.now())).toBe('in 30 s');
    expect(timeLeft(Date.now() + 12 * 60_000, Date.now())).toBe('in 12 min');
    expect(timeLeft(Date.now() - 1000, Date.now())).toBeNull();
    expect(outcome(request({ status: 'done', result: { rows_affected: 3 } }) as never)).toBe(
      '3 rows changed',
    );
    expect(outcome(request({ status: 'expired' }) as never)).toBe('nobody decided in time');
    expect(outcome(request({ status: 'expired', decided_by: 'alice' }) as never)).toBe(
      'approved, not run in time',
    );
    expect(outcome(request({ status: 'rejected' }) as never)).toBe('no reason given');
    expect(ruleText({ type: 'string', max_length: 40 } as never)).toBe('string, at most 40 characters');
    expect(ruleText({ type: 'integer', min: 1, max: 9 } as never)).toBe('integer, 1 to 9');
    expect(ruleText({ type: 'array', items: 'integer' } as never)).toBe('list of integer');
  });
});
