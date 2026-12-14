import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { ETAG, FILMS, baseRoutes, version } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

import { TEMPLATES, initialChoices, templateById, type Choices, type Table } from './templates';

vi.mock('@/components/SqlEditor', () => ({
  SqlEditor: ({ value, onChange, id }: { value: string; onChange?: (v: string) => void; id?: string }) => (
    <textarea id={id} aria-label="SQL" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

// An order's events: what happened to it, and when.
const EVENTS: Table = {
  name: 'order_events',
  columns: [
    { name: 'id', type: 'bigint', primary_key: true },
    { name: 'order_id', type: 'bigint', foreign_key: { table: 'orders', column: 'id' } },
    { name: 'event_type', type: 'text' },
    { name: 'amount', type: 'numeric(10,2)' },
    { name: 'occurred_at', type: 'timestamp' },
  ],
};

const choices = (id: string, change: Partial<Choices> = {}, table = EVENTS) => {
  const t = templateById(id)!;
  return { t, c: { ...initialChoices(t, table), ...change } };
};
const build = (id: string, dialect = 'postgres', change: Partial<Choices> = {}, table = EVENTS) => {
  const { t, c } = choices(id, change, table);
  return t.build(dialect, table, c);
};

describe('Events templates - the SQL they build', () => {
  it('are a category of six', () => {
    expect(TEMPLATES.filter((t) => t.category === 'events').map((t) => t.id)).toEqual([
      'event-feed',
      'event-timeline',
      'event-counts',
      'latest-per-entity',
      'async-report',
      'live-status',
    ]);
  });

  it('feeds the events after the largest id a poller has, oldest first', () => {
    const b = build('event-feed', 'postgres', { columns: ['event_type'], filters: ['event_type'] });
    expect(b.sql).toBe(
      'SELECT id, event_type\nFROM order_events\nWHERE id > :after\n  AND (:event_type IS NULL OR event_type = :event_type)\nORDER BY id',
    );
    // the id is in every row, so a poller knows where it got to
    expect(b.parameters.after).toEqual({
      type: 'int',
      required: false,
      default: 0,
      description: 'Only events after this id: the largest one seen (leave out for the first)',
    });
    expect(b.parameters.event_type).toMatchObject({ required: false });
    expect(b.notes[0]).toContain('?after= the largest id');
  });

  it('asks for a growing column when the table has no whole-number one', () => {
    const table = { ...EVENTS, columns: EVENTS.columns.filter((c) => !/int/.test(c.type ?? '')) };
    const { t, c } = choices('event-feed', {}, table);
    expect(c.sequence).toBe('');
    expect(t.problem!(table, c)).toMatch(/no whole-number column/);
  });

  it("pages one thing's events newest first, by the column that refers to it", () => {
    const b = build('event-timeline');
    expect(b.sql).toBe('SELECT *\nFROM order_events\nWHERE order_id = :order_id');
    expect(b.parameters.order_id).toMatchObject({ type: 'int', required: true });
    expect(b.keyset).toEqual(['occurred_at desc', 'id']);
    expect(b.description).toBe('The order_events rows of one order_id, newest first');
  });

  it('counts events per hour as each dialect truncates one, by kind', () => {
    const { c } = choices('event-counts');
    expect(c.group).toBe('event_type'); // named like a kind of event
    expect(build('event-counts').sql).toBe(
      [
        'SELECT CAST(occurred_at AS DATE) AS day, event_type, COUNT(*) AS events',
        'FROM order_events',
        'WHERE occurred_at >= :date_from AND occurred_at < :date_to',
        'GROUP BY CAST(occurred_at AS DATE), event_type',
        'ORDER BY day, event_type',
      ].join('\n'),
    );
    const hour = (dialect: string) => build('event-counts', dialect, { bucket: 'hour' }).sql.split('\n')[0];
    expect(hour('postgres')).toBe(
      "SELECT date_trunc('hour', occurred_at) AS hour, event_type, COUNT(*) AS events",
    );
    expect(hour('sqlite')).toContain("strftime('%Y-%m-%d %H:00', occurred_at) AS hour");
    expect(hour('mysql')).toContain('DATE_ADD(DATE(occurred_at), INTERVAL HOUR(occurred_at) HOUR) AS hour');
    expect(hour('clickhouse')).toContain('toStartOfHour(occurred_at) AS hour');
    const all = build('event-counts', 'postgres', { group: '' });
    expect(all.sql).toContain('GROUP BY CAST(occurred_at AS DATE)\nORDER BY day');
    expect(all.extra).toEqual({ cache_ttl: 60 });
    expect(all.name).toBe('order_events_per_day');
  });

  it("keeps each thing's newest event, ties broken by the key", () => {
    const b = build('latest-per-entity', 'postgres', { columns: ['event_type', 'occurred_at'] });
    expect(b.sql).toBe(
      [
        'SELECT order_id, event_type, occurred_at',
        'FROM (',
        '  SELECT order_id, event_type, occurred_at,',
        '    ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY occurred_at DESC, id DESC) AS latest_rank',
        '  FROM order_events',
        '  WHERE (:order_id IS NULL OR order_id = :order_id)',
        ') latest',
        'WHERE latest_rank = 1',
        'ORDER BY order_id',
      ].join('\n'),
    );
    expect(b.parameters.order_id).toMatchObject({ required: false });
    expect(b.extra).toEqual({ cache_ttl: 60 });
  });

  it('runs a report as an async job, and makes a job.finished webhook once saved', () => {
    const { t, c } = choices('async-report', { group: 'event_type', measure: 'sum:amount' });
    const b = t.build('postgres', EVENTS, c);
    expect(b.sql).toBe(
      [
        'SELECT event_type, SUM(amount) AS value',
        'FROM order_events',
        'WHERE occurred_at >= :date_from AND occurred_at < :date_to',
        'GROUP BY event_type',
        'ORDER BY value DESC',
      ].join('\n'),
    );
    expect(b.extra).toEqual({}); // a job's result isn't cached
    expect(b.webhook).toEqual({
      types: ['job.finished'],
      suffix: 'finished',
      description: 'When a order_events_report job ends: its status, rows and result_url',
    });
    expect(b.notes[0]).toContain('Prefer: respond-async');
    expect(t.needs!(c).map((n) => n.env)).toEqual(['QUERYAPIGATE_JOBS', 'QUERYAPIGATE_WEBHOOKS']);
    // without the webhook, a caller polls
    const quiet = t.build('postgres', EVENTS, { ...c, notify: false });
    expect(quiet.webhook).toBeUndefined();
    expect(quiet.notes[1]).toContain('polls');
    expect(t.needs!({ ...c, notify: false }).map((n) => n.env)).toEqual(['QUERYAPIGATE_JOBS']);
  });

  it('serves one row to subscribe to live, a webhook only when asked', () => {
    const { t, c } = choices('live-status', { key: 'order_id' });
    const b = t.build('postgres', EVENTS, c);
    expect(b.sql).toBe('SELECT *\nFROM order_events\nWHERE order_id = :order_id');
    expect(b.notes[0]).toContain('GET /live/order_events_live?order_id=');
    expect(b.webhook).toBeUndefined();
    expect(t.needs!(c).map((n) => n.env)).toEqual(['QUERYAPIGATE_LIVE_QUERIES']);
    expect(t.build('postgres', EVENTS, { ...c, notify: true }).webhook).toMatchObject({
      types: ['live.changed'],
      suffix: 'changed',
    });
  });
});

const settings = (value: 'on' | 'off') => () => ({
  items: [
    {
      id: 'jobs',
      title: 'Async jobs and webhooks',
      description: '',
      rows: ['QUERYAPIGATE_JOBS', 'QUERYAPIGATE_WEBHOOKS'].map((env) => ({
        label: env,
        description: '',
        env,
        value: env === 'QUERYAPIGATE_JOBS' ? value : 'on',
        source: 'env',
        env_value: null,
        experimental: true,
      })),
    },
  ],
});

const eventsSchema = () => ({ truncated: false, tables: [{ ...EVENTS, type: 'table' }] });

describe('Events templates - the screens', () => {
  it('lists them under Events', async () => {
    fakeBackend(baseRoutes());
    renderAt('/templates');
    await userEvent.click(await screen.findByRole('tab', { name: /Events/ }));
    expect(screen.getAllByRole('article').map((a) => a.getAttribute('aria-label'))).toEqual([
      'Event feed',
      'Entity timeline',
      'Event counts',
      'Latest per entity',
      'Async report',
      'Live status',
    ]);
  });

  it('counts per hour when asked, and by every event together', async () => {
    fakeBackend({ ...baseRoutes(), 'GET /api/v1/connections/lite/schema': eventsSchema });
    renderAt('/templates/event-counts');
    const sql = await screen.findByLabelText('SQL');
    expect(sql).toHaveTextContent('AS day, event_type, COUNT(*) AS events');
    await userEvent.click(screen.getByRole('tab', { name: 'Per' })); // the choices are tabs
    await userEvent.click(screen.getByRole('radio', { name: 'Hour' }));
    expect(sql).toHaveTextContent("strftime('%Y-%m-%d %H:00', occurred_at) AS hour"); // lite is SQLite
    await userEvent.click(screen.getByRole('tab', { name: 'Of each kind' }));
    await userEvent.selectOptions(screen.getByLabelText('Of each kind'), 'Every event together');
    expect(screen.getByLabelText('SQL')).toHaveTextContent(/AS hour, COUNT\(\*\) AS events/);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toContain('2Counted by');
  });

  it('says what an async report needs on, and opens New webhook filled in once it is saved', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/connections/lite/schema': eventsSchema,
      'GET /api/v1/settings': settings('off'),
      'GET /api/v1/webhooks': () => ({ items: [] }),
      'POST /api/v1/queries': () =>
        jsonResponse(
          { ...FILMS, name: 'order_events_report', latest_version: 1, versions: [version(1, 'published')] },
          201,
        ),
      'GET /api/v1/queries/order_events_report': () =>
        jsonResponse({ ...FILMS, name: 'order_events_report' }, 200, { ETag: ETAG }),
    });
    renderAt('/templates/async-report');
    const side = await screen.findByRole('complementary', { name: 'What it makes' });
    await waitFor(() => expect(side).toHaveTextContent('QUERYAPIGATE_JOBS Async jobs: off on this server'));
    expect(side).toHaveTextContent('QUERYAPIGATE_WEBHOOKS Webhooks');
    expect(side).not.toHaveTextContent('Webhooks: off');
    expect(side).toHaveTextContent('Webhookjob.finished');
    await userEvent.click(screen.getByRole('tab', { name: 'Tell your system' }));
    expect(screen.getByRole('checkbox', { name: 'Make a webhook once it’s saved' })).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Open in New API →' }));

    const form = await screen.findByRole('form', { name: 'New API' });
    expect(document.getElementById('newapi-summary')).toHaveTextContent('ThenNew webhook: job.finished');
    await userEvent.type(within(form).getByLabelText('Author'), 'bob');
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));

    // saved, then New webhook: only this API's job.finished events
    const hook = await screen.findByRole('form', { name: 'New webhook' });
    expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/queries')!.body).toMatchObject({
      name: 'order_events_report',
      tags: ['events', 'report', 'async'],
    });
    expect(within(hook).getByLabelText('Name')).toHaveValue('order_events_report-finished');
    expect(within(hook).getByRole('checkbox', { name: /job\.finished/ })).toBeChecked();
    expect(within(hook).getByRole('checkbox', { name: /query\.run/ })).not.toBeChecked();
    expect(within(hook).getByLabelText('Description')).toHaveValue(
      'When a order_events_report job ends: its status, rows and result_url',
    );
    expect(document.getElementById('newwebhook-summary')).toHaveTextContent('Onlyquery order_events_report');
    // Cancel goes back to the API just saved
    expect(within(hook).getByRole('link', { name: 'Cancel' })).toHaveAttribute(
      'href',
      '/queries/order_events_report',
    );
  });

  it('opens the API, not New webhook, when no webhook was asked for', async () => {
    fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/connections/lite/schema': eventsSchema,
      'POST /api/v1/queries': () =>
        jsonResponse(
          { ...FILMS, name: 'order_events_live', latest_version: 1, versions: [version(1, 'published')] },
          201,
        ),
      'GET /api/v1/queries/order_events_live': () =>
        jsonResponse({ ...FILMS, name: 'order_events_live' }, 200, { ETag: ETAG }),
    });
    renderAt('/templates/live-status');
    expect(await screen.findByLabelText('What an app subscribes to')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Tell a backend too' }));
    expect(screen.getByRole('checkbox', { name: 'Make a webhook once it’s saved' })).not.toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Open in New API →' }));
    const form = await screen.findByRole('form', { name: 'New API' });
    await userEvent.type(within(form).getByLabelText('Author'), 'bob');
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'New API' })).toBeNull());
    expect(screen.queryByRole('form', { name: 'New webhook' })).toBeNull();
  });
});
