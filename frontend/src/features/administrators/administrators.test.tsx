import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

afterEach(() => vi.unstubAllGlobals());

const OWNER_CAPS = ['admins.read', 'admins.write', 'access.read', 'observe', 'queries.read', 'self'];

const admin = (name: string, role: string | null, extra = {}) => ({
  name,
  role,
  email: null,
  active: true,
  created_at: '2026-10-05 09:00:00',
  created_by: 'admin',
  last_seen_at: null,
  tokens: 1,
  workspaces: {},
  ...extra,
});

const token = (id: string, adminName: string, extra = {}) => ({
  id,
  admin: adminName,
  label: 'laptop',
  created_at: '2026-10-05 09:00:00',
  expires_at: '2027-01-03',
  expired: false,
  last_used_at: null,
  ...extra,
});

describe('Administrators', () => {
  it('an owner creates an administrator and is shown their first token, once', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': () => ({
        name: 'boss',
        role: 'owner',
        via: 'token',
        capabilities: OWNER_CAPS,
        data_access: true,
      }),
      'GET /api/v1/administrators': () => ({ items: [admin('boss', 'owner', { email: 'boss@corp.com' })] }),
      'POST /api/v1/administrators': () => jsonResponse(admin('alice', 'auditor', { tokens: 0 }), 201),
      'POST /api/v1/administrators/alice/tokens': () =>
        jsonResponse({ ...token('tok_1', 'alice', { label: 'first token' }), secret: 'qagadm_secret' }, 201),
    });
    renderAt('/administrators');
    const row = await screen.findByText('boss@corp.com');
    expect(within(row.closest('tr')!).getByText('you')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'New administrator' }));
    // a screen of its own, its sections in tabs
    const form = await screen.findByRole('form', { name: 'New administrator' });
    await userEvent.type(within(form).getByLabelText('Name'), 'alice');
    await userEvent.click(within(form).getByRole('tab', { name: /^Server-wide role/ }));
    await userEvent.click(within(form).getByRole('radio', { name: /^Auditor/ }));
    const summary = within(form).getByRole('complementary', { name: 'Summary' });
    expect(summary).toHaveTextContent('Server-wideAuditor');
    expect(summary).toHaveTextContent('Runs SQL inNowhere');
    await userEvent.click(within(form).getByRole('button', { name: 'Create administrator' }));
    expect(await screen.findByDisplayValue('qagadm_secret')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/administrators')!.body).toEqual({
      name: 'alice',
      role: 'auditor',
      email: null,
    });
    const issued = calls.find((c) => c.path === '/api/v1/administrators/alice/tokens')!.body as {
      label: string;
      expires_at: string;
    };
    expect(issued.label).toBe('first token');
    expect(issued.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('button', { name: 'New administrator' })).toBeInTheDocument();
  });

  it('gives a new administrator roles workspace by workspace, and shows what they can do and query', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': () => ({
        name: 'boss',
        role: 'owner',
        via: 'token',
        capabilities: [...OWNER_CAPS, 'workspaces.read', 'workspaces.write'],
        data_access: true,
      }),
      'GET /api/v1/administrators': () => ({ items: [admin('boss', 'owner')] }),
      'GET /api/v1/workspaces': () => ({
        items: [
          {
            name: 'default',
            description: null,
            created_at: '2026-10-01 09:00:00',
            created_by: null,
            members: 0,
          },
          {
            name: 'team-b',
            description: 'Billing',
            created_at: '2026-10-01 09:00:00',
            created_by: 'boss',
            members: 0,
          },
          {
            name: 'team-c',
            description: null,
            created_at: '2026-10-01 09:00:00',
            created_by: 'boss',
            members: 0,
          },
        ],
      }),
      'GET /w/team-b/api/v1/connections': () => ({ items: [{ name: 'billing-db', db: 'postgres' }] }),
      'GET /w/team-c/api/v1/connections': () => ({ items: [{ name: 'crm', db: 'mysql' }] }),
      'GET /w/default/api/v1/connections': () => ({ items: [{ name: 'lite', db: 'sqlite' }] }),
      'POST /api/v1/administrators': () => jsonResponse(admin('maria', null, { tokens: 0 }), 201),
      'PUT /api/v1/workspaces/team-b/members/maria': () => ({ admin: 'maria', role: 'developer' }),
      'PUT /api/v1/workspaces/team-c/members/maria': () =>
        jsonResponse({ error: 'No workspace named team-c', code: 'workspace_not_found' }, 404),
      'POST /api/v1/administrators/maria/tokens': () =>
        jsonResponse({ ...token('tok_2', 'maria'), secret: 'qagadm_m' }, 201),
    });
    renderAt('/administrators/new');
    const form = await screen.findByRole('form', { name: 'New administrator' });
    await userEvent.type(within(form).getByLabelText('Name'), 'maria');
    await userEvent.click(within(form).getByRole('button', { name: 'Next: Server-wide role →' }));
    await userEvent.click(within(form).getByRole('radio', { name: /^None - workspaces only/ }));
    const summary = within(form).getByRole('complementary', { name: 'Summary' });
    expect(summary).toHaveTextContent('They can do nothing yet');

    await userEvent.click(within(form).getByRole('tab', { name: /^Workspaces/ }));
    await userEvent.selectOptions(await within(form).findByLabelText('Role in team-b'), 'developer');
    await userEvent.selectOptions(within(form).getByLabelText('Role in team-c'), 'auditor');
    expect(summary).toHaveTextContent('Workspacesteam-b (Developer), team-c (Auditor)');
    expect(summary).toHaveTextContent('Runs SQL inteam-b');

    // area by area, per workspace: a workspace role never reaches the server's own settings
    await userEvent.click(within(form).getByRole('tab', { name: 'What they can do' }));
    const can = within(form).getByRole('table', { name: 'What they can do' });
    const row = (area: string) => within(can).getByText(area).closest('tr')!;
    expect(row('Run SQL')).toHaveTextContent('Run SQLEvery connection—');
    expect(row('Settings')).toHaveTextContent('Settings——');

    // the databases: team-b's connections, not team-c's (an auditor runs no SQL)
    await userEvent.click(within(form).getByRole('tab', { name: /^Data access/ }));
    const data = within(form).getByRole('table', { name: 'Databases they can query' });
    expect(await within(data).findByText('billing-db')).toBeInTheDocument();
    expect(data).not.toHaveTextContent('crm');
    expect(within(form).getByRole('note')).toHaveTextContent('To keep someone to some databases');

    await userEvent.click(within(form).getByRole('button', { name: 'Create administrator' }));
    expect(await screen.findByDisplayValue('qagadm_m')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/administrators')!.body).toEqual({
      name: 'maria',
      role: null,
      email: null,
    });
    expect(calls.find((c) => c.path === '/api/v1/workspaces/team-b/members/maria')!.body).toEqual({
      role: 'developer',
    });
    // a role that failed is said, and the rest stand
    expect(screen.getByRole('list', { name: 'Not done' })).toHaveTextContent('Role in team-c');
  });

  it('asks for a name on the tab that holds it', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': () => ({
        name: 'boss',
        role: 'owner',
        via: 'token',
        capabilities: OWNER_CAPS,
        data_access: true,
      }),
      'GET /api/v1/workspaces': () => ({ items: [] }),
    });
    renderAt('/administrators/new');
    const form = await screen.findByRole('form', { name: 'New administrator' });
    await userEvent.click(within(form).getByRole('tab', { name: 'Sign-in' }));
    await userEvent.click(within(form).getByRole('button', { name: 'Create administrator' }));
    expect(within(form).getByRole('tab', { name: 'Account' })).toHaveAttribute('aria-selected', 'true');
    expect(within(form).getByLabelText('Name')).toHaveFocus();
  });

  it('lists each one with role, workspaces, status and dates, and opens their activity from the audit log', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': () => ({
        name: 'boss',
        role: 'owner',
        via: 'token',
        capabilities: OWNER_CAPS,
        data_access: true,
      }),
      'GET /api/v1/administrators': () => ({
        items: [
          admin('boss', 'owner', { email: 'boss@corp.com', last_seen_at: '2026-11-29 10:00:00' }),
          admin('bea', null, { workspaces: { payments: 'developer' }, active: false }),
          admin('cy', 'auditor', { workspaces: { a: 'admin', b: 'auditor', c: 'owner' } }),
        ],
      }),
      'GET /api/v1/audit': () => ({
        items: [
          {
            action: 'create_connection',
            actor: 'bea',
            target: 'orders',
            timestamp: '2026-11-28 09:00:00',
            changes: null,
            workspace: 'payments',
            seq: 7,
          },
        ],
        actions: ['create_connection'],
        next_cursor: null,
        retention: 500,
        total: 1,
      }),
    });
    renderAt('/administrators');
    const boss = (await screen.findByText('boss@corp.com')).closest('tr')!;
    expect(within(boss).getByText('Owner')).toHaveClass('adm-role');
    expect(within(boss).getByText('Active')).toHaveClass('adm-status', 'ok');
    const bea = document.querySelector<HTMLElement>('tr[data-name="bea"]')!;
    expect(within(bea).getByText('Workspaces only')).toHaveClass('none');
    expect(within(bea).getByText('payments')).toBeInTheDocument(); // one workspace: its name
    expect(within(bea).getByText('Inactive')).toHaveClass('off');
    // three workspaces: rings alone, each named on hover
    const cy = document.querySelector<HTMLElement>('tr[data-name="cy"]')!;
    expect(cy.querySelectorAll('.adm-ws .adm-initial')).toHaveLength(3);
    expect(within(cy).getByTitle('b · Auditor')).toBeInTheDocument();
    // the name opens their details and their activity: the audit log by actor
    await userEvent.click(within(bea).getByRole('button', { name: 'bea' }));
    const drawer = await screen.findByRole('dialog');
    expect(await within(drawer).findByText('create_connection')).toBeInTheDocument();
    expect(within(drawer).getByText('payments (Developer)')).toBeInTheDocument();
    const audit = calls.find((c) => c.path === '/api/v1/audit')!;
    expect(audit.search.get('actor')).toBe('bea');
    expect(within(drawer).getByRole('link', { name: 'All in the audit log' })).toHaveAttribute(
      'href',
      '/audit-log?q=bea',
    );
  });

  it('anyone else sees their own account and manages their own tokens', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': () => ({
        name: 'dev',
        role: 'developer',
        via: 'token',
        capabilities: ['queries.read', 'queries.write', 'self'],
        data_access: true,
      }),
      'GET /api/v1/administrators/dev/tokens': () => ({ items: [token('tok_1', 'dev')] }),
      'POST /api/v1/administrators/dev/tokens': () =>
        jsonResponse({ ...token('tok_2', 'dev', { label: 'ci' }), secret: 'qagadm_new' }, 201),
    });
    renderAt('/administrators');
    expect(await screen.findByText('laptop')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New administrator' })).toBeNull();
    expect(calls.some((c) => c.path === '/api/v1/administrators')).toBe(false);
    await userEvent.type(screen.getByLabelText('New token: label'), 'ci');
    await userEvent.click(screen.getByRole('button', { name: 'Issue token' }));
    expect(await screen.findByDisplayValue('qagadm_new')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByDisplayValue('qagadm_new')).toBeNull());
  });
});
