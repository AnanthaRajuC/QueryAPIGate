import { describe, expect, it } from 'vitest';

import { FILMS, version } from '@/test/fixtures';

import {
  callTo,
  curlSnippet,
  fullUrl,
  languageSnippet,
  parquetSnippet,
  prometheusSnippet,
  writes,
} from './callSnippet';

const query = (extra: Parameters<typeof version>[2]) => ({
  ...FILMS,
  versions: [version(1, 'published', extra)],
});
const call = (extra: Parameters<typeof version>[2]) => {
  const q = query(extra);
  return callTo('https://api.example.com/', q, q.versions[0]!);
};

describe('a saved query, as a call to paste', () => {
  it('gives each parameter the value its own rules allow', () => {
    const c = call({
      placeholders: ['id', 'rate', 'kind', 'since', 'ids', 'flag', 'who'],
      parameters: {
        id: { type: 'integer', required: true, min: 2.5 },
        rate: { type: 'number', required: true, max: 0.5 },
        kind: { type: 'string', required: true, enum: ['PG', 'R'] },
        since: { type: 'string', required: true, example: '2026-01-01' },
        ids: { type: 'array', items: 'integer', required: true, min_items: 2 },
        flag: { type: 'boolean', required: true },
        who: { type: 'string', required: true, from_claim: 'sub' },
      },
    });
    expect(c.params).toEqual([
      ['id', 3],
      ['rate', 0.5],
      ['kind', 'PG'],
      ['since', '2026-01-01'],
      ['ids', [1, 1]],
      ['flag', 'true'],
    ]); // not `who`: the caller's token gives it
    expect(c.toFill).toEqual([]);
    expect(fullUrl(c)).toBe(
      'https://api.example.com/q/films?id=3&rate=0.5&kind=PG&since=2026-01-01&ids=1&ids=1&flag=true',
    );
  });

  it('is SQL that DuckDB reads, every row of it', () => {
    const c = call({
      placeholders: ['who'],
      parameters: { who: { type: 'string', required: true, example: "O'Brien" } },
    });
    expect(parquetSnippet(c)).toBe(
      "SELECT * FROM read_parquet(\n  'https://api.example.com/q/films?stream=true&format=parquet&who=O''Brien')",
    );
  });

  it('names what only its author could fill in, and leaves out what is optional', () => {
    const c = call({
      connection_name: null,
      placeholders: ['text', 'page_note', 'limit'],
      parameters: {
        text: { type: 'string', required: true, pattern: '[a-z]+' },
        page_note: { type: 'string', required: false },
        limit: { type: 'integer', required: false, default: 10 },
      },
    });
    expect(c.params).toEqual([
      ['text', 'YOUR_TEXT'],
      ['limit', 10],
      ['connection_name', 'YOUR_CONNECTION_NAME'],
    ]);
    expect(c.toFill).toEqual(['YOUR_TEXT', 'YOUR_CONNECTION_NAME']);
  });

  it('posts a query that writes', () => {
    const writes = call({
      sql: '-- close it\nUPDATE tickets SET status = :s',
      placeholders: [],
      parameters: {},
    });
    expect(writes.method).toBe('POST');
    expect(curlSnippet(writes)).toBe(
      "curl -X POST 'https://api.example.com/q/films' \\\n  -H 'X-API-Key: YOUR_API_KEY'",
    );
    expect(languageSnippet('python', writes)).toContain('requests.post(');
    expect(languageSnippet('javascript', writes)).toContain('method: "POST"');
    expect(languageSnippet('java', writes)).toContain('.POST(HttpRequest.BodyPublishers.noBody())');
    expect(call({}).method).toBe('GET');
  });

  it('tells a write by its first word, after any comments, in time on any text', () => {
    expect(writes('/* a */ -- b\n  /**/Insert INTO t VALUES (1)')).toBe(true);
    expect(writes('MERGE INTO t')).toBe(true);
    expect(writes('SELECT 1 -- update')).toBe(false);
    expect(writes('updated_at')).toBe(false);
    expect(writes('/* never closed update')).toBe(false);
    expect(writes('-- only a comment')).toBe(false);
    // a text the old pattern took exponential time to reject
    const started = performance.now();
    expect(writes('/*' + '*//*'.repeat(50_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('quotes what a shell or a language would read as something else', () => {
    const c = call({
      placeholders: ['q'],
      parameters: { q: { type: 'string', required: true, example: `it's "x" & y` } },
    });
    expect(curlSnippet(c)).toContain(`'https://api.example.com/q/films?q=it'\\''s%20%22x%22%20%26%20y'`);
    expect(languageSnippet('python', c)).toContain(`params={"q": "it's \\"x\\" & y"}`);
    expect(languageSnippet('java', c)).toContain('URI.create("https://api.example.com/q/films?q=it\'s%20');
  });

  it('scrapes the address it was given, with the token when there is one', () => {
    expect(prometheusSnippet(new URL('https://gw.example.com/'), true)).toBe(
      [
        'scrape_configs:',
        '  - job_name: queryapigate',
        '    scheme: https',
        '    authorization:',
        '      credentials_file: /run/secrets/metrics_token',
        '    static_configs:',
        '      - targets: ["gw.example.com:443"]',
      ].join('\n'),
    );
    expect(prometheusSnippet(new URL('http://10.0.0.5:5000/api'), false)).toContain(
      'metrics_path: /api/metrics\n    static_configs:\n      - targets: ["10.0.0.5:5000"]',
    );
  });
});
