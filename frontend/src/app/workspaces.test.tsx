import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setApiKey } from '@/auth/apiKey';
import { getWorkspace, setWorkspace } from '@/auth/workspace';
import { fakeBackend, jsonResponse, type Call } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

afterEach(() => {
  vi.unstubAllGlobals();
  setApiKey('');
  setWorkspace('default');
});

const OWNER_CAPS = ['workspaces.read', 'workspaces.write', 'queries.read', 'connections.read', 'self'];
const me = (extra = {}) => ({
  name: 'admin',
  role: 'owner',
  via: 'break-glass',
  capabilities: OWNER_CAPS,
  data_access: true,
  workspace: 'default',
  server_wide: true,
  workspaces: {},
  ...extra,
});
const workspace = (name: string, members = 0) => ({
  name,
  description: null,
  created_at: '2026-10-16 09:00:00',
  created_by: 'admin',
  members,
});
const TWO = () => ({ items: [workspace('default'), workspace('team-b', 1)] });
const administrator = (name: string, role: string | null = null, extra = {}) => ({
  name,
  role,
  active: true,
  created_at: '2026-10-16 09:00:00',
  created_by: 'admin',
  email: null,
  last_seen_at: null,
  tokens: 1,
  workspaces: {},
  ...extra,
});

/** baseRoutes() again under /w/<name>: what the same screens ask a workspace for. */
const under = (name: string) =>
  Object.fromEntries(
    Object.entries(baseRoutes()).map(([route, handler]) => {
      const [method, path] = route.split(' ');
      return [`${method} /w/${name}${path}`, handler];
    }),
  );

const paths = (calls: Call[]) => calls.map((c) => c.path);

describe('workspaces in the Console', () => {
  it('names default in the top bar, with nothing to switch to while it is the only one', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': () => me(),
      'GET /api/v1/workspaces': () => ({ items: [workspace('default')] }),
    });
    renderAt('/');
    await waitFor(() => expect(document.getElementById('side')).not.toBeNull());
    await waitFor(() => expect(screen.getByText('v9.9.9')).toBeInTheDocument());
    const chip = await waitFor(() => {
      const found = document.getElementById('workspace-chip');
      if (!found) throw new Error('no chip yet');
      return found;
    });
    expect(chip).toHaveTextContent('default');
    expect(chip).toHaveClass('is-default');
    expect(document.getElementById('workspace')).toBeNull(); // no picker with one choice
    expect(document.querySelector('#side .ws-switch, #side select')).toBeNull(); // and none in the sidebar
  });

  it('switching sends every request to that workspace', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      ...under('team-b'),
      'GET /api/v1/me': () => me(),
      'GET /w/team-b/api/v1/me': () => me({ workspace: 'team-b' }),
      'GET /api/v1/workspaces': TWO,
      'GET /w/team-b/api/v1/workspaces': TWO,
    });
    renderAt('/connections');
    const picker = (await waitFor(() => {
      const found = document.getElementById('workspace');
      if (!found) throw new Error('no switcher yet');
      return found;
    })) as HTMLSelectElement;
    expect(picker.value).toBe('default');
    // the picker is the top bar's chip - quiet in default
    expect(document.getElementById('workspace-chip')).toContainElement(picker);
    expect(document.getElementById('workspace-chip')).toHaveClass('is-default');
    calls.length = 0;
    await userEvent.selectOptions(picker, 'team-b');
    expect(getWorkspace()).toBe('team-b');
    await waitFor(() => expect(paths(calls)).toContain('/w/team-b/api/v1/me'));
    // the top bar says so, wherever the tab goes - and switches back
    const chip = await waitFor(() => {
      const found = document.getElementById('workspace-chip');
      if (!found) throw new Error('no chip yet');
      return found;
    });
    await waitFor(() => expect(chip).not.toHaveClass('is-default'));
    const chipSelect = within(chip).getByLabelText('Workspace') as HTMLSelectElement;
    expect(chipSelect.value).toBe('team-b');
    const api = paths(calls).filter((p) => p.includes('/api/v1/'));
    expect(api.every((p) => p.startsWith('/w/team-b/'))).toBe(true); // none left in default
  });

  it('an administrator whose roles are all in workspaces starts in theirs', async () => {
    setApiKey('qagadm_bea');
    const { calls } = fakeBackend({
      ...baseRoutes(),
      ...under('team-b'),
      'GET /api/v1/me': () =>
        me({
          name: 'bea',
          via: 'token',
          role: null,
          server_wide: false,
          capabilities: [],
          workspaces: { 'team-b': 'admin' },
        }),
      'GET /w/team-b/api/v1/me': () =>
        me({
          name: 'bea',
          via: 'token',
          role: 'admin',
          server_wide: false,
          workspaces: { 'team-b': 'admin' },
        }),
      'GET /api/v1/workspaces': () => ({ items: [workspace('team-b', 1)] }),
      'GET /w/team-b/api/v1/workspaces': () => ({ items: [workspace('team-b', 1)] }),
    });
    renderAt('/');
    await waitFor(() => expect(getWorkspace()).toBe('team-b'));
    expect(await screen.findByRole('button', { name: 'Account: bea, Admin · this tab' })).toBeInTheDocument();
    // nothing but "who am I" was asked of default, where bea has no role: no screen, count or bell drew a 403 there
    const inDefault = paths(calls).filter((p) => p.startsWith('/api/v1/'));
    expect(inDefault.every((p) => p === '/api/v1/me')).toBe(true);
  });

  it('says nothing about the examples outside default, where they are', async () => {
    const loaded = {
      loaded: true,
      partial: false,
      scenarios: [],
      connection: 'examples',
      queries: ['films'],
      roles: [],
      keys: [],
      collections: ['catalog'],
      workspace: null,
    };
    const owner = { capabilities: [...OWNER_CAPS, 'examples.write'] };
    const { calls } = fakeBackend({
      ...baseRoutes(),
      ...under('team-b'),
      'GET /api/v1/me': () => me(owner),
      'GET /w/team-b/api/v1/me': () => me({ ...owner, workspace: 'team-b' }),
      'GET /api/v1/workspaces': TWO,
      'GET /w/team-b/api/v1/workspaces': TWO,
      'GET /api/v1/examples': () => loaded,
      'GET /w/team-b/api/v1/examples': () => loaded,
    });
    const inDefault = renderAt('/queries');
    await waitFor(() => expect(document.getElementById('examples-strip')).toBeVisible());
    inDefault.unmount();
    setWorkspace('team-b');
    calls.length = 0;
    renderAt('/queries');
    await waitFor(() => expect(paths(calls)).toContain('/w/team-b/api/v1/queries'));
    expect(document.getElementById('examples-strip')).not.toBeVisible();
    expect(paths(calls).some((p) => p.endsWith('/api/v1/examples'))).toBe(false);
  });

  it('a tab left in a workspace that is gone goes back to default', async () => {
    setWorkspace('gone');
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /w/gone/api/v1/me': () =>
        jsonResponse({ error: "No workspace named 'gone'", code: 'workspace_not_found' }, 404),
      'GET /api/v1/me': () => me(),
    });
    renderAt('/');
    await waitFor(() => expect(getWorkspace()).toBe('default'));
    expect(await screen.findByText('v9.9.9')).toBeInTheDocument();
    // and asked nothing more of the workspace that's gone than the question that found out (/health is the server's,
    // the same in every workspace)
    const inGone = paths(calls).filter((p) => p.startsWith('/w/gone/') && p !== '/w/gone/health');
    expect(inGone).toEqual(['/w/gone/api/v1/me']);
  });
});

describe('the Workspaces screen', () => {
  it('lists them, creates one, and manages a workspace’s members', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': () => me({ capabilities: [...OWNER_CAPS, 'admins.read'] }),
      'GET /api/v1/workspaces': TWO,
      'GET /api/v1/administrators': () => ({
        items: [
          administrator('bea', null, { workspaces: { 'team-b': 'admin' } }),
          administrator('carl'),
          administrator('dora', 'owner'),
          administrator('ed', null, { active: false }),
        ],
      }),
      'GET /api/v1/workspaces/default/members': () => ({ items: [] }),
      'GET /api/v1/workspaces/team-b/members': () => ({
        items: [{ admin: 'bea', role: 'admin', created_at: '2026-10-16 09:00:00', added_by: 'admin' }],
      }),
      'POST /api/v1/workspaces': () => jsonResponse(workspace('team-c'), 201),
      'PUT /api/v1/workspaces/team-c/members/carl': () => ({ admin: 'carl', role: 'owner' }),
      'PUT /api/v1/workspaces/team-b/members/carl': () => ({
        admin: 'carl',
        role: 'developer',
        created_at: '2026-10-16 10:00:00',
        added_by: 'admin',
      }),
    });
    renderAt('/workspaces');
    const table = await waitFor(() => {
      const found = document.querySelector('#workspaces-table tr[data-name="team-b"]');
      if (!found) throw new Error('no row yet');
      return found as HTMLElement;
    });
    await userEvent.click(table);
    expect(await screen.findByText('Members of team-b')).toBeInTheDocument();
    expect(document.querySelector('#workspace-members tr[data-name="bea"]')).not.toBeNull();

    // only existing administrators, and not the ones already in it; a server-wide role listed apart
    const form = document.getElementById('add-member')!;
    const picker = within(form).getByLabelText('Administrator');
    expect(picker.tagName).toBe('SELECT');
    await waitFor(() => expect(within(picker).getAllByRole('option')).toHaveLength(4));
    expect(
      within(picker)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Choose an administrator', 'carl', 'ed · inactive', 'dora · server-wide owner']);
    expect(within(picker).getByRole('group', { name: 'Already reach every workspace' })).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Add member' })).toBeDisabled();
    await userEvent.selectOptions(picker, 'carl');
    await userEvent.click(within(form).getByRole('button', { name: 'Add member' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.method === 'PUT')!.path).toBe('/api/v1/workspaces/team-b/members/carl');
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ role: 'developer' });

    // New workspace: a screen of its own - the workspace, its members, what they can do, then where to go
    await userEvent.click(screen.getByRole('button', { name: 'New workspace' }));
    const created = await screen.findByRole('form', { name: 'New workspace' });
    await userEvent.type(within(created).getByLabelText('Name'), 'team-c');
    await userEvent.type(within(created).getByLabelText('Description'), 'CRM team');
    await userEvent.click(within(created).getByRole('tab', { name: /^Members/ }));
    // workspace-only administrators get a role here; a server-wide one already reaches it
    await userEvent.selectOptions(await within(created).findByLabelText('Role of carl'), 'owner');
    expect(within(created).queryByLabelText('Role of dora')).toBeNull();
    expect(document.getElementById('w-server-wide')).toHaveTextContent('dora (Owner)');
    const summary = within(created).getByRole('complementary', { name: 'Summary' });
    expect(summary).toHaveTextContent('Memberscarl (Owner)');
    expect(summary).not.toHaveTextContent('No owner of its own');
    await userEvent.click(within(created).getByRole('button', { name: 'Create workspace' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ name: 'team-c', description: 'CRM team' });
    await waitFor(() =>
      expect(calls.find((c) => c.path === '/api/v1/workspaces/team-c/members/carl')?.body).toEqual({
        role: 'owner',
      }),
    );
    // back to Workspaces, the new one selected
    expect(await screen.findByRole('button', { name: 'New workspace' })).toBeInTheDocument();
  });

  it('lets a workspace’s own owner type a name: they can’t list the administrators', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': () =>
        me({
          role: 'owner',
          server_wide: false,
          capabilities: ['workspaces.read', 'queries.read', 'connections.read', 'self'],
          workspaces: { 'team-b': 'owner' },
        }),
      'GET /api/v1/workspaces': () => ({ items: [workspace('team-b', 1)] }),
      'GET /api/v1/workspaces/team-b/members': () => ({
        items: [{ admin: 'bea', role: 'owner', created_at: '2026-10-16 09:00:00', added_by: 'admin' }],
      }),
      'PUT /api/v1/workspaces/team-c/members/carl': () => ({ admin: 'carl', role: 'owner' }),
      'PUT /api/v1/workspaces/team-b/members/carl': () => ({
        admin: 'carl',
        role: 'developer',
        created_at: '2026-10-16 10:00:00',
        added_by: 'bea',
      }),
    });
    renderAt('/workspaces');
    expect(await screen.findByText('Members of team-b')).toBeInTheDocument();
    const form = await waitFor(() => document.getElementById('add-member')!);
    const field = within(form).getByLabelText('Administrator');
    expect(field.tagName).toBe('INPUT');
    await userEvent.type(field, 'carl');
    await userEvent.click(within(form).getByRole('button', { name: 'Add member' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(calls.some((c) => c.path.endsWith('/api/v1/administrators'))).toBe(false);
  });
});

describe('a query’s workspace', () => {
  // the whole Console is on the page: role queries over it are slow enough to time out, so these find by selector
  const findIn = (selector: string) =>
    waitFor(
      () => {
        const found = document.querySelector(selector);
        if (!found) throw new Error(`no ${selector} yet`);
        return found as HTMLElement;
      },
      { timeout: 3000 },
    );

  it('says nothing while default is the only workspace', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': () => me(),
      'GET /api/v1/workspaces': () => ({ items: [workspace('default')] }),
    });
    renderAt('/queries/films');
    await userEvent.click(await findIn('[data-subtab="access"]'));
    await findIn('#access-keys');
    expect(document.querySelector('.d-ws')).toBeNull();
    expect(document.getElementById('access-scope')).toBeNull();
  });

  it('is beside the version, and opens Access, which says what it bounds', async () => {
    setWorkspace('team-b');
    fakeBackend({
      ...baseRoutes(),
      ...under('team-b'),
      'GET /w/team-b/api/v1/me': () => me({ workspace: 'team-b' }),
      'GET /w/team-b/api/v1/workspaces': TWO,
    });
    renderAt('/queries/films');
    const chip = await findIn('.d-ws');
    expect(chip).toHaveTextContent('Workspace team-b');
    expect(chip).not.toHaveClass('is-default');
    await userEvent.click(chip);
    expect(document.querySelector('[data-subtab="access"]')).toHaveAttribute('aria-selected', 'true');
    const scope = await findIn('#access-scope');
    expect(scope).toHaveTextContent(
      'In the team-b workspace. Only its own API keys and roles can call this API',
    );
    expect(within(scope).getByRole('link', { name: 'Workspace members' })).toHaveAttribute(
      'href',
      '/workspaces?workspace=team-b',
    );
  });

  it('names default too, quietly, once there is another', async () => {
    fakeBackend({ ...baseRoutes(), 'GET /api/v1/me': () => me(), 'GET /api/v1/workspaces': TWO });
    renderAt('/queries/films');
    const chip = await findIn('.d-ws');
    expect(chip).toHaveTextContent('Workspace default');
    expect(chip).toHaveClass('is-default');
  });

  it('the Workspaces screen opens the one a link names', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/me': () => me(),
      'GET /api/v1/workspaces': TWO,
      'GET /api/v1/workspaces/default/members': () => ({ items: [] }),
      'GET /api/v1/workspaces/team-b/members': () => ({ items: [] }),
    });
    renderAt('/workspaces?workspace=team-b');
    expect(await screen.findByText('Members of team-b')).toBeInTheDocument();
  });
});
