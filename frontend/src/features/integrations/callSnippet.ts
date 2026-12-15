import type { ParameterRule, Query, QueryVersion } from '@/features/repository/api';
import { shQuote } from '@/lib/sql';
import { isObjectList, itemsLabel } from '@/features/repository/paramItems';

// A saved query's call, ready to paste: its URL, with a value for each parameter that the query itself gives - an
// example, its default, the first of its choices, a number in its range - and YOUR_<NAME> where it gives none.

export const API_KEY = 'YOUR_API_KEY';

type Value = string | number;

export interface Call {
  method: 'GET' | 'POST';
  /** Without its parameters. */
  url: string;
  params: [string, Value | Value[]][];
  /** What has to be filled in by hand: YOUR_<NAME>. */
  toFill: string[];
}

const placeholder = (name: string) => `YOUR_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;

/** A value the rule allows, or null when only its author could say one. */
function sample(rule: ParameterRule | undefined): Value | Value[] | null {
  const given = [rule?.example, rule?.default, rule?.enum?.[0]].find((x) => x !== undefined && x !== null);
  if (Array.isArray(given)) return given.length ? (given as unknown[]).map(asValue) : null;
  if (given !== undefined) return rule?.type === 'array' ? [asValue(given)] : asValue(given);
  if (rule?.type === 'array') {
    if (isObjectList(rule)) return null; // a list of objects (a step's for_each): only its author knows one
    const item = sample({ ...rule, type: itemsLabel(rule.items) as ParameterRule['type'], items: undefined });
    return item === null || Array.isArray(item)
      ? null
      : Array<Value>(Math.max(1, rule.min_items ?? 1)).fill(item);
  }
  if (rule?.type === 'integer' || rule?.type === 'number') {
    const value = rule.min ?? Math.min(1, rule.max ?? 1);
    return rule.type === 'integer' ? Math.ceil(value) : value;
  }
  return rule?.type === 'boolean' ? 'true' : null;
}

const asValue = (x: unknown): Value => (typeof x === 'number' ? x : String(x));

const WRITES = new Set(['insert', 'update', 'delete', 'merge', 'replace']);

/** Whether `sql` starts - after whitespace and comments - with a statement that writes. A scan, not one regular
 * expression: comments and whitespace repeated in a pattern can take exponential time to fail on a long text. */
export function writes(sql: string) {
  let at = 0;
  for (;;) {
    while (at < sql.length && /\s/.test(sql[at]!)) at++;
    if (sql.startsWith('--', at)) {
      const end = sql.indexOf('\n', at);
      if (end < 0) return false;
      at = end + 1;
    } else if (sql.startsWith('/*', at)) {
      const end = sql.indexOf('*/', at + 2);
      if (end < 0) return false;
      at = end + 2;
    } else break;
  }
  return WRITES.has(/^[a-z]+/i.exec(sql.slice(at, at + 8))?.[0].toLowerCase() ?? '');
}

/** The call to `query`'s published version `v` on the server at `base`. */
export function callTo(base: string, query: Query, v: QueryVersion): Call {
  const call: Call = {
    method: writes(v.sql ?? '') ? 'POST' : 'GET',
    url: `${base.replace(/\/+$/, '')}/q/${encodeURIComponent(query.name)}`,
    params: [],
    toFill: [],
  };
  const add = (name: string, value: Value | Value[] | null) => {
    if (value === null) call.toFill.push(placeholder(name));
    call.params.push([name, value ?? placeholder(name)]);
  };
  for (const name of v.placeholders) {
    const rule = v.parameters[name];
    if (rule?.from_claim) continue; // from the caller's token
    const value = sample(rule);
    const needed = rule ? rule.required : true;
    if (needed || rule?.example != null || rule?.default != null) add(name, value);
  }
  if (!v.connection_name) add('connection_name', null);
  return call;
}

/** Its URL, parameters and all: a list's items each its own, `?ids=1&ids=2`. */
export function fullUrl({ url, params }: Call): string {
  const pairs = params.flatMap(([name, value]) =>
    [value].flat().map((x) => `${encodeURIComponent(name)}=${encodeURIComponent(x)}`),
  );
  return pairs.length ? `${url}?${pairs.join('&')}` : url;
}

export const LANGUAGES = [
  { id: 'python', label: 'Python', logo: 'python', run: 'Needs the requests package.' },
  { id: 'javascript', label: 'JavaScript', logo: 'javascript', run: 'For Node, as a module: an .mjs file.' },
  {
    id: 'java',
    label: 'Java',
    logo: 'openjdk',
    run: 'Java 11 or later: save as Example.java, run java Example.java.',
  },
] as const;

export type Language = (typeof LANGUAGES)[number]['id'];

/** `curl`, for a terminal. */
export function curlSnippet(call: Call): string {
  const post = call.method === 'POST' ? ' -X POST' : '';
  return `curl${post} ${shQuote(fullUrl(call))} \\\n  -H ${shQuote(`X-API-Key: ${API_KEY}`)}`;
}

export function languageSnippet(language: Language, call: Call): string {
  const quote = (x: unknown) => JSON.stringify(x);
  const post = call.method === 'POST';
  const url = quote(fullUrl(call));
  switch (language) {
    case 'python': {
      // a JSON string, number or list of them is a Python one too
      const params = call.params
        .map(([name, value]) => `${quote(name)}: ${JSON.stringify(value)}`)
        .join(', ');
      return [
        'import requests',
        '',
        `response = requests.${post ? 'post' : 'get'}(`,
        `    ${quote(call.url)},`,
        ...(params ? [`    params={${params}},`] : []),
        `    headers={"X-API-Key": ${quote(API_KEY)}},`,
        '    timeout=30,',
        ')',
        'response.raise_for_status()',
        'print(response.json())',
      ].join('\n');
    }
    case 'javascript':
      return [
        `const response = await fetch(${url}, {`,
        ...(post ? ['  method: "POST",'] : []),
        `  headers: { "X-API-Key": ${quote(API_KEY)} },`,
        '});',
        'if (!response.ok) throw new Error(await response.text());',
        'console.log(await response.json());',
      ].join('\n');
    case 'java':
      return [
        'import java.net.URI;',
        'import java.net.http.*;',
        '',
        'public class Example {',
        '  public static void main(String[] args) throws Exception {',
        `    HttpRequest request = HttpRequest.newBuilder(URI.create(${url}))`,
        `        .header("X-API-Key", ${quote(API_KEY)})`,
        ...(post ? ['        .POST(HttpRequest.BodyPublishers.noBody())'] : []),
        '        .build();',
        '    HttpResponse<String> response = HttpClient.newHttpClient()',
        '        .send(request, HttpResponse.BodyHandlers.ofString());',
        '    System.out.println(response.body());',
        '  }',
        '}',
      ].join('\n');
  }
}

/** The call as SQL for DuckDB, which Superset reads this server through: every row, as Parquet. */
export function parquetSnippet(call: Call): string {
  const all: Call = { ...call, params: [['stream', 'true'], ['format', 'parquet'], ...call.params] };
  return `SELECT * FROM read_parquet(\n  ${sqlQuote(fullUrl(all))})`;
}

const sqlQuote = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** The queries a key may run, as OpenAPI - and TypeScript types from it. */
export function openApiSnippet(base: string): string {
  const url = `${base.replace(/\/+$/, '')}/openapi.json`;
  return [
    `curl ${shQuote(url)} \\\n  -H ${shQuote(`X-API-Key: ${API_KEY}`)} -o openapi.json`,
    'npx openapi-typescript openapi.json -o api.d.ts',
  ].join('\n');
}

/** A job for prometheus.yml. `token`: /metrics needs one (QUERYAPIGATE_METRICS_TOKEN). */
export function prometheusSnippet(base: URL, token: boolean): string {
  const port = base.port || (base.protocol === 'https:' ? '443' : '80');
  const prefix = base.pathname.replace(/\/+$/, '');
  return [
    'scrape_configs:',
    '  - job_name: queryapigate',
    ...(base.protocol === 'https:' ? ['    scheme: https'] : []),
    ...(prefix ? [`    metrics_path: ${prefix}/metrics`] : []),
    ...(token ? ['    authorization:', '      credentials_file: /run/secrets/metrics_token'] : []),
    '    static_configs:',
    `      - targets: ["${base.hostname}:${port}"]`,
  ].join('\n');
}
