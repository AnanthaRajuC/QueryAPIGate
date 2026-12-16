import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

import { areaOf, fields, targetLink, toCsv } from './auditModel';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

afterEach(() => vi.unstubAllGlobals());

const stamp = (at: number) => new Date(at).toISOString().replace(/\.\d+Z$/, 'Z');
const ago = (hours: number) => stamp(Date.now() - hours * 3_600_000);
/** A time today, `part` of the way from midnight to now: an hour ago was yesterday, run just after midnight. */
const today = (part: number) => {
  const midnight = new Date().setHours(0, 0, 0, 0);
  return stamp(midnight + (Date.now() - midnight) * part);
};

const entries = [
  {
    timestamp: today(0.9),
    actor: 'maria',
    via: 'token',
    action: 'update_key',
    target: 'partner',
    changes: { rate_limit: { from: null, to: '60/minute' } },
    workspace: 'default',
    seq: 3,
    hash: 'sha256:' + 'a'.repeat(64),
  },
  {
    timestamp: today(0.5),
    actor: 'admin',
    via: 'break-glass',
    action: 'delete_role',
    target: 'analyst',
    changes: { connections: ['lite'], allowed_ips: null, queries: [{ name: 'films', allow_writes: true }] },
    workspace: 'default',
    seq: 2,
  },
  {
    timestamp: ago(24 * 10),
    actor: 'ops',
    via: 'cli',
    action: 'create_connection',
    target: 'shop',
    changes: null,
    workspace: null,
    seq: 1,
  },
];

const ME = {
  name: 'alice',
  role: 'owner',
  via: 'token',
  capabilities: ['observe', 'self', 'access.read'],
  data_access: true,
  workspace: 'default',
  server_wide: true,
  workspaces: {},
};

const routes = (extra = {}) => ({
  ...baseRoutes(),
  'GET /api/v1/audit': () => ({
    items: entries,
    next_cursor: null,
    total: 3,
    actions: ['create_connection', 'delete_role', 'update_key'],
    retention: 500,
  }),
  ...extra,
});

const table = () => document.getElementById('auditlog-table')!;
const rows = () => table().querySelectorAll('tbody tr[data-seq]');

describe('Audit log', () => {
  it('lists entries newest first by day, with who, how they signed in, and links to what still exists', async () => {
    fakeBackend(routes());
    renderAt('/audit-log');
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(document.getElementById('auditlog-sub')).toHaveTextContent(
      'Keeps the last 500 entries; 3 stored.',
    );
    expect(document.getElementById('auditlog-count')).toHaveTextContent('3 entries');
    expect(within(table()).getByText('Today')).toBeInTheDocument();
    expect(table()).toHaveTextContent('rate_limit: none → 60/minute');
    expect(table()).toHaveTextContent('connections: lite');
    expect(table()).not.toHaveTextContent('allowed_ips'); // an empty field of a snapshot is counted, not listed
    expect(table()).toHaveTextContent('1 empty');
    const tags = [...table().querySelectorAll('.tag.act')].map((t) => t.className);
    expect(tags).toEqual(['tag act ', 'tag act bad', 'tag act ok']);
    expect(within(table()).getByRole('link', { name: 'partner' })).toHaveAttribute(
      'href',
      '/api-keys/partner',
    );
    expect(within(table()).queryByRole('link', { name: 'analyst' })).not.toBeInTheDocument(); // deleted
    const shared = rows()[1]!;
    expect(shared).toHaveTextContent('⚠ shared admin key');

    const tiles = screen.getByRole('group', { name: 'Audit log, all entries' });
    expect(tiles).toHaveTextContent('Shared or no credential1');
    expect(tiles).toHaveTextContent('Removed1');
  });

  it('filters by window, area, action, who and text, kept in the URL', async () => {
    fakeBackend(routes());
    renderAt('/audit-log?window=7d');
    await waitFor(() => expect(rows()).toHaveLength(2)); // the connection made 10 days ago is outside 7 days
    expect(screen.getByRole('button', { name: '7 days' })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(() => expect(rows()).toHaveLength(3));

    await userEvent.selectOptions(screen.getByLabelText('Area'), 'access');
    expect(rows()).toHaveLength(2);
    expect([...screen.getByLabelText<HTMLSelectElement>('Action').options].map((o) => o.value)).toEqual([
      '',
      'delete_role',
      'update_key',
    ]);
    await userEvent.selectOptions(screen.getByLabelText('Action'), 'delete_role');
    expect(rows()).toHaveLength(1);
    expect(document.getElementById('auditlog-count')).toHaveTextContent('1 of 3 entries');
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(rows()).toHaveLength(3));

    await userEvent.selectOptions(screen.getByLabelText('Who'), 'ops');
    expect(rows()).toHaveLength(1);
    await userEvent.selectOptions(screen.getByLabelText('Who'), '');
    await userEvent.selectOptions(screen.getByLabelText('Signed in as'), 'break-glass');
    expect(rows()).toHaveLength(1);
    await userEvent.selectOptions(screen.getByLabelText('Signed in as'), '');
    await userEvent.type(screen.getByPlaceholderText('Filter by actor, target, time…'), 'zzz');
    expect(table()).toHaveTextContent('No entries match this filter.');
    await userEvent.click(screen.getByRole('button', { name: 'Show every entry' }));
    await waitFor(() => expect(rows()).toHaveLength(3));
  });

  it('opens with ?q= - an administrator\'s "All in the audit log"', async () => {
    fakeBackend(routes());
    renderAt('/audit-log?q=maria');
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(screen.getByPlaceholderText('Filter by actor, target, time…')).toHaveValue('maria');
  });

  it('opens an entry to each field before and after, its place in the chain, and everything on its target', async () => {
    fakeBackend(routes());
    renderAt('/audit-log');
    await waitFor(() => expect(rows()).toHaveLength(3));
    await userEvent.click(screen.getByRole('button', { name: 'Open update_key partner' }));
    const detail = table().querySelector<HTMLElement>('.audit-detail')!;
    const fieldsTable = within(detail).getByRole('table');
    expect(within(fieldsTable).getByRole('columnheader', { name: 'Before' })).toBeInTheDocument();
    expect(within(fieldsTable).getByRole('row', { name: 'rate_limit none 60/minute' })).toBeInTheDocument();
    expect(detail).toHaveTextContent('#3');
    expect(detail).toHaveTextContent('maria · admin token');
    await userEvent.click(within(detail).getByRole('button', { name: 'JSON' }));
    expect(detail.querySelector('pre')).toHaveTextContent('"seq": 3');
    await userEvent.click(within(detail).getByRole('button', { name: 'Everything on partner' }));
    await waitFor(() => expect(rows()).toHaveLength(1));
    const chips = screen.getByRole('list', { name: 'Narrowed to' });
    await userEvent.click(within(chips).getByRole('button', { name: 'Remove On partner' }));
    await waitFor(() => expect(rows()).toHaveLength(3));
  });

  it('says, for a server-wide role, whether the hash chain is intact and where the log goes', async () => {
    fakeBackend(
      routes({
        'GET /api/v1/me': () => ME,
        'GET /api/v1/audit/verify': () => ({
          intact: false,
          entries: 3,
          keyed: false,
          break: { seq: 2, expected_seq: 2, problem: 'changed', action: 'delete_role', timestamp: ago(2) },
        }),
        'GET /api/v1/audit/delivery': () => ({
          items: [{ output: 'syslog', target: 'tcp://siem:514', head_seq: 3, delivered_seq: 1, behind: 2 }],
        }),
      }),
    );
    renderAt('/audit-log');
    const strip = await screen.findByRole('status', { name: 'Integrity' });
    await waitFor(() => expect(strip).toHaveTextContent('Hash chain broken at #2 (changed, delete_role)'));
    expect(strip).toHaveTextContent('Streamed to syslog (tcp://siem:514): 2 entries behind');
    // the entries come from more than one workspace: a column says whose
    await waitFor(() =>
      expect(within(table()).getByRole('columnheader', { name: 'Workspace' })).toBeInTheDocument(),
    );
  });

  it('loads older entries a page at a time', async () => {
    const { calls } = fakeBackend(
      routes({
        'GET /api/v1/audit': ({ search }: { search: URLSearchParams }) =>
          search.get('cursor')
            ? { items: [entries[2]], next_cursor: null, total: 3, actions: [], retention: 500 }
            : { items: entries.slice(0, 2), next_cursor: 'c1', total: 3, actions: [], retention: 500 },
      }),
    );
    renderAt('/audit-log');
    await waitFor(() => expect(rows()).toHaveLength(2));
    await userEvent.click(screen.getByRole('button', { name: 'Load older entries' }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(calls.some((c) => c.path === '/api/v1/audit' && c.search.get('cursor') === 'c1')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Load older entries' })).not.toBeInTheDocument();
  });

  it('exports what is shown, as JSON or CSV', async () => {
    const createObjectURL = vi.fn<(blob: Blob) => string>(() => 'blob:x');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fakeBackend(routes());
    renderAt('/audit-log?area=access');
    await waitFor(() => expect(rows()).toHaveLength(2));
    await userEvent.click(screen.getByRole('button', { name: 'Export JSON' }));
    expect(await screen.findByText('Exported 2 entries')).toBeInTheDocument();
    const json = JSON.parse(await createObjectURL.mock.calls[0]![0].text());
    expect(json.map((e: { action: string }) => e.action)).toEqual(['update_key', 'delete_role']);
    expect(Object.keys(json[0])).not.toContain('at');
    await userEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(await screen.findByText('Exported 2 entries as CSV')).toBeInTheDocument();
    expect(click).toHaveBeenCalledTimes(2);
    click.mockRestore();
  });

  it('shows the empty state', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/audit': () => ({ items: [], next_cursor: null, total: 0, actions: [], retention: 500 }),
    });
    renderAt('/audit-log');
    expect(await screen.findByText('No administrative changes recorded yet')).toBeInTheDocument();
  });
});

describe('auditModel', () => {
  it('puts each action in its area', () => {
    expect(areaOf('update_connection')).toBe('connections');
    expect(areaOf('set_cache_ttl')).toBe('queries');
    expect(areaOf('rotate_api_key')).toBe('access');
    expect(areaOf('create_role')).toBe('access');
    expect(areaOf('issue_admin_token')).toBe('admins');
    expect(areaOf('sign_in_refused')).toBe('admins');
    expect(areaOf('set_workspace_member')).toBe('workspaces');
    expect(areaOf('rotate_webhook_secret')).toBe('delivery');
    expect(areaOf('cancel_job')).toBe('delivery');
    expect(areaOf('create_destination')).toBe('delivery');
    expect(areaOf('delete_cdc_source')).toBe('delivery');
    expect(areaOf('approve_write')).toBe('writes');
    expect(areaOf('audit_key_rotated')).toBe('server');
    expect(areaOf('something_new')).toBe('server');
  });

  it('links a target only where the Console can open it', () => {
    expect(targetLink('save_query', 'films')).toBe('/queries/films');
    expect(targetLink('delete_query', 'films')).toBeNull();
    expect(targetLink('approve_write', 'wr_1')).toBe('/approvals/wr_1');
    expect(targetLink('sign_in', 'alice')).toBeNull();
    expect(targetLink('break_glass_used', 'admin')).toBeNull();
    expect(targetLink('issue_admin_token', 'maria')).toBe('/administrators');
    expect(targetLink('update_webhook', 'hook')).toBe('/webhooks');
  });

  it('reads a change as fields, and writes CSV', () => {
    expect(fields({ a: { from: 1, to: 2 }, b: null })).toEqual({
      shown: [{ name: 'a', from: '1', to: '2' }],
      empty: 1,
      kind: 'diff',
    });
    expect(fields('rotated').shown).toEqual([{ name: 'value', value: 'rotated' }]);
    expect(
      toCsv([
        { timestamp: 't', actor: 'a', action: 'x', target: 'say "hi", ok', changes: { k: 1 } } as never,
      ]),
    ).toBe(
      'timestamp,actor,via,action,target,workspace,seq,changes\nt,a,,x,"say ""hi"", ok",,,"{""k"":1}"\n',
    );
  });
});
