import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';
import { baseRoutes, FILMS, version } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

// films, published as its only version: cached, masked, with agent writes behind approval - granted to the partner key
// (rate-limited, through its catalog collection) and the analyst role (through the lite connection), called by an
// agent, and exported nightly to a destination.
const PUBLISHED = {
  ...FILMS,
  latest_version: 1,
  has_draft: false,
  version_count: 1,
  versions: [
    version(1, 'published', {
      cache_ttl: 60,
      mask: [{ column: 'film.title', action: 'mask' }],
      agent_writes: 'approval',
    }),
  ],
};

const agent = {
  agent: 'claude-desktop',
  calls: 3,
  rows: 9,
  errors: 0,
  masked_calls: 3,
  first_seen: '2026-10-04 09:00:00',
  last_seen: '2026-10-04 10:00:00',
  connections: ['lite'],
  queries: { films: 3 },
  adhoc_calls: 0,
  refusals: {},
  top_statements: [],
  writes: 0,
};

const routes = () => ({
  ...baseRoutes(),
  'GET /api/v1/queries/films': () => jsonResponse(PUBLISHED, 200, { ETag: '"e1"' }),
  'GET /api/v1/usage/agents': () => ({
    since: '',
    until: '',
    sample_rate: 1,
    truncated: false,
    items: [agent],
  }),
  'GET /api/v1/exports': () => ({
    items: [
      {
        name: 'nightly-films',
        query: 'films',
        params: {},
        format: 'csv',
        destination: 'archive',
        path: 'films/{date}.csv',
        skip_empty: false,
        watermark: null,
        running: false,
        created_at: '2026-10-01 10:00:00',
        updated_at: '2026-10-01 10:00:00',
      },
    ],
  }),
});

const openFlow = async () => {
  await userEvent.click(await screen.findByRole('tab', { name: 'Flow' }));
  return within(await screen.findByRole('group', { name: 'Everything films touches' }));
};
const lane = (flow: ReturnType<typeof within>, name: string) => within(flow.getByRole('region', { name }));

describe('a query’s Flow tab', () => {
  it('shows everything the API touches, left to right, each box a link to where it is changed', async () => {
    fakeBackend(routes());
    renderAt('/queries/films');
    const flow = await openFlow();
    const who = lane(flow, 'Who calls');
    expect(who.getByRole('link', { name: /partner/ })).toHaveAttribute('href', '/api-keys/partner');
    expect(who.getByRole('link', { name: /analyst/ })).toHaveAttribute('href', '/roles');
    expect(who.getByRole('link', { name: /Administrators/ })).toBeInTheDocument();
    expect(await who.findByRole('link', { name: /1 agent/ })).toHaveTextContent('claude-desktop');
    const ways = lane(flow, 'Ways in');
    expect(ways.getByText('/q/films')).toBeInTheDocument();
    expect(ways.getByRole('link', { name: /MCP tool/ })).toHaveAttribute('href', '/mcp?tab=tools');
    expect(await ways.findByRole('link', { name: /nightly-films/ })).toHaveTextContent('csv → archive');
    const applies = lane(flow, 'What applies');
    expect(applies.getByRole('link', { name: /Rate limits/ })).toHaveTextContent('1 of 2 callers');
    expect(applies.getByRole('link', { name: /Rate limits/ })).toHaveTextContent('60/minute');
    expect(applies.getByText(/1 rule on the query/)).toBeInTheDocument();
    expect(applies.getByText('Cached 60 s')).toBeInTheDocument();
    expect(applies.getByRole('link', { name: /Writes need approval/ })).toHaveAttribute('href', '/approvals');
    expect(applies.getByText('Any address')).toBeInTheDocument(); // no IP allow-list: said, quietly
    expect(lane(flow, 'The API').getByText('films')).toBeInTheDocument();
    const reads = lane(flow, 'Reads');
    expect(reads.getByRole('link', { name: /lite/ })).toHaveTextContent('sqlite connection');
    expect(reads.getByText('film')).toBeInTheDocument(); // FROM film
    expect(lane(flow, 'Feeds').getByRole('link', { name: /archive/ })).toHaveAttribute(
      'href',
      '/destinations',
    );
    // and the lines between the lanes
    await waitFor(() => expect(document.querySelectorAll('.flow-lines path').length).toBeGreaterThan(0));
  });

  it('says a draft is not served, and draws no Feeds lane without an export', async () => {
    fakeBackend(baseRoutes()); // films: v1 published, v2 a draft - the draft opens
    renderAt('/queries/films');
    const flow = await openFlow();
    expect(lane(flow, 'Ways in').getByText('Not served')).toBeInTheDocument();
    expect(lane(flow, 'Ways in').queryByText(/MCP tool/)).toBeNull();
    expect(flow.queryByRole('region', { name: 'Feeds' })).toBeNull();
  });
});
