import { describe, expect, it } from 'vitest';

import type { RunEvent } from '@/app/events';

import { pathOf, trafficCounts, trafficEdges } from './traffic';

const run = (entry: RunEvent['entry']): RunEvent => ({
  type: 'query.run',
  source: entry.transport ?? null,
  query: 'films',
  version: 1,
  connection_name: 'lite',
  entry,
});

describe("a query's traffic, as lines", () => {
  it('counts the 24 hours by line: key to way in, through what applies and the cache, to its connection and destinations', () => {
    const counts = trafficCounts({
      byPath: { app: 7, 'app|mcp': 0, 'partner|rest': 3 },
      byTransport: { rest: 10, mcp: 2, export: 4 },
      byDestination: { 's3://out/': 4 },
      total: 16,
      feeds: [{ name: 'nightly', destination: 's3://out/' }],
      connection: true,
    });
    expect(counts).toMatchObject({
      'key:partner|rest': 3,
      'rest|applies': 10,
      'mcp|applies': 2,
      'export:nightly|applies': 4,
      'applies|query': 16,
      'query|cache': 16,
      'cache|conn': 16,
      'query|dest:s3://out/': 4,
    });
    expect(counts).not.toHaveProperty('export|applies'); // an export comes in through its own box
  });

  it("follows a run's own way: its key, its way in or export, and where it wrote", () => {
    expect(pathOf(run({ key_name: 'app', transport: 'mcp', status: 'success' }), [])).toEqual([
      'key:app|mcp',
      'mcp|applies',
      'applies|query',
      'query|cache',
      'cache|conn',
    ]);
    const exports = [{ name: 'nightly', destination: 's3://out/' }];
    expect(
      pathOf(run({ transport: 'export', destination: 's3://out/', status: 'success' }), exports),
    ).toEqual([
      'export:nightly|applies',
      'applies|query',
      'query|cache',
      'cache|conn',
      'query|dest:s3://out/',
    ]);
  });

  it('draws the lines with runs, between boxes that are drawn: thick by the day, dotted and coloured by now', () => {
    const drawn = new Set(['key:app', 'rest', 'applies', 'query', 'cache', 'conn']);
    const edges = trafficEdges(
      { 'key:app|rest': 9, 'rest|applies': 36, 'key:gone|rest': 5, 'mcp|applies': 0 },
      {
        lines: {
          'rest|applies': { perSecond: 3, failed: true },
          'cache|conn': { perSecond: 0.1, failed: false },
        },
      },
      drawn,
    );
    expect(edges.map((e) => [e.from, e.to, e.weight, e.dots, e.tone])).toEqual([
      ['key:app', 'rest', 0.5, 0, undefined],
      ['rest', 'applies', 1, 2, 'bad'],
      ['cache', 'conn', 0, 1, undefined], // no runs in the day's history yet, but one now
    ]);
  });
});
