import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { apiKey, baseRoutes, ETAG, FILMS, role, version } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

// CodeMirror needs layout APIs jsdom lacks; a textarea with the same contract stands in for it.
vi.mock('@/components/SqlEditor', () => ({
  SqlEditor: ({ value, onChange, id }: { value: string; onChange?: (v: string) => void; id?: string }) => (
    <textarea id={id} aria-label="SQL" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

const detail = () => document.getElementById('query-detail')!;
/** The loaded query's panel (until then #query-detail is a placeholder, replaced once it loads). */
const loadedDetail = async () => {
  await waitFor(() => expect(detail().querySelector('.subtabs')).not.toBeNull());
  return detail();
};
/** The query's Run tab: it opens on Metrics. */
const openRun = async () =>
  userEvent.click(within(await loadedDetail()).getByRole('tab', { name: 'Run', selected: false }));

describe('API Repository - list', () => {
  it('groups queries into collections, as the classic list does', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    const item = await waitFor(() => {
      const el = document.querySelector('.qitem[data-name="films"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(item).toHaveClass('sel');
    expect(item).toHaveAttribute('aria-current', 'true');
    // the selected query's collection, headed by its name and count, with the way back
    expect(document.querySelector('.qg-head')).toHaveTextContent('catalog1 query');
    await userEvent.click(screen.getByRole('button', { name: 'Back to collections' }));
    expect(screen.getByRole('button', { name: /^catalog/ })).toHaveClass('qcoll-row');
    expect(screen.getByRole('button', { name: /^No collection/ })).toBeInTheDocument();
    expect(document.querySelector('.qg-head')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /^catalog/ }));
    expect(document.querySelector('.qitem[data-name="films"]')).not.toBeNull();
  });

  it('shows a version chip only on a query with more than one version', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    const films = await waitFor(() => {
      const el = document.querySelector('.qitem[data-name="films"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(films.querySelector('.tag.v')).toHaveTextContent('v2');
    await userEvent.click(screen.getByRole('button', { name: 'Back to collections' }));
    await userEvent.click(screen.getByRole('button', { name: /^No collection/ }));
    expect(document.querySelector('.qitem[data-name="rentals"] .tag.v')).toBeNull();
  });

  it('keeps the connection filters in a popover, counting the ones set', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    await waitFor(() => expect(document.querySelector('.qitem[data-name="films"]')).not.toBeNull());
    const filters = screen.getByRole('button', { name: 'Filters: type, host, database' });
    expect(filters).toHaveAttribute('aria-expanded', 'false');
    expect(document.getElementById('qf-type')).toBeNull();
    await userEvent.click(filters);
    const panel = screen.getByRole('dialog', { name: 'Filters: type, host, database' });
    const type = within(panel).getByLabelText('Type');
    expect(type).toHaveFocus();
    await userEvent.selectOptions(type, within(type).getAllByRole('option')[1]!);
    expect(filters).toHaveTextContent('1');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(filters).toHaveFocus();
    expect(filters).toHaveClass('on');
  });

  it('a text filter searches every collection at once', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    await waitFor(() => expect(document.querySelector('.qitem[data-name="films"]')).not.toBeNull());
    await userEvent.type(screen.getByPlaceholderText('Filter by name, description, tag…'), 'rent');
    expect(document.querySelector('.qitem[data-name="rentals"]')).not.toBeNull();
    expect(document.querySelector('.qitem[data-name="films"]')).toBeNull();
  });

  it('hides the list to give the detail the width, and opens it again where it was', async () => {
    localStorage.removeItem('queryapigate-ui-repo-list-hidden');
    fakeBackend(baseRoutes());
    const view = renderAt('/queries/films');
    await waitFor(() => expect(document.querySelector('.qitem[data-name="films"]')).not.toBeNull());
    const panel = document.getElementById('queries-panel')!;
    // one button, on the section's tab row with its actions, before New collection
    const toggle = screen.getByRole('button', { name: 'Hide collections' });
    expect(toggle.closest('.section-actions')).not.toBeNull();
    expect(toggle.nextElementSibling).toBe(document.getElementById('new-collection'));
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(toggle);
    expect(panel).not.toBeVisible();
    expect(document.querySelector('.split')).toHaveClass('list-hidden');
    expect(localStorage.getItem('queryapigate-ui-repo-list-hidden')).toBe('1');
    // the detail stays; the same button brings the list back
    await loadedDetail();
    expect(toggle).toHaveTextContent('Show collections');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle);
    expect(panel).toBeVisible();
    // the same collection, still open
    expect(document.querySelector('.qg-head')).toHaveTextContent('catalog1 query');
    expect(localStorage.getItem('queryapigate-ui-repo-list-hidden')).toBe('0');
    view.unmount();

    // hidden again on the next visit, as it was left
    localStorage.setItem('queryapigate-ui-repo-list-hidden', '1');
    renderAt('/queries/films');
    expect(await screen.findByRole('button', { name: 'Show collections' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    localStorage.removeItem('queryapigate-ui-repo-list-hidden');
  });

  it('puts its actions on the section’s tab row, with no header band of its own', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    const newApi = await screen.findByRole('button', { name: 'New API' });
    expect(newApi).toHaveClass('btn', 'primary');
    const row = document.querySelector('.section-tabbar .section-actions')!;
    expect(row).toContainElement(newApi);
    expect(row).toContainElement(screen.getByRole('button', { name: 'New collection' }));
    expect(screen.queryByText(/versions? across/)).not.toBeInTheDocument();
  });
});

describe('API Repository - detail and publishing', () => {
  it('shows the newest version, marked as a draft, with Publish', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    await waitFor(() => expect(detail()).toHaveTextContent('Draft'));
    expect(within(detail()).getByRole('group', { name: 'Version' })).toHaveTextContent('v1v2');
    expect(within(detail()).getByRole('button', { name: 'Publish v2' })).toBeInTheDocument();
    expect(detail()).not.toHaveTextContent('older version'); // the latest is the usual case: no label
    await userEvent.click(within(detail()).getByRole('button', { name: 'v1' }));
    expect(detail()).toHaveTextContent('Published');
    expect(detail()).toHaveTextContent('older version');
    // a published version has no Publish button; Unpublish is in the ⋯ menu
    expect(within(detail()).queryByRole('button', { name: /Publish/ })).toBeNull();
    await userEvent.click(within(detail()).getByRole('button', { name: /^More actions/ }));
    expect(screen.getByRole('menuitem', { name: 'Unpublish' })).toBeInTheDocument();
  });

  it('keeps New version in view and the rest in the ⋯ menu, Delete red and confirmed', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { calls } = fakeBackend(baseRoutes());
    renderAt('/queries/films');
    await waitFor(() => expect(detail()).toHaveTextContent('Draft'));
    expect(within(detail()).getByRole('button', { name: 'New version' })).toBeInTheDocument();
    const more = within(detail()).getByRole('button', { name: /^More actions/ });
    expect(more).toHaveAttribute('aria-haspopup', 'menu');
    await userEvent.click(more);
    const items = screen.getAllByRole('menuitem');
    // a draft isn't served, so there is nothing to unpublish
    expect(items.map((i) => i.textContent)).toEqual([
      'Move…',
      'Delete v2…',
      'Delete query (all 2 versions)…',
    ]);
    expect(items[1]).toHaveClass('danger');
    expect(items[2]).toHaveClass('danger');
    await userEvent.click(items[2]!);
    expect(confirm).toHaveBeenCalledWith('Delete films and all 2 versions?');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false); // declined: nothing sent
    expect(more).toHaveFocus();
    confirm.mockRestore();
  });

  it('says what the query runs on as one line: connection, author, modified to the minute, tags as chips', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    const meta = await waitFor(() => {
      const el = detail().querySelector('.d-meta');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(meta).toHaveTextContent('Connectionlite');
    expect(meta).toHaveTextContent('Authoralice');
    expect(meta).not.toHaveTextContent(/collection/i); // the list's head already names it
    await waitFor(() => expect(meta.querySelector('time')).not.toBeNull());
    const modified = meta.querySelector('time')!;
    expect(modified.textContent).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d$/);
    expect(modified.getAttribute('title')).toMatch(/\d\d:\d\d:\d\d/); // the tooltip keeps the seconds
    expect([...meta.querySelectorAll('.tag-chip')].map((t) => t.textContent)).toEqual(['films']);
  });

  it('shows status and cache as quiet text, not pills', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/queries/films': () =>
        jsonResponse({ ...FILMS, versions: [version(1, 'published', { cache_ttl: 30 })] }, 200, {
          ETag: ETAG,
        }),
    });
    renderAt('/queries/films');
    const status = await waitFor(() => {
      const el = detail().querySelector('.d-status');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(status).toHaveTextContent('Published');
    expect(status).toHaveClass('ok');
    expect(detail().querySelector('.d-cache')).toHaveTextContent('Cached 30s');
    expect(detail().querySelector('.pill')).toBeNull();
    expect(detail().querySelector('.vbadge')).toHaveTextContent('v1');
  });

  it('publishes conditionally on the version it loaded', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'POST /api/v1/queries/films/publish': () => ({ ...FILMS, published_version: 2 }),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('button', { name: 'Publish v2' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/v1/queries/films/publish')).toBe(true));
    const publish = calls.find((c) => c.path === '/api/v1/queries/films/publish')!;
    expect(publish.body).toEqual({ version: 2 });
    expect(publish.headers.get('If-Match')).toBe(ETAG);
    expect(await screen.findByText('Published v2 at /q/films')).toBeInTheDocument(); // the classic toast
  });

  it('says when publishing found a plan to look at, and shows it on the SQL tab without asking', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'POST /api/v1/queries/films/publish': () => ({
        ...FILMS,
        published_version: 2,
        plan_check: {
          query: 'films',
          version: 2,
          dialect: 'mysql',
          checked_at: '2026-12-04 10:00:00',
          rows: 10000,
          values: {},
          error: null,
          plan: null,
          findings: [{ kind: 'full_scan', table: 'film', rows: 50000, message: 'reads film whole' }],
        },
      }),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('button', { name: 'Publish v2' }));
    expect(
      await screen.findByText(
        'Published v2 at /q/films - its plan has 1 finding: see Query plan on the SQL tab',
      ),
    ).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('tab', { name: 'SQL' }));
    await userEvent.click(screen.getByRole('tab', { name: /^Query plan/ }));
    const section = await waitFor(() => {
      const el = document.getElementById('plan-check');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(await within(section).findByText('reads film whole')).toBeInTheDocument();
    expect(within(section).getByText(/^Checked when it was published: MySQL's EXPLAIN/)).toBeInTheDocument();
    expect(within(section).getByRole('button', { name: 'Check again' })).toBeInTheDocument();
    expect(calls.some((c) => c.path.endsWith('/plan'))).toBe(false); // the publish's own check, not asked again
  });

  it('reports a change refused because someone changed the query first, in the error banner', async () => {
    fakeBackend({
      ...baseRoutes(),
      'POST /api/v1/queries/films/publish': () =>
        jsonResponse({ error: 'changed', code: 'precondition_failed', request_id: 'r' }, 412),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('button', { name: 'Publish v2' }));
    const banner = await waitFor(() => {
      const el = document.getElementById('error-banner')!;
      expect(el).not.toHaveAttribute('hidden');
      return el;
    });
    expect(banner).toHaveTextContent('This query changed while you were looking at it');
  });

  it('runs a draft with ?version= and shows the rows in the classic results table', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /q/films': () =>
        jsonResponse([{ title: 'Alpha' }], 200, {
          'X-Page': '1',
          'X-Page-Size': '10',
          'X-Has-More': 'false',
        }),
    });
    renderAt('/queries/films');
    await openRun();
    const filmId = await screen.findByLabelText('film_id');
    // the request row comes first, then the parameters; the rows' place waits for a run
    const getRow = detail().querySelector('.get-row')!;
    expect(getRow.compareDocumentPosition(filmId) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(detail()).getByText('Run the query to see its rows here.')).toBeInTheDocument();
    await userEvent.type(filmId, '7');
    await userEvent.click(within(detail()).getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    expect(within(detail()).queryByText('Run the query to see its rows here.')).toBeNull();
    const run = calls.find((c) => c.path === '/q/films')!;
    expect(run.search.get('film_id')).toBe('7');
    expect(run.search.get('version')).toBe('2'); // the draft, not the published version
    expect(document.querySelector('table.rs')).not.toBeNull();
  });

  it("lists a run's views down the left - rows, headers, chart - with its actions under them", async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /q/films': () =>
        jsonResponse(
          [
            { title: 'Alpha', rentals: 3 },
            { title: 'Beta', rentals: 5 },
          ],
          200,
          { 'X-Page': '1', 'X-Page-Size': '10', 'X-Has-More': 'false' },
        ),
    });
    const user = userEvent.setup(); // with a clipboard stub
    renderAt('/queries/films');
    await openRun();
    await user.type(await screen.findByLabelText('film_id'), '7');
    await user.click(within(detail()).getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    const views = screen.getByRole('tablist', { name: 'Result' });
    expect(
      within(views)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['Rows 2', expect.stringMatching(/^Headers \d+$/), 'Chart']);
    expect(within(views).getByRole('tab', { name: 'Rows 2' })).toHaveAttribute('aria-selected', 'true');
    const actions = screen.getByRole('group', { name: 'Result actions' });
    expect(
      within(actions)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Copy', 'Download', 'Copy as TSV']);
    // one view at a time
    await user.click(within(views).getByRole('tab', { name: /Headers/ }));
    const headers = screen.getByRole('tabpanel', { name: /Headers/ });
    expect(within(headers).getByText('x-page-size')).toBeInTheDocument();
    expect(document.querySelector('table.rs')).toBeNull();
    await user.click(within(views).getByRole('tab', { name: 'Chart' }));
    expect(screen.getByLabelText('Value column')).toBeInTheDocument();
    await user.click(within(actions).getByRole('button', { name: 'Copy as TSV' }));
    expect(await navigator.clipboard.readText()).toBe('title\trentals\nAlpha\t3\nBeta\t5');
    // Headers is a tab now, not a button in the bar
    expect(within(detail()).queryByRole('button', { name: 'Headers' })).toBeNull();
  });

  it("sends a list parameter's comma-separated items as its name repeated", async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/queries/films': () =>
        jsonResponse(
          {
            ...FILMS,
            versions: [
              version(1, 'published', {
                parameters: {
                  ids: { type: 'array', items: 'integer', min_items: 1, max_items: 5, required: true },
                },
                placeholders: ['ids'],
                sql: 'SELECT * FROM film WHERE id IN (:ids)',
              }),
            ],
          },
          200,
          { ETag: ETAG },
        ),
      'GET /q/films': () =>
        jsonResponse([{ title: 'Alpha' }], 200, {
          'X-Page': '1',
          'X-Page-Size': '10',
          'X-Has-More': 'false',
        }),
    });
    renderAt('/queries/films');
    await openRun();
    const ids = await screen.findByLabelText('ids');
    expect(within(detail()).getByText('list of integer')).toBeInTheDocument();
    expect(ids).toHaveAttribute('placeholder', expect.stringContaining('comma-separated'));
    await userEvent.type(ids, '1, 3,7');
    await userEvent.click(within(detail()).getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    expect(calls.find((c) => c.path === '/q/films')!.search.getAll('ids')).toEqual(['1', '3', '7']);
  });

  it('says in one line that a query without parameters runs as-is', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/queries/films': () =>
        jsonResponse(
          {
            ...FILMS,
            versions: [version(1, 'published', { parameters: {}, placeholders: [], sql: 'SELECT 1' })],
          },
          200,
          { ETag: ETAG },
        ),
    });
    renderAt('/queries/films');
    await openRun();
    expect(
      await within(await loadedDetail()).findByText('No parameters. This query runs as-is.'),
    ).toHaveClass('hint');
    expect(detail().querySelector('.d-body table')).toBeNull();
  });

  it("shows each run's parameter values, and switches keeping them on in place", async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/queries/films/history': () => ({
        items: [
          {
            query: 'films',
            version: 2,
            executed_at: '2026-10-03 09:00:00',
            status: 'success',
            rows: 1,
            duration_ms: 4,
            key_name: 'partner',
            parameters: { film_id: 7, title: 'Alien' },
          },
          {
            query: 'films',
            version: 2,
            executed_at: '2026-10-03 08:00:00',
            status: 'success',
            rows: 1,
            duration_ms: 3,
            key_name: 'partner',
          },
        ],
        next_cursor: null,
      }),
      'PATCH /api/v1/queries/films/versions/2': () => ({ ...FILMS }),
    });
    renderAt('/queries/films');
    await userEvent.click(within(await loadedDetail()).getByRole('tab', { name: /History/ }));
    const table = within(detail()).getByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Parameters' })).toBeInTheDocument();
    const [kept, before] = within(table).getAllByRole('row').slice(1);
    expect(kept).toHaveTextContent('film_id=7title="Alien"');
    expect(within(before!).getByTitle(/Not kept/)).toHaveTextContent('—');
    // the filter finds a run by a parameter value
    await userEvent.type(within(detail()).getByRole('searchbox'), 'alien');
    expect(within(detail()).getAllByRole('row')).toHaveLength(2);
    // off by default; switching it on is a change in place, with the query's ETag
    const keep = within(detail()).getByLabelText(/Keep each run’s parameter values/);
    expect(keep).not.toBeChecked();
    await userEvent.click(keep);
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.body).toEqual({ record_parameters: true });
    expect(patch.headers.get('If-Match')).toBe(ETAG);
  });

  it('builds its stat strip and history from the version runs', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    const strip = await waitFor(() => {
      const el = detail().querySelector('.stat-strip');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(strip).toHaveTextContent('Total runs1');
    expect(strip).toHaveTextContent('Success100%');
    expect(strip).toHaveTextContent('Avg duration4 ms');
    expect(strip).toHaveTextContent('Slowest run4 ms');
    expect(strip).toHaveTextContent('Avg rows1');
    expect(
      within(detail()).getByRole('img', { name: /^Requests per day over the last 7 days: / }),
    ).toBeInTheDocument();
    expect(detail().querySelector('.stat-tiles')).toBeNull();
    await userEvent.click(within(detail()).getByRole('tab', { name: /History/ }));
    expect(within(detail()).getByText('partner')).toBeInTheDocument();
  });

  it('has Metrics in vertical tabs over a window: performance, availability, activity, callers and doors', async () => {
    const { calls } = fakeBackend(baseRoutes());
    renderAt('/queries/films');
    await userEvent.click(within(await loadedDetail()).getByRole('tab', { name: 'Metrics' }));
    const list = await within(detail()).findByRole('tablist', { name: 'Metrics sections' });
    expect(list).toHaveAttribute('aria-orientation', 'vertical');
    const section = (name: string) => within(list).getByRole('tab', { name });
    expect(
      within(list)
        .getAllByRole('tab')
        .map((b) => b.textContent),
    ).toEqual(['Performance', 'Availability', 'Activity', 'Callers', 'Served by']);
    await waitFor(() =>
      expect(detail().querySelector('#qm-lead')).toHaveTextContent('40 runs of v2 over the last 24 hours'),
    );
    // no tiles: the strip above the tabs has the totals
    expect(detail().querySelector('.stat-tiles')).toBeNull();
    // one section at a time: Performance first
    expect(section('Performance')).toHaveAttribute('aria-selected', 'true');
    expect(within(detail()).getAllByRole('tabpanel')).toHaveLength(1);
    expect(detail().querySelector('.qm-strip')).toBeNull();
    // the percentile picked is the one charted
    const p95 = within(detail()).getByRole('button', { name: /^p95/ });
    expect(p95).toHaveTextContent('p9514 ms');
    await userEvent.click(p95);
    expect(p95).toHaveAttribute('aria-pressed', 'true');
    expect(
      within(detail()).getByRole('heading', { name: 'Latency by hour, p95 and average' }),
    ).toBeInTheDocument();
    // a bar an hour, coloured by how it went - the arrow keys move between the tabs
    section('Performance').focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(section('Availability')).toHaveAttribute('aria-selected', 'true');
    expect(section('Availability')).toHaveFocus();
    expect(within(detail()).queryByRole('button', { name: /^p95/ })).toBeNull();
    const cells = detail().querySelectorAll('.qm-strip .qm-cell');
    expect(cells).toHaveLength(24);
    expect(cells[22]).toHaveClass('tone-ok');
    expect(cells[23]).toHaveClass('tone-bad');
    expect(cells[0]).toHaveClass('tone-none');
    expect(cells[23]).toHaveAttribute('title', 'Sat Oct 3, 23:00 — 10 runs, 1 failed, 90.0%');
    expect(detail().querySelector('.qm-strip-wrap .qm-axis')).toHaveTextContent('Now');
    // callers and doors
    await userEvent.click(section('Callers'));
    const callers = within(within(detail()).getByRole('tabpanel')).getByRole('table');
    expect(within(callers).getAllByRole('row')[1]).toHaveTextContent('partner75%3004.0 ms2');
    await userEvent.click(section('Served by'));
    expect(within(within(detail()).getByRole('tabpanel')).getByRole('table')).toHaveTextContent('MCP');
    // a window and every version are asked for; the tab picked stays
    await userEvent.click(section('Availability'));
    await userEvent.click(within(detail()).getByRole('button', { name: '7d' }));
    await waitFor(() => expect(detail().querySelectorAll('.qm-strip .qm-cell')).toHaveLength(168));
    await userEvent.click(section('Activity'));
    await userEvent.click(within(detail()).getByRole('button', { name: 'All versions' }));
    await waitFor(() =>
      expect(within(detail()).getByRole('heading', { name: 'Runs by version' })).toBeInTheDocument(),
    );
    const asked = calls.filter((c) => c.path.endsWith('/metrics')).map((c) => c.search.toString());
    expect(asked).toEqual(['version=2&window=24h', 'version=2&window=7d', 'window=7d']);
  });

  it("takes a custom range on a query's Metrics, asking for it by from and to", async () => {
    const { calls } = fakeBackend(baseRoutes());
    renderAt('/queries/films');
    await userEvent.click(within(await loadedDetail()).getByRole('tab', { name: 'Metrics' }));
    await waitFor(() =>
      expect(detail().querySelector('#qm-lead')).toHaveTextContent('over the last 24 hours'),
    );
    expect(detail().querySelector('svg.qm-zoom-svg')).not.toBeNull(); // its charts zoom on a drag too
    const window = within(detail()).getByRole('group', { name: 'Window' });
    await userEvent.click(within(window).getByRole('button', { name: 'Custom' }));
    const form = within(detail()).getByRole('form', { name: 'Custom range' });
    await userEvent.clear(within(form).getByLabelText('From'));
    await userEvent.type(within(form).getByLabelText('From'), '2026-10-02T06:00');
    await userEvent.clear(within(form).getByLabelText('To'));
    await userEvent.type(within(form).getByLabelText('To'), '2026-10-03T06:00');
    await userEvent.click(within(form).getByRole('button', { name: 'Apply' }));
    await waitFor(() =>
      expect(detail().querySelector('#qm-lead')).toHaveTextContent(
        '40 runs of v2 over Oct 2 06:00 to Oct 3 06:00',
      ),
    );
    expect(
      calls.some(
        (c) =>
          c.path === '/api/v1/queries/films/metrics' &&
          c.search.get('from') === '2026-10-02T06:00' &&
          c.search.get('to') === '2026-10-03T06:00' &&
          !c.search.has('window'),
      ),
    ).toBe(true);
  });

  it('opens Metrics in full view and back, as Flow does - with Esc or by leaving the tab', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    await loadedDetail();
    await within(detail()).findByRole('tablist', { name: 'Metrics sections' });
    await userEvent.click(within(detail()).getByRole('button', { name: 'Full view' }));
    expect(document.body).toHaveClass('flow-full');
    await waitFor(() => expect(document.body).toHaveClass('side-collapsed'));
    expect(within(detail()).getByRole('button', { name: 'Exit full view' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // a section picked stays in full view
    await userEvent.click(within(detail()).getByRole('tab', { name: 'Availability' }));
    expect(document.body).toHaveClass('flow-full');
    await userEvent.keyboard('{Escape}');
    expect(document.body).not.toHaveClass('flow-full');
    await userEvent.click(within(detail()).getByRole('button', { name: 'Full view' }));
    // in full view the query's tabs are in the header, after its name
    const header = within(document.getElementById('header-tabs')!);
    expect(header.getByText('films')).toBeInTheDocument();
    expect(within(detail()).queryByRole('tab', { name: 'SQL' })).toBeNull();
    await userEvent.click(header.getByRole('tab', { name: 'SQL' }));
    expect(document.body).not.toHaveClass('flow-full');
    // and back where they were
    expect(document.getElementById('header-tabs')).toBeEmptyDOMElement();
    expect(within(detail()).getByRole('tab', { name: 'SQL' })).toHaveAttribute('aria-selected', 'true');
  });

  it('lists the keys that reach the query, from their grants', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    await userEvent.click(within(await loadedDetail()).getByRole('tab', { name: 'Access' }));
    // API keys, Roles and the query flow are tabs down the left, the counts on them
    const list = within(detail()).getByRole('tablist', { name: 'Access sections' });
    expect(list).toHaveAttribute('aria-orientation', 'vertical');
    expect(
      within(list)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['API keys 1', 'Roles 1', 'Query flow']);
    expect(within(list).getByRole('tab', { name: 'API keys 1' })).toHaveAttribute('aria-selected', 'true');
    const keys = within(detail()).getByRole('tabpanel');
    expect(within(keys).getByRole('heading', { name: 'API keys 1' })).toBeInTheDocument();
    expect(within(keys).getByText('partner')).toBeInTheDocument();
    expect(within(keys).getByText('60/minute')).toBeInTheDocument();
    // what a key's Reach letters mean, and the Access map a click away
    expect(within(keys).getByLabelText('Reach')).toHaveTextContent('Q named query');
    expect(within(keys).getByRole('button', { name: 'View in Access map' })).toBeInTheDocument();
    // one at a time; a role is a template for keys, and live for users who sign in with it
    await userEvent.click(within(list).getByRole('tab', { name: 'Roles 1' }));
    expect(within(detail()).getAllByRole('tabpanel')).toHaveLength(1);
    expect(within(detail()).getByText(/a key created from it copies its grants then/)).toBeInTheDocument();
    expect(within(detail()).queryByText('60/minute')).toBeNull();
    await userEvent.click(within(list).getByRole('tab', { name: 'Query flow' }));
    expect(within(detail()).getByRole('heading', { name: /^Query flow/ })).toBeInTheDocument();
  });

  it('says a key or role writes this query when its queries grant allows writes through it alone', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/api-keys': () => ({
        items: [
          apiKey('writer', { connections: [], queries: [{ name: 'films', allow_writes: true }] }),
          apiKey('elsewhere', {
            connections: [],
            queries: ['films', { name: 'rentals', allow_writes: true }],
            allowed_write_ops: ['update'],
          }),
          apiKey('everywhere', { connections: ['lite'], allow_writes: true }),
        ],
      }),
      'GET /api/v1/roles': () => ({
        items: [role('desk', { connections: [], queries: [{ name: 'films', allow_writes: true }] })],
      }),
    });
    renderAt('/queries/films');
    await userEvent.click(within(await loadedDetail()).getByRole('tab', { name: 'Access' }));
    const keys = within(detail()).getByRole('tabpanel');
    const row = (name: string) => keys.querySelector(`tr[data-name="${name}"]`) as HTMLElement;
    await waitFor(() => expect(row('writer')).not.toBeNull());
    expect(row('writer')).toHaveTextContent('Writes this query');
    expect(within(row('writer')).getByText('Writes this query').closest('td')).not.toHaveClass('dim');
    // it writes through rentals, not this one
    expect(row('elsewhere')).toHaveTextContent('Read-only');
    expect(row('everywhere')).toHaveTextContent('Read/write');
    expect(within(row('writer')).getByTitle('named, with writes')).toHaveTextContent('Q');
    await userEvent.click(within(detail()).getByRole('tab', { name: 'Roles 1' }));
    expect(within(detail()).getByRole('tabpanel').querySelector('tr[data-name="desk"]')).toHaveTextContent(
      'Writes this query',
    );
  });

  it("lists the SQL tab's sections down the left, opening on Query flow", async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    await userEvent.click(within(await loadedDetail()).getByRole('tab', { name: 'SQL' }));
    const list = within(detail()).getByRole('tablist', { name: 'SQL sections' });
    expect(list).toHaveAttribute('aria-orientation', 'vertical');
    expect(
      within(list)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual([
      'Parameters 1',
      'Result columns experimental',
      'Query',
      'Query plan experimental',
      'Query flow',
    ]);
    expect(within(list).getByRole('tab', { name: 'Query flow' })).toHaveAttribute('aria-selected', 'true');
    expect(within(detail()).getByRole('heading', { name: /^Query flow/ })).toBeInTheDocument();
    await userEvent.click(within(list).getByRole('tab', { name: 'Parameters 1' }));
    const panel = within(detail()).getByRole('tabpanel');
    expect(within(panel).getByRole('heading', { name: 'Parameters 1' })).toBeInTheDocument();
    expect(within(panel).getByText('film_id')).toBeInTheDocument();
    // one at a time
    await userEvent.click(within(list).getByRole('tab', { name: 'Query' }));
    expect(within(detail()).getAllByRole('tabpanel')).toHaveLength(1);
    expect(within(detail()).getByRole('heading', { name: 'Query' })).toBeInTheDocument();
    expect(within(detail()).getByRole('button', { name: 'Copy SQL' })).toBeInTheDocument();
    expect(within(detail()).queryByText('film_id')).toBeNull();
    expect(within(detail()).queryByRole('heading', { name: /^Query flow/ })).toBeNull();
  });

  it('shows a query with steps read-only, and runs it with a JSON body', async () => {
    const withSteps = version(1, 'published', {
      sql: null,
      steps: [
        {
          name: 'person',
          sql: 'INSERT INTO person (full_name) VALUES (:full_name) RETURNING id',
          returns: 'one',
        },
        {
          name: 'contacts',
          sql: 'INSERT INTO contact (person_id, kind) VALUES (:person.id, :contact.kind)',
          returns: 'none',
          for_each: 'contacts',
          as: 'contact',
        },
      ],
      result: 'person',
      parameters: {
        full_name: { type: 'string', required: true },
        contacts: {
          type: 'array',
          required: true,
          items: { kind: { type: 'string', required: true } },
          min_items: 0,
          max_items: 20,
        },
      },
      placeholders: ['full_name', 'contacts'],
    });
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/queries/films': () =>
        jsonResponse({ ...FILMS, versions: [withSteps] }, 200, { ETag: ETAG }),
      'POST /q/films': () =>
        jsonResponse([{ id: 7 }], 200, { 'X-Page': '1', 'X-Page-Size': '10', 'X-Has-More': 'false' }),
    });
    renderAt('/queries/films');
    await userEvent.click(within(await loadedDetail()).getByRole('tab', { name: 'SQL' }));
    const list = within(detail()).getByRole('tablist', { name: 'SQL sections' });
    // each step that reads has its plan checked (ADR 0040)
    expect(within(list).getByRole('tab', { name: /Query plan/ })).toBeInTheDocument();
    await userEvent.click(within(list).getByRole('tab', { name: 'Query' }));
    const panel = within(detail()).getByRole('tabpanel');
    expect(within(panel).getByRole('heading', { name: 'Steps 2' })).toBeInTheDocument();
    expect(within(panel).getByText('for each contact in contacts')).toBeInTheDocument();
    expect(within(panel).getByText('answers the call')).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Copy SQL' })).toBeNull();

    await openRun();
    expect(within(detail()).getByText('POST')).toBeInTheDocument();
    await userEvent.type(await screen.findByLabelText('full_name'), 'Ada');
    fireEvent.change(screen.getByLabelText('contacts'), { target: { value: '[{"kind": "phone"}]' } });
    await userEvent.click(within(detail()).getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('7')).toBeInTheDocument();
    const run = calls.find((c) => c.path === '/q/films')!;
    expect(run.method).toBe('POST');
    expect(run.body).toEqual({ params: { full_name: 'Ada', contacts: [{ kind: 'phone' }] } });
  });

  it('has ten tabs, in order', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    const bar = within(await loadedDetail()).getByRole('tablist', { name: 'films' });
    const tabs = within(bar).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent?.replace(/\d+$/, ''))).toEqual([
      'Run',
      'SQL',
      'History',
      'Metrics',
      'Access',
      'Flow Diagram',
      'Cache',
      'Limits',
      'Lifecycle',
      'Connect',
    ]);
    // a query opens on Metrics
    expect(tabs[3]).toHaveAttribute('aria-selected', 'true');
  });

  it('opens Cache for the old Cache & limits tab name, and Limits and Lifecycle by theirs', async () => {
    fakeBackend(baseRoutes());
    for (const [name, label] of [
      ['cache', 'Cache'],
      ['limits', 'Limits'],
      ['lifecycle', 'Lifecycle'],
    ]) {
      const { unmount } = renderAt('/queries/films', { tab: name });
      expect(within(await loadedDetail()).getByRole('tab', { name: label })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      unmount();
    }
  });

  it.each([
    ['in-process', 'default', /this process’s memory/, 'Set up a cache server'],
    [
      'Valkey 8.1.12 (redis://cache.internal:6379/0)',
      'env',
      /kept in Valkey 8\.1\.12 \(redis:\/\/cache\.internal:6379\/0\), shared by every instance/,
      'Cache servers',
    ],
    [
      'Redis (redis://gone.internal:6379/0) - not reachable now',
      'env',
      /isn’t reachable now/,
      'Cache servers',
    ],
  ])('says on Cache where responses are kept: %s', async (value, source, says, link) => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/settings': () =>
        jsonResponse({
          items: [
            {
              id: 'cache',
              area: 'performance',
              title: 'Cache',
              description: '',
              rows: [
                {
                  label: 'Cache backend',
                  description: '',
                  env: 'QUERYAPIGATE_REDIS_URL',
                  value,
                  source,
                  env_value: null,
                  secret: false,
                  experimental: false,
                  group: null,
                },
              ],
            },
          ],
        }),
    });
    renderAt('/queries/films', { tab: 'cache' });
    await userEvent.click(within(await loadedDetail()).getByRole('tab', { name: 'Where it’s kept' }));
    await waitFor(() => expect(document.getElementById('cache-store')).toHaveTextContent(says));
    expect(within(document.getElementById('cache-store')!).getByRole('link', { name: link })).toHaveAttribute(
      'href',
      expect.stringMatching(/\/integrations\/data\/cache$/),
    );
    expect(document.getElementById('cache-store')).not.toHaveTextContent('not reachable now');
  });

  it('opens the old API Keys tab name on Access', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films', { tab: 'keys' });
    expect(within(await loadedDetail()).getByRole('tab', { name: 'Access' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(await within(detail()).findByRole('heading', { name: 'API keys 1' })).toBeInTheDocument();
  });

  it('opens Connect on the CLI section for the old CLI tab, and switches sections', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/queries/films': () =>
        jsonResponse({ ...FILMS, versions: [version(1, 'published')] }, 200, { ETag: ETAG }),
    });
    renderAt('/queries/films', { tab: 'cli' });
    expect(within(await loadedDetail()).getByRole('tab', { name: 'Connect' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const views = within(detail()).getByRole('tablist', { name: 'Connect with' });
    expect(within(views).getByRole('tab', { name: 'CLI export' })).toHaveAttribute('aria-selected', 'true');
    expect(within(detail()).getByRole('tabpanel')).toHaveTextContent('queryapigate export');
    await userEvent.click(within(views).getByRole('tab', { name: 'curl' }));
    expect(within(detail()).getByRole('tabpanel')).toHaveTextContent('X-API-Key');
    // a tab chosen by hand opens on its first section, the endpoint
    await userEvent.click(within(detail()).getByRole('tab', { name: 'SQL' }));
    await userEvent.click(within(detail()).getByRole('tab', { name: 'Connect' }));
    expect(within(detail()).getByRole('tab', { name: 'Endpoint' })).toHaveAttribute('aria-selected', 'true');
  });

  it('toggles MCP exposure in place from the MCP tab, conditionally on the loaded version', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'PATCH /api/v1/queries/films/versions/2': () => ({ ...FILMS }),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('tab', { name: 'Connect' }));
    await userEvent.click(screen.getByRole('tab', { name: 'MCP' }));
    const toggle = within(detail()).getByRole('checkbox', { name: /Expose this query as an MCP tool/ });
    expect(toggle).toBeChecked();
    await userEvent.click(toggle);
    await waitFor(() => expect(calls.some((c) => c.path === '/api/v1/queries/films/versions/2')).toBe(true));
    const patch = calls.find((c) => c.path === '/api/v1/queries/films/versions/2')!;
    expect(patch.method).toBe('PATCH');
    expect(patch.body).toEqual({ mcp: false });
    expect(patch.headers.get('If-Match')).toBe(ETAG);
    expect(await screen.findByText("'films' is no longer an MCP tool")).toBeInTheDocument();
  });

  it("shows a version's result columns and their types, and describes it again on request", async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/queries/films': () =>
        jsonResponse(
          {
            ...FILMS,
            versions: [
              version(1, 'previous'),
              version(2, 'published', {
                columns: { title: 'As released' },
                result_columns: {
                  source: 'describe',
                  described_at: '2026-12-01 10:00:00',
                  error: null,
                  columns: [
                    { name: 'title', kind: 'string', db_type: 'text', nullable: true },
                    { name: 'tags', kind: 'array', db_type: 'text[]', nullable: true, items: 'string' },
                    { name: 'n', kind: 'unknown', db_type: null, nullable: true },
                  ],
                },
              }),
            ],
          },
          200,
          { ETag: ETAG },
        ),
      'POST /api/v1/queries/films/versions/2/describe': () => ({ ...FILMS }),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('tab', { name: 'SQL' }));
    await userEvent.click(screen.getByRole('tab', { name: /^Result columns/ }));
    const section = await waitFor(() => {
      const el = document.getElementById('result-columns');
      expect(el).not.toBeNull();
      return el!;
    });
    const rows = within(section).getAllByRole('row').slice(1);
    expect(rows.map((r) => [...r.querySelectorAll('td')].map((td) => td.textContent))).toEqual([
      ['title', 'string', 'text', 'yes', 'As released'],
      ['tags', 'array of string', 'text[]', 'yes', ''],
      ['n', 'unknown', '—', 'yes', ''],
    ]);
    await userEvent.click(within(section).getByRole('button', { name: 'Describe again' }));
    await waitFor(() =>
      expect(calls.some((c) => c.path === '/api/v1/queries/films/versions/2/describe')).toBe(true),
    );
    expect(await screen.findByText('Described v2 again')).toBeInTheDocument();
  });

  it("checks a version's plan on request and lists what reads or sorts a big table", async () => {
    let answer: Record<string, unknown> = {
      query: 'films',
      version: 2,
      dialect: 'postgres',
      checked_at: '2026-12-04 10:00:00',
      rows: 10000,
      values: { title: 'x' },
      error: null,
      plan: [{ Plan: { 'Node Type': 'Seq Scan' } }],
      findings: [
        {
          kind: 'full_scan',
          table: 'public.film',
          rows: 50000,
          message: 'reads public.film whole (about 50,000 rows)',
        },
        {
          kind: 'big_sort',
          table: null,
          rows: null,
          message: 'sorts about 50,000 rows by title for every call',
        },
      ],
    };
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'POST /api/v1/queries/films/versions/2/plan': () => answer,
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('tab', { name: 'SQL' }));
    await userEvent.click(screen.getByRole('tab', { name: /^Query plan/ }));
    const section = await waitFor(() => {
      const el = document.getElementById('plan-check');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(calls.some((c) => c.path.endsWith('/plan'))).toBe(false);
    await userEvent.click(within(section).getByRole('button', { name: 'Check plan' }));
    const table = await within(section).findByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => [...r.querySelectorAll('td')].map((td) => td.textContent))).toEqual([
      ['Full scan', 'public.film', (50000).toLocaleString(), 'reads public.film whole (about 50,000 rows)'],
      ['Big sort', '—', 'unknown', 'sorts about 50,000 rows by title for every call'],
    ]);
    expect(within(section).getByText(/with title="x"/)).toBeInTheDocument();
    expect(calls.find((c) => c.path.endsWith('/plan'))!.method).toBe('POST');

    answer = { ...answer, findings: [], plan: null, error: 'relation "film" does not exist' };
    await userEvent.click(within(section).getByRole('button', { name: 'Check again' }));
    expect(
      await within(section).findByText('Not checked: relation "film" does not exist'),
    ).toBeInTheDocument();
    expect(within(section).queryByRole('table')).toBeNull();
  });

  it("saves the query's own limits in place, a burst only with a rate limit", async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'PATCH /api/v1/queries/films/versions/2': () => ({ ...FILMS }),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('tab', { name: 'Limits' }));
    const burst = within(detail()).getByLabelText('Burst');
    expect(burst).toBeDisabled();
    await userEvent.type(within(detail()).getByLabelText('Runs at once'), '3');
    await userEvent.type(within(detail()).getByLabelText('Rate limit'), '100/minute');
    await userEvent.type(burst, '10');
    await userEvent.click(within(detail()).getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.path).toBe('/api/v1/queries/films/versions/2');
    expect(patch.body).toEqual({ max_concurrent: 3, rate_limit: '100/minute', rate_limit_burst: 10 });
    expect(patch.headers.get('If-Match')).toBe(ETAG);
    expect(await screen.findByText('Limits saved for v2')).toBeInTheDocument();
  });

  it("shows a query's own limits beside its cache", async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/queries/films': () =>
        jsonResponse(
          {
            ...FILMS,
            versions: [
              version(1, 'published', { rate_limit: '100/minute', rate_limit_burst: 10, max_concurrent: 3 }),
            ],
          },
          200,
          { ETag: ETAG },
        ),
    });
    renderAt('/queries/films');
    await waitFor(() => expect(detail().querySelectorAll('.d-cache').length).toBe(1));
    expect(detail().querySelector('.d-cache')).toHaveTextContent('Limited 100/minute · burst 10, 3 at once');
  });

  it('deprecates a version in place, with its sunset and successor', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'PATCH /api/v1/queries/films/versions/2': () => ({ ...FILMS }),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('tab', { name: 'Lifecycle' }));
    await userEvent.click(within(detail()).getByRole('tab', { name: 'Retire' }));
    expect(within(detail()).queryByLabelText('Sunset')).not.toBeInTheDocument();
    await userEvent.click(within(detail()).getByRole('checkbox', { name: 'Deprecated' }));
    fireEvent.change(within(detail()).getByLabelText('Since'), { target: { value: '2026-12-01' } });
    fireEvent.change(within(detail()).getByLabelText('Sunset'), { target: { value: '2027-03-31' } });
    await userEvent.type(within(detail()).getByLabelText('Use instead'), 'films_v2');
    await userEvent.click(
      within(within(detail()).getByRole('region', { name: 'Retire this query' })).getByRole('button', {
        name: 'Save',
      }),
    );
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.body).toEqual({ deprecated: '2026-12-01', sunset: '2027-03-31', successor: 'films_v2' });
    expect(patch.headers.get('If-Match')).toBe(ETAG);
    expect(await screen.findByText('v2 is deprecated')).toBeInTheDocument();
  });

  it('shows a deprecated query, and who still calls it', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/queries/films': () =>
        jsonResponse(
          {
            ...FILMS,
            versions: [
              version(1, 'published', {
                deprecated: '2026-11-01',
                sunset: '2099-01-01',
                successor: 'films_v2',
              }),
            ],
            lifecycle: {
              deprecated: '2026-11-01',
              sunset: '2099-01-01',
              successor: 'films_v2',
              callers: ['partner'],
            },
          },
          200,
          { ETag: ETAG },
        ),
    });
    renderAt('/queries/films');
    await waitFor(() => expect(detail().querySelector('.d-deprecated')).not.toBeNull());
    expect(detail().querySelector('.d-deprecated')).toHaveTextContent('Deprecated · sunset 2099-01-01');
    await userEvent.click(await screen.findByRole('tab', { name: 'Lifecycle' }));
    await userEvent.click(within(detail()).getByRole('tab', { name: 'Retire' }));
    expect(within(detail()).getByRole('checkbox', { name: 'Deprecated' })).toBeChecked();
    expect(within(detail()).getByText(/Called in the last 7 days by: partner/)).toBeInTheDocument();
  });

  it('filters History to MCP-only runs', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('tab', { name: /History/ }));
    expect(within(detail()).getByText('partner')).toBeInTheDocument();
    await userEvent.click(within(detail()).getByRole('checkbox', { name: /MCP only/ }));
    expect(within(detail()).queryByText('partner')).not.toBeInTheDocument();
  });
});

describe('API Repository - the New version drawer', () => {
  it('saves a new version as a draft, keeping the published one serving', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'POST /api/v1/queries/films/versions': () =>
        jsonResponse(
          { ...FILMS, latest_version: 3, versions: [...FILMS.versions, version(3, 'draft')] },
          201,
        ),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('button', { name: 'New version' }));
    const drawer = document.getElementById('drawer')!;
    expect(drawer).toHaveClass('open');
    expect(within(drawer).getByLabelText('Filename')).toHaveValue('films');
    expect(within(drawer).getByLabelText('Filename')).toHaveAttribute('readonly');
    expect(within(drawer).getByText(':film_id')).toBeInTheDocument(); // "Bound in the query"
    await userEvent.click(within(drawer).getByRole('button', { name: 'Save as draft' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/v1/queries/films/versions')).toBe(true));
    const saved = calls.find((c) => c.path === '/api/v1/queries/films/versions')!;
    expect(saved.headers.get('If-Match')).toBe(ETAG);
    expect(saved.body).toMatchObject({
      publish: false,
      sql: 'SELECT title FROM film WHERE film_id = :film_id',
      parameters: { film_id: { type: 'integer', required: true, min: 1 } },
    });
    expect(await screen.findByText('Saved films v3 as a draft')).toBeInTheDocument();
  });

  it('asks before publishing a version that breaks what recent callers get, and saves nothing on No', async () => {
    const changes = {
      against: 2,
      callers: ['partner'],
      changes: [
        { column: 'title', change: 'removed', from: 'string', to: null, breaking: true },
        { column: 'rating', change: 'added', from: null, to: 'string', breaking: false },
      ],
    };
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'POST /api/v1/queries/validate': () => ({
        valid: true,
        errors: [],
        placeholders: [],
        tables: [],
        result_columns: null,
        changes,
      }),
    });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('button', { name: 'New version' }));
    const drawer = document.getElementById('drawer')!;
    await userEvent.click(within(drawer).getByRole('button', { name: 'Save as v3' }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    const asked = String(confirm.mock.calls[0]?.[0]);
    expect(asked).toContain('- title is removed');
    expect(asked).not.toContain('rating'); // an added column breaks nobody
    expect(asked).toContain('Called in the last 7 days by: partner.');
    const validated = calls.find((c) => c.path === '/api/v1/queries/validate')!;
    expect(validated.body).toMatchObject({ name: 'films', publish: true });
    expect(calls.some((c) => c.path === '/api/v1/queries/films/versions')).toBe(false);
    confirm.mockRestore();
  });

  it('refuses query_parameters that are not JSON, before sending anything', async () => {
    const { calls } = fakeBackend(baseRoutes());
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('button', { name: 'New version' }));
    const drawer = document.getElementById('drawer')!;
    const params = within(drawer).getByLabelText('query_parameters');
    await userEvent.clear(params);
    await userEvent.type(params, '{{not json');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Save as v3' }));
    expect(document.getElementById('error-banner')).toHaveTextContent('query_parameters is not valid JSON');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('carries a query-level column mask into the saved version', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'POST /api/v1/queries/films/versions': () =>
        jsonResponse(
          { ...FILMS, latest_version: 3, versions: [...FILMS.versions, version(3, 'draft')] },
          201,
        ),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('button', { name: 'New version' }));
    const drawer = document.getElementById('drawer')!;
    await userEvent.click(within(drawer).getByRole('button', { name: 'Add a masking rule' }));
    await userEvent.type(within(drawer).getByLabelText('Masked column 1'), 'film.title');
    await userEvent.selectOptions(within(drawer).getByLabelText('Masking action 1'), 'hash');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Save as draft' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/v1/queries/films/versions')).toBe(true));
    const saved = calls.find((c) => c.path === '/api/v1/queries/films/versions')!;
    expect(saved.body).toMatchObject({ mask: [{ column: 'film.title', action: 'hash' }] });
  });

  it('New API creates a query on a screen of its own, published at once like Save always did', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'POST /api/v1/queries': () =>
        jsonResponse(
          { ...FILMS, name: 'by_id', latest_version: 1, versions: [version(1, 'published')] },
          201,
        ),
      'GET /api/v1/queries/by_id': () => jsonResponse({ ...FILMS, name: 'by_id' }, 200, { ETag: ETAG }),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('button', { name: 'New API' }));
    const form = await screen.findByRole('form', { name: 'New API' });
    expect(document.getElementById('drawer')).not.toHaveClass('open');
    // the API Repository's tab stays lit
    expect(document.querySelector('.section-tabs [data-tab="queries"]')).toHaveClass('active');
    const summary = document.getElementById('newapi-summary')!;
    await userEvent.type(within(form).getByLabelText('Filename'), 'by_id');
    await userEvent.type(within(form).getByLabelText('Author'), 'bob');
    await userEvent.type(within(form).getByLabelText('SQL'), 'SELECT 1 WHERE 1 = :n');
    await userEvent.type(within(form).getByLabelText('Description'), 'One');
    expect(summary).toHaveTextContent('GET /q/by_id');
    expect(summary).toHaveTextContent(':n');
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/queries')).toBe(true),
    );
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/queries')!.body).toMatchObject({
      name: 'by_id',
      author: 'bob',
      sql: 'SELECT 1 WHERE 1 = :n',
      description: 'One',
      publish: true,
    });
    // and opens the new API
    expect(await screen.findByText('Saved by_id v1')).toBeInTheDocument();
    // the toast can render before the navigation commits, so wait for the form to go
    await waitFor(() => expect(screen.queryByRole('form', { name: 'New API' })).toBeNull());
  });

  it('New API saves steps: a card each, linked to the values earlier steps and items give', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'POST /api/v1/queries': () =>
        jsonResponse(
          { ...FILMS, name: 'register', latest_version: 1, versions: [version(1, 'published')] },
          201,
        ),
      'GET /api/v1/queries/register': () => jsonResponse({ ...FILMS, name: 'register' }, 200, { ETag: ETAG }),
    });
    renderAt('/queries/new/api');
    const form = await screen.findByRole('form', { name: 'New API' });
    const summary = document.getElementById('newapi-summary')!;
    await userEvent.type(within(form).getByLabelText('Filename'), 'register');
    await userEvent.type(within(form).getByLabelText('Author'), 'bob');
    await userEvent.type(within(form).getByLabelText('Description'), 'A person and contacts');
    await userEvent.selectOptions(within(form).getByLabelText('Default connection'), 'lite');
    await userEvent.click(within(form).getByLabelText('query_parameters'));
    await userEvent.paste(
      JSON.stringify({ name: 'str', contacts: { type: 'list', items: { kind: { type: 'str' } } } }),
    );
    await userEvent.click(within(form).getByRole('tab', { name: /What it runs/ }));
    await userEvent.click(within(form).getByRole('button', { name: /^Steps/ }));
    expect(summary).toHaveTextContent('POST /q/register');
    await userEvent.clear(within(form).getByLabelText('Name of step 1'));
    await userEvent.type(within(form).getByLabelText('Name of step 1'), 'person');
    await userEvent.selectOptions(within(form).getByLabelText('What step 1 returns'), 'one');
    await userEvent.click(document.getElementById('q-step-0-sql')!);
    await userEvent.paste('INSERT INTO person (name) VALUES (:name) RETURNING id');
    await userEvent.click(within(form).getByRole('button', { name: 'Add step' }));
    await userEvent.selectOptions(within(form).getByLabelText('The list step 2 runs for'), 'contacts');
    await userEvent.type(within(form).getByLabelText("The item's name in step 2"), 'contact');
    await userEvent.selectOptions(within(form).getByLabelText('What step 2 returns'), 'none');
    await userEvent.click(document.getElementById('q-step-1-sql')!);
    await userEvent.paste('INSERT INTO contact (person_id, kind) VALUES (:person.id, :contact.kind)');
    const uses = within(form).getByLabelText('What step 2 uses');
    expect(within(uses).getByRole('link', { name: /:person\.id ← step person/ })).toHaveAttribute(
      'href',
      '#q-step-card-person',
    );
    expect(uses).toHaveTextContent(':contact.kind ← each item of contacts');
    await userEvent.click(within(form).getByRole('button', { name: 'Add step' }));
    await userEvent.click(document.getElementById('q-step-2-sql')!);
    await userEvent.paste('SELECT * FROM person WHERE id = :persn.id');
    expect(within(form).getByLabelText('What step 3 uses')).toHaveTextContent('no earlier step persn');
    await userEvent.click(within(form).getByRole('button', { name: 'Remove step 3' }));
    expect(summary).toHaveTextContent('2 in one transaction, answered by step2');
    expect(summary).toHaveTextContent(':name');
    await userEvent.selectOptions(
      within(form).getByLabelText('The step whose rows answer the call'),
      'person',
    );
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/queries')).toBe(true),
    );
    const body = calls.find((c) => c.method === 'POST' && c.path === '/api/v1/queries')!.body as Record<
      string,
      unknown
    >;
    expect(body).not.toHaveProperty('sql');
    expect(body).toMatchObject({
      name: 'register',
      connection_name: 'lite',
      result: 'person',
      steps: [
        { name: 'person', returns: 'one', sql: 'INSERT INTO person (name) VALUES (:name) RETURNING id' },
        {
          name: 'step2',
          returns: 'none',
          for_each: 'contacts',
          as: 'contact',
          sql: 'INSERT INTO contact (person_id, kind) VALUES (:person.id, :contact.kind)',
        },
      ],
    });
  });

  it('says on New API when the name is taken: saving adds a version', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/new/api');
    const form = await screen.findByRole('form', { name: 'New API' });
    await userEvent.type(within(form).getByLabelText('Filename'), 'films');
    expect(within(form).getByRole('list', { name: 'Worth a second look' })).toHaveTextContent(
      'films exists already: saving adds version 3 to it.',
    );
  });

  it('starts New API from a connection and SQL in its address', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/new/api?connection=lite&sql=SELECT%20*%20FROM%20film');
    const form = await screen.findByRole('form', { name: 'New API' });
    expect(within(form).getByLabelText('Default connection')).toHaveValue('lite');
    expect(within(form).getByLabelText('SQL')).toHaveValue('SELECT * FROM film');
  });
});

describe('API Repository - collections and the example APIs', () => {
  // `catalog` is granted to the key `partner`; `rentals` is in no collection
  describe.each([
    ['developer', ['queries.read', 'queries.write', 'self'], true],
    ['admin', ['queries.read', 'queries.write', 'access.write', 'self'], false],
  ])('giving a key a query, for the %s', (role, capabilities, refused) => {
    const backend = () =>
      fakeBackend({
        ...baseRoutes(),
        'GET /api/v1/me': () => ({ name: 'a', role, via: 'token', capabilities, data_access: true }),
      });
    // New API and New collection are screens of their own
    const drawer = () => within(document.querySelector('form.newkey') as HTMLElement);
    const said = () => drawer().queryByText(/takes an owner or admin/) !== null;

    it('by creating it', async () => {
      backend();
      renderAt('/queries/films');
      await userEvent.click(await screen.findByRole('button', { name: 'New API' }));
      await screen.findByRole('form', { name: 'New API' });
      const save = () => drawer().getByRole('button', { name: 'Save' });
      const draft = () => drawer().getByRole('button', { name: 'Save as draft' });
      await userEvent.type(drawer().getByLabelText('Filename'), 'new_one');
      await userEvent.type(drawer().getByLabelText('Collection'), 'catalog');
      expect(await drawer().findByText(/will gain access/)).toHaveTextContent('partner');
      await waitFor(() => expect(said()).toBe(refused));
      expect(save()).toHaveProperty('disabled', refused);
      expect(draft()).toHaveProperty('disabled', refused);
      // a query that's there already: saving adds a version, which gives it to no one
      await userEvent.clear(drawer().getByLabelText('Filename'));
      await userEvent.type(drawer().getByLabelText('Filename'), 'films');
      expect(drawer().getByText(/No key’s access changes/)).toBeInTheDocument();
      expect(save()).toBeEnabled();
      // no collection
      await userEvent.clear(drawer().getByLabelText('Filename'));
      await userEvent.type(drawer().getByLabelText('Filename'), 'new_one');
      await userEvent.clear(drawer().getByLabelText('Collection'));
      expect(said()).toBe(false);
      expect(save()).toBeEnabled();
      expect(draft()).toBeEnabled();
    });

    it('by adding it to a collection', async () => {
      backend();
      renderAt('/queries/films');
      await userEvent.click(await screen.findByRole('button', { name: 'New collection' }));
      await screen.findByRole('form', { name: 'New collection' });
      await userEvent.type(drawer().getByLabelText('Name'), 'catalog');
      await userEvent.click(await drawer().findByRole('checkbox', { name: 'rentals' }));
      // catalog exists: the queries are added to it
      const create = () => drawer().getByRole('button', { name: /^(Create|Add to) collection$/ });
      expect(create()).toHaveTextContent('Add to collection');
      await waitFor(() => expect(create()).toHaveProperty('disabled', refused));
      expect(said()).toBe(refused);
      await userEvent.type(drawer().getByLabelText('Name'), '-2'); // a collection no one is granted
      expect(create()).toBeEnabled();
    });
  });

  it('creates a collection on a screen of its own, then opens it', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'PATCH /api/v1/queries/rentals': () => ({ name: 'rentals', collection: 'reports' }),
      'GET /api/v1/queries/rentals': () => jsonResponse({ ...FILMS, name: 'rentals' }, 200, { ETag: ETAG }),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('button', { name: 'New collection' }));
    const form = await screen.findByRole('form', { name: 'New collection' });
    expect(document.querySelector('.section-tabs [data-tab="queries"]')).toHaveClass('active');
    const summaryList = document.getElementById('newcollection-summary')!;
    const create = within(form).getByRole('button', { name: 'Create collection' });
    expect(create).toBeDisabled(); // no name, no queries
    await userEvent.type(within(form).getByLabelText('Name'), 'reports');
    await userEvent.click(within(form).getByRole('checkbox', { name: 'rentals' }));
    expect(summaryList).toHaveTextContent('1: rentals');
    expect(summaryList).toHaveTextContent('No other collection');
    await userEvent.click(within(form).getByRole('checkbox', { name: /^films/ }));
    expect(summaryList).toHaveTextContent(/Moved from\s*catalog/);
    expect(within(form).getByRole('list', { name: 'Worth a second look' })).toHaveTextContent(
      'lose these queries',
    );
    await userEvent.click(within(form).getByRole('checkbox', { name: /^films/ }));
    await userEvent.click(create);
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ collection: 'reports' });
    expect(await screen.findByText('Created reports with 1 query')).toBeInTheDocument();
    // the toast can render before the navigation commits, so wait for the form to go
    await waitFor(() => expect(screen.queryByRole('form', { name: 'New collection' })).toBeNull());
  });

  it('finds the queries to file by search or by where they are now, and picks a whole filtered list at once', async () => {
    fakeBackend(baseRoutes());
    renderAt('/queries/new/collection');
    const form = await screen.findByRole('form', { name: 'New collection' });
    const table = await within(form).findByRole('table');
    const names = () =>
      within(table)
        .queryAllByRole('checkbox')
        .slice(1)
        .map((c) => c.getAttribute('aria-label'));
    await waitFor(() => expect(names()).toEqual(['films', 'rentals']));
    // each row says where the query is now, and whether it is served
    expect(within(table).getByRole('row', { name: /films/ })).toHaveTextContent('catalog');
    await userEvent.click(within(form).getByRole('radio', { name: 'In no collection' }));
    expect(names()).toEqual(['rentals']);
    await userEvent.click(within(form).getByRole('radio', { name: 'All' }));
    await userEvent.type(within(form).getByRole('searchbox', { name: 'Filter queries' }), 'catalog');
    expect(names()).toEqual(['films']); // by its collection, too
    await userEvent.clear(within(form).getByRole('searchbox', { name: 'Filter queries' }));
    await userEvent.click(within(table).getByRole('checkbox', { name: 'Choose the queries shown' }));
    expect(within(form).getByText('2 of 2 chosen')).toBeInTheDocument();
    await userEvent.click(within(form).getByRole('radio', { name: /Chosen/ }));
    expect(names()).toEqual(['films', 'rentals']);
    await userEvent.click(within(table).getByRole('checkbox', { name: 'Clear the queries shown' }));
    expect(names()).toEqual([]);
    expect(within(table).getByText('None chosen yet.')).toBeInTheDocument();
    // a collection that exists, picked from its chip: its own queries leave the list
    await userEvent.click(within(form).getByRole('radio', { name: 'All' }));
    await userEvent.click(within(form).getByRole('button', { name: 'catalog' }));
    expect(within(form).getByLabelText('Name')).toHaveValue('catalog');
    expect(names()).toEqual(['rentals']);
    expect(within(form).getByText('Already in catalog: films.')).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Add to collection' })).toBeDisabled();
  });

  it('grants the keys and roles picked once its queries are in it', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'PATCH /api/v1/queries/rentals': () => ({ name: 'rentals', collection: 'reports' }),
      'GET /api/v1/queries/rentals': () => jsonResponse({ ...FILMS, name: 'rentals' }, 200, { ETag: ETAG }),
      'PATCH /api/v1/api-keys/partner': () => apiKey('partner', { collections: ['catalog', 'reports'] }),
      'PATCH /api/v1/roles/analyst': () => role('analyst', { collections: ['reports'] }),
    });
    renderAt('/queries/new/collection');
    const form = await screen.findByRole('form', { name: 'New collection' });
    await userEvent.type(within(form).getByLabelText('Name'), 'reports');
    await userEvent.click(await within(form).findByRole('checkbox', { name: 'rentals' }));
    const summaryList = document.getElementById('newcollection-summary')!;
    expect(summaryList).toHaveTextContent(/Granted to\s*No one yet/);
    expect(within(form).getByRole('list', { name: 'Worth a second look' })).toHaveTextContent(
      'only administrators can call it',
    );
    const keys = within(form).getByRole('group', { name: 'API keys' });
    await userEvent.click(await within(keys).findByRole('checkbox', { name: 'Grant key partner' }));
    await userEvent.click(
      within(within(form).getByRole('group', { name: 'Roles' })).getByRole('checkbox', {
        name: 'Grant role analyst',
      }),
    );
    expect(summaryList).toHaveTextContent('key partner, role analyst');
    await userEvent.click(within(form).getByRole('button', { name: 'Create collection' }));
    expect(
      await screen.findByText('Created reports with 1 query, granted to 2 keys and roles'),
    ).toBeInTheDocument();
    // the query first - the collection exists only then - and each grant keeps what the key or role had
    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches.map((c) => c.path)).toEqual([
      '/api/v1/queries/rentals',
      '/api/v1/api-keys/partner',
      '/api/v1/roles/analyst',
    ]);
    expect(patches[1]!.body).toEqual({ collections: ['catalog', 'reports'] });
    expect(patches[2]!.body).toEqual({ collections: ['reports'] });
  });

  it('renames a collection through /api/v1/collections', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'PATCH /api/v1/collections/catalog': () => ({
        name: 'films-v2',
        moved: { queries: ['films'], keys: ['partner'], roles: [] },
      }),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('button', { name: 'Collection actions' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    const drawer = document.getElementById('drawer')!;
    await userEvent.clear(within(drawer).getByLabelText('New name')); // it starts as the current name
    await userEvent.type(within(drawer).getByLabelText('New name'), 'films-v2');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ name: 'films-v2', merge: false });
    expect(await screen.findByText('Renamed catalog → films-v2')).toBeInTheDocument();
  });

  it('exports a collection for Postman', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/collections/catalog/postman': () => ({ info: { name: 'catalog' }, item: [] }),
    });
    renderAt('/queries/films');
    await userEvent.click(await screen.findByRole('button', { name: 'Collection actions' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Download Postman collection' }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(calls.some((c) => c.path === '/api/v1/collections/catalog/postman')).toBe(true);
    click.mockRestore();
  });

  it('removes the example APIs, warning about grants that now reach nothing', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const status = {
      loaded: true,
      partial: false,
      scenarios: [],
      connection: 'examples',
      queries: ['films'],
      roles: ['example-partner'],
      keys: [],
      collections: ['catalog'],
      workspace: {
        name: 'example-stores',
        workspace: true,
        connection: true,
        queries: ['example_store_revenue'],
        roles: ['example-stores'],
        keys: ['example-stores'],
        members: ['example-auditor', 'example-developer', 'example-owner'],
      },
    };
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/examples': () => status,
      'DELETE /api/v1/examples': () => ({
        removed: { connection: true, queries: ['films'], roles: ['example-partner'], keys: [] },
        keys_still_granted: ['partner'],
        workspace_kept: null,
        status: {
          ...status,
          loaded: false,
          connection: null,
          queries: [],
          roles: [],
          collections: [],
          workspace: null,
        },
      }),
    });
    renderAt('/queries/films');
    const strip = await waitFor(() => {
      const el = document.getElementById('examples-strip');
      if (!el || el.hidden) throw new Error('not shown yet');
      return el;
    });
    expect(strip).toHaveTextContent('Example data is loaded: 1 query in 1 collection.');
    // the full account is one click away, behind a disclosure
    const included = within(strip).getByRole('button', { name: 'What’s included' });
    expect(included).toHaveAttribute('aria-expanded', 'false');
    const account = strip.querySelector('.examples-included')!;
    expect(account).not.toBeVisible();
    await userEvent.click(included);
    expect(included).toHaveAttribute('aria-expanded', 'true');
    expect(account).toBeVisible();
    expect(strip).toHaveTextContent('Example APIs are loaded: 1 query in 1 collection, 1 role');
    expect(strip).toHaveTextContent('and the example-stores workspace with 3 members');
    await userEvent.click(within(strip).getByRole('button', { name: 'Remove examples' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
    expect(await screen.findByText('Example APIs removed')).toBeInTheDocument();
    expect(document.getElementById('error-banner')).toHaveTextContent('partner');
    vi.restoreAllMocks();
  });
});
