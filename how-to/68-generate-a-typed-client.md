# How to generate a typed client from your saved queries

**Time:** 10 minutes. **You'll end up with:** TypeScript types for a saved query's rows, generated from your own
server, so a column renamed in the query fails to compile in the application that reads it - not in production.

> **Experimental** - typed result columns are new and may change in any minor release
> ([ADR 0034](../documentation/adr/0034-typed-result-columns.md),
> [what experimental means](../CHANGELOG.md#versioning-and-compatibility)).

How it works: when a saved query is saved, QueryAPIGate runs it for no rows and reads each result column's type from
the database. `/openapi.json` then describes each query's rows with one property per column, typed - and any OpenAPI
code generator turns that into types or classes. The reference is
[Typed result columns](../documentation/API.md#typed-result-columns).

## Step 1: a server with the examples

```bash
pip install "queryapigate[server]"
QUERYAPIGATE_API_KEY=dev-key QUERYAPIGATE_LOAD_EXAMPLES=1 queryapigate serve
```

The examples are described as they load. Open the Console at <http://localhost:5000/console>, then **API** →
**example_top_films** → **SQL**: under **Result columns**, each column's type, and the database's own name for it.

## Step 2: fill in what the database couldn't type

The examples run on SQLite, which reports a type only for a plain column: `rentals` and `rank` are a `COUNT(*)` and a
`RANK()`, so they're `unknown`. Declare them with `column_types` in a new version - it may only fill what's unknown,
and a type the database contradicts is refused:

```bash
curl -s -H 'X-API-Key: dev-key' http://localhost:5000/api/v1/queries/example_top_films \
  | python3 -c "import json,sys; v=json.load(sys.stdin)['versions'][-1]; print(json.dumps({
      'sql': v['sql'], 'connection_name': v['connection_name'], 'description': v['description'],
      'parameters': v['parameters'], 'columns': v['columns'], 'publish': True,
      'column_types': {'rentals': 'integer', 'rank': 'integer'}}))" \
  | curl -s -X POST -H 'X-API-Key: dev-key' -H 'Content-Type: application/json' -d @- \
      http://localhost:5000/api/v1/queries/example_top_films/versions > /dev/null
```

On PostgreSQL, MySQL, ClickHouse, DuckDB, Trino or H2 you rarely need this: they report every column's type,
expressions included.

## Step 3: generate the types

`/openapi.json` lists the queries the key may run, so fetch it with the key the application will use:

```bash
curl -s -H 'X-API-Key: dev-key' http://localhost:5000/openapi.json -o openapi.json
npx openapi-typescript openapi.json -o api.d.ts
```

Each query's row is a schema of its own, `run_<query>_row`:

```ts
run_example_top_films_row: {
    title: string | null;
    category: string | null;
    rating: string | null;
    /** Format: int64 */
    rentals: number | null;
    /** Format: int64 */
    rank: number | null;
};
```

Every column is `| null` unless the database says it can't be null.

## Step 4: use them

```ts
import type { components, paths } from './api';

type TopFilm = components['schemas']['run_example_top_films_row'];
type TopFilmsQuery = NonNullable<paths['/q/example_top_films']['get']['parameters']['query']>;

export async function topFilms(query: TopFilmsQuery = {}): Promise<TopFilm[]> {
  const params = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));
  const res = await fetch(`http://localhost:5000/q/example_top_films?${params}`, {
    headers: { 'X-API-Key': process.env.QAG_KEY ?? '' },
  });
  if (!res.ok) throw new Error((await res.json()).error);
  return res.json();
}

export function label(film: TopFilm) {
  return `#${film.rank} ${film.title} (${film.rentals} rentals)`;
}
```

The parameters are typed too: `topFilms({ category: 'Horror' })` doesn't compile, because `category` is one of the
query's declared values. And `film.rentls` doesn't either:

```text
error TS2551: Property 'rentls' does not exist on type '{ title: string | null; ... }'. Did you mean 'rentals'?
```

For Java, Go, Python or any of the ~50 languages `openapi-generator` supports, generate from the same file - each
`run_<query>_row` becomes a model of its own:

```bash
npx @openapitools/openapi-generator-cli generate -i openapi.json -g java -o clients/java
```

## Step 5: when a query changes

Regenerate the types after a query's columns change, and the compiler shows every place in the application that reads
what changed. Before that, QueryAPIGate warns whoever changes the query: the editor's Validate lists what a new version
changes against the published one - a column removed, its type changed - with the keys that ran the query in the last
7 days, and the Console asks before publishing it.

If a table behind a `SELECT *` changes, describe the query again - **Describe again** under its result columns, or:

```bash
curl -s -X POST -H 'X-API-Key: dev-key' http://localhost:5000/api/v1/queries/example_top_films/versions/2/describe
```

## What to know

- **What a key sees is what it gets.** A key with masking rules gets them in its schema too: a hashed column is a
  16-character string, a dropped one isn't there.
- **The shapes are the wire's.** A `DECIMAL` is a JSON number with its exact digits; a timestamp without a zone is
  `"2026-12-01 10:00:00"`, not ISO 8601's `T`; an array is its JSON text, `"[1, 2]"`. The full table is in
  [Typed result columns](../documentation/API.md#typed-result-columns).
- **SQLite's types are what its tables declare.** SQLite doesn't enforce them unless a table is `STRICT`.
