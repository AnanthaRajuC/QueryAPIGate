# ADR 0034: Typed result columns: a saved query's columns and their types, known before it runs

- **Status:** Accepted (2026-12-01): built on `feat/typed-result-columns`, shipping experimental. Section 11's two
  questions are decided there. First proposed 2026-11-30.
- **Date:** 2026-11-30
- **Backlog:** #106. It also picks up what BACKLOG #86's MCP work left open: "Real per-column types remain
  un-started design work if ever wanted - a saved query's result columns are still only known once it runs."

## Context

Since 0.53.0, a result keeps its types on the wire (rc1's B6, `formats.py`):

- a `TIMESTAMPTZ` keeps its offset;
- a `DECIMAL` is its exact digits;
- binary is base64.

What nothing describes is the result **before** it runs. A saved query's contract is only half written:

- **REST.** `/openapi.json` declares every saved query's rows as `{type: object}` (`openapi._ROWS`). A client
  generated from it gets `{[key: string]: unknown}` in TypeScript, or `Map<String, Object>` in Java.
- **MCP.** A saved query's tool declares `{rows: [object], truncated}` (`mcp_server.ROWS_OUTPUT_SCHEMA`). Its rows
  carry the column descriptions (`column_descriptions`) but no types.
- **Exports.** Parquet works out each column's type from the values in that run (`parquet.py`). A column with no
  values, which includes every column of an empty result, becomes `VARCHAR`. A `DECIMAL`'s scale follows the
  largest one seen. So a nightly export can write a different Parquet schema from one night to the next, which
  breaks the Iceberg, Delta or Hive table it feeds.
- **Changes.** When an administrator edits a saved query and drops `amt`, renames it, or changes its type,
  nothing notices. Every application calling the query finds out at run time.

The information exists: every driver reports a result's columns, and most report their types. The runners read
the names from `cursor.description` and drop the rest (`runners._fetch_page`).

The value a caller receives depends on what the **driver** hands Python, not on the database's name for the type.
The data plane already encodes this, type by type, for PostgreSQL and MySQL (`dataplane/src/render.rs`,
`value()`), because it must write exactly what Python writes:

- MySQL's `BOOLEAN` is a `TINYINT(1)`, so it arrives as `0`/`1`;
- MySQL's `TIME` arrives as an interval;
- MySQL's `JSON` arrives as text;
- PostgreSQL's `JSONB` arrives parsed.

A type declared for a column is therefore a promise about the wire, and it has to be the same promise on both
paths.

## Decision

### 1. A column's type is a wire kind, plus the database's own name

A saved query version's result is described as an ordered list of columns:

```json
{"name": "amount", "kind": "decimal", "db_type": "numeric(12,2)", "nullable": true}
```

- **`name`:** as the response writes it. Duplicate names go through the same renaming the response applies
  (`formats._unique`).
- **`kind`:** one of a fixed set, each with exactly one wire shape (the table below). A kind is decided by what
  the value is on the wire, never by the database's name alone.
- **`db_type`:** the database's own name for the type, as the driver reports it. It is informative: shown in the
  Console, and in the schema as `x-queryapigate-db-type`.
- **`nullable`:** `false` only where the database says so (ClickHouse's non-`Nullable` types, and drivers that
  report `NOT NULL`). Otherwise `true`.

| Kind | Wire value (JSON) | JSON Schema (OpenAPI 3.0.3) | For example |
|---|---|---|---|
| `integer` | number | `type: integer, format: int64` | `int2/4/8`, `INT`, `BIGINT`, MySQL `BOOLEAN`, `Int32` |
| `decimal` | number, exact digits | `type: number` | `NUMERIC`, `DECIMAL(p,s)` |
| `float` | number | `type: number, format: double` | `REAL`, `DOUBLE`, `Float64` |
| `boolean` | `true`/`false` | `type: boolean` | PostgreSQL `BOOL`, DuckDB `BOOLEAN`, ClickHouse `Bool` |
| `string` | string | `type: string` | `TEXT`, `VARCHAR`, `ENUM`, MySQL `JSON` |
| `uuid` | string | `type: string, format: uuid` | `UUID` |
| `date` | `2026-11-30` | `type: string, format: date` | `DATE` |
| `timestamp` | `2026-11-30 12:03:10[.ffffff]` | `type: string`, a pattern | `TIMESTAMP`, `DATETIME` |
| `timestamptz` | `2026-11-30T12:03:10[.ffffff]+05:30` | `type: string, format: date-time` | `TIMESTAMPTZ` |
| `time` | `12:03:10[.ffffff]`, with an offset for `TIMETZ` | `type: string`, a pattern | `TIME`, `TIMETZ` |
| `interval` | Python's text of a `timedelta` | `type: string` | `INTERVAL`, MySQL `TIME` |
| `binary` | base64 | `type: string, format: byte` | `BYTEA`, `BLOB`, `VARBINARY` |
| `json` | an object or array as its JSON text, a scalar as itself | no `type` | PostgreSQL `JSON`/`JSONB` |
| `array` | the array as its JSON text, `"[1, 2]"` | `type: string`; `items` in the record | `int[]`, `Array(String)`, DuckDB `LIST` |
| `unknown` | any | no `type` | anything else; see sections 2 and 4 |

Some wire shapes need care:

- **An array is written as its JSON text,** `"[1, 2]"`, as every list and object in a result is (`formats._cell()`,
  and the data plane alike). So its schema is a string, and its elements' kind is kept in the record (`items`).
  *(Found by the conformance test while building: the proposal declared it `type: array`.)*

- **A timestamp without a zone isn't `format: date-time`.** It has a space and no offset, so it isn't RFC 3339.
  It gets a pattern instead, so a generated client doesn't parse it as one. Changing that wire shape is out of
  scope: B6 froze it.
- **`NaN` and the infinities are written as strings** (B6). A `decimal` or `float` column that holds one breaks
  its `number` type. The documentation says so, and the conformance test (section 9) doesn't use them.
- **Integers past 2^53** lose precision in JavaScript. `format: int64` tells a generator to use a big integer
  type where it has one.

The mapping is per dialect and lives in one module, `resultcolumns.py`. A test pins it against `render.rs`'s
`value()`, so the data plane and the declared kinds can't drift apart (section 9).

### 2. Where the types come from: a describe when a version is saved

When a SQL version is saved (`services.queries.create`, `add_version`), or validated in the editor, the server
**describes** it: it runs the statement so that it returns no rows, and reads the column types the driver
reports. How the server reads the types:

| Engine | How | What the types are |
|---|---|---|
| PostgreSQL (and YugabyteDB, PgBouncer) | `LIMIT 0`, `cursor.description` type OIDs, named through `pg_type` | Exact |
| MySQL, MariaDB | `LIMIT 0`, the field type and its flags (unsigned, binary) | Exact |
| ClickHouse | `LIMIT 0` with `with_column_types` | Exact, with nullability |
| DuckDB | `LIMIT 0`, `description` | Exact |
| Trino | `LIMIT 0`, `description` | Exact |
| H2, JDBC | `LIMIT 0`, the result set's metadata | Exact |
| SQLite | A temporary view over the statement, in an in-memory connection that attaches the file read-only, then `PRAGMA table_info` | Declared types of plain columns, and of `CAST`s on newer SQLite (3.45 yes, 3.34 no); other expressions are `unknown` |
| MongoDB | None | `unknown`, unless declared (section 4) |

The describe is careful about what it runs and what it touches:

- **Only reads are described.** A statement `sqltools.is_read_only()` doesn't pass, including an agent-write
  query's (ADR 0008), is never run. Its columns are `unknown`, with the reason.
- **Parameters** are bound with their `default`, else their `example`, else `NULL`. Types don't depend on the
  values.
  - A `{name}` text parameter with neither a default nor an example can't be bound, so that version isn't
    described.
  - An `embed` parameter (ADR 0025) is bound as `NULL`. It is never sent to the embedding provider.
- **It runs on the normal run path.** It uses the query's connection, in the query's workspace, in a read-only
  session where the connection has one, with the run timeout capped at 10 seconds.
- **SQLite** attaches only the connection's own file, after the same path checks the connection passes today. A
  read-only connection refuses even a temporary view, so the view lives in a separate in-memory database. Tried
  on 2026-11-30: plain columns and `CAST`s get their declared types, expressions get none. *(CI found while building:
  SQLite 3.34, Red Hat's, keeps no `CAST`'s type in a view.)* Each declared type is
  mapped by SQLite's affinity rules.
- **A failed describe never fails the save.** If the database is unreachable or the describe times out or errors,
  the version is saved with no types and the reason. The Console shows the reason, and section 3 fills the types
  in later.

### 3. Filling them in later: the first run, a refresh, and the CLI

A version can be saved without types: when a describe failed, or when the version arrived through configuration as
code, a bundle import, or an upgrade from a release before this one. Three things fill the types in:

- **The first run.** When Python runs a version that has no types, it describes it right after, once per version
  and not once per run: one more zero-row statement, through the same path as a save's describe, so no runner
  changes what it returns. Each process remembers which versions already have types, so a typed version costs one
  lookup in memory. *(Changed while building: the proposal read the run's own `cursor.description`, which would
  have changed every runner's return value for one call per version.)*
  - The data plane doesn't record types. It serves PostgreSQL and MySQL versions, which the save-time describe
    already covers.
- **Refresh.** `POST /api/v1/queries/{name}/versions/{n}/describe` (an editor's action, audited) describes the
  version again. The Console's Refresh button calls it. Use it after an `ALTER TABLE` behind a `SELECT *`.
- **The CLI.** `queryapigate describe [<name> ... | --all]` describes untyped or named versions. It can run as a
  step after deploying configuration as code. That way a server never waits on a database at start, and every
  query still gets its types.

`queryapigate examples load` describes its queries as it saves them (a local SQLite file), so the examples show
types from the start.

Configuration-as-code apply and bundle imports don't describe. A server applying a hundred queries at start must
not wait on a hundred databases.

### 4. Declared types fill what a describe can't

A definition may name kinds for columns the describe can't type:

```json
"column_types": {"total": "decimal", "customer": "json"}
```

- This is for MongoDB queries, SQLite expressions and `unknown` columns.
- It sits beside `column_descriptions`, and it is part of the definition: bundles carry it, and configuration as
  code compares it.
- **A declared kind only fills `unknown`.** Contradicting a kind the database reported is refused at save, with
  both kinds in the message. The database is the truth, and a contract the server can't keep is worse than none.
- **A declared kind is a promise the server doesn't check at run time.** The documentation says so. Exports don't
  rely on it (section 7).

### 5. Where the types are kept

They are kept in a new table, `query_result_columns`:

- **Key:** `(workspace, query_name, version)`.
- **Columns:** the column list (JSON), `source` (`describe`, `run`), `described_at`, and `error` (why there are
  none).

They are not stored in the version's definition. The types are **derived** from the SQL, the connection and the
database's schema at a point in time, and they change on a refresh while the version doesn't. Keeping them out
of the definition has three effects:

- the saved-query format, which rc1 freezes, gains only `column_types` (section 4), written by people;
- a refresh doesn't change a version's `etag`, so it doesn't conflict with an open editor;
- configuration as code never sees a difference that no one wrote.

Some rules for the table:

- **Rows are keyed by workspace.** Three past bugs keyed state by name alone and crossed workspaces: the
  rate-limit buckets (#139), the rekey (#176), and the workspace review's findings. A test pins the isolation: two
  workspaces' same-named queries keep separate types.
- **Rows are deleted** with their version or query.
- **Upgrades.** The SQLite and PostgreSQL metadata stores both get the migration. The upgrade fixtures and the
  rolling-upgrade test cover it, and an older node beside a newer one ignores the table.

### 6. Every surface serves the same schema, per caller

`resultcolumns.row_schema(version, permission)` builds a row's JSON Schema:

- the kinds;
- `column_descriptions` as each property's `description`;
- the caller's masking (below).

Every property is `required`, because a row always has every column, possibly null. A row is **not** closed
(`additionalProperties` is left open), so a query whose shape drifted doesn't make a strict client reject every
response.

It is served in four places:

- **`/openapi.json`:** `GET`/`POST /q/<name>`'s JSON rows. The spec is already built per caller
  (`describe_saved_queries(permission)`).
- **MCP:** each saved query tool's `outputSchema` (`list_tools_for(permission)`), replacing descriptions without
  types.
- **`/catalog`:** each entry gains `columns`.
- **Live queries (ADR 0033):** they push the same rows, so their documentation points at the same schema.

**Masking changes a column's type,** so each caller's schema applies the query's rules and the caller's
(`masking.describe()`):

| Action | The column becomes |
|---|---|
| `drop` | Absent from the schema |
| `null` | No `type`, `nullable`; described as always null for this caller |
| `hash` | `string`, 16 hex characters |
| `mask` | A `string` column stays `string`; any other column is always null |
| `keep` | Unchanged |

A query the caller's masking can't resolve is refused for that caller, so it isn't listed, as today.

The Management API's version detail gains `result_columns` (the column list, `source`, `described_at`, `error`).
The editor's validate response returns them too, with section 8's changes.

### 7. Exports keep their schema

A Parquet export, or a streamed or scheduled one, uses the declared kinds for its column types where the engine
enforces them: every engine but SQLite and MongoDB, and not a kind declared by people (section 4). An empty result
writes the full schema, and a column of nulls keeps its type.

When a value doesn't fit its column's kind, the export **fails**. The error names the column and says the query's
result changed shape, so refresh its types. That can only happen after a schema change behind the query.
Inferring a new type silently would be the very schema drift this section exists to stop.

SQLite, MongoDB and `unknown` columns are inferred from the values, as today.

### 8. A save says what it changes for callers

When a new version is saved or validated, its columns are compared with the **published** version's. Each change
is reported:

- **Breaking:**
  - a column removed;
  - a column's kind changed;
  - a column that stops being nullable, or starts.
- **Order:** the column order changed, which CSV, TSV and XLSX consumers read by position.
- **Added:** a new column.

A breaking change also says who it affects: the distinct callers that ran the query in the last 7 days, from the
run history the per-agent usage view already reads (ADR 0006).

- **The Console's editor** shows the changes before publishing, and asks for confirmation when a breaking change
  has callers.
- **The API reports and doesn't block.** `add_version` and `publish` return the changes, and the publish audit
  entry records them.

Blocking is an open question (section 11).

### 9. What must hold before it is Accepted

1. **Conformance, on real databases in CI:** PostgreSQL, MySQL, MariaDB, ClickHouse, DuckDB, SQLite, H2 and
   Trino.
   - A query selects one column of each kind its engine has. It is described, then run.
   - Every row must validate against the declared schema: from REST on Python, from REST on the data plane (for
     PostgreSQL and MySQL), and from MCP's `structuredContent`.
   - The test also pins `resultcolumns.py`'s PostgreSQL and MySQL kinds against the type names `render.rs`'s
     `value()` handles.
2. **Safety tests.** Nothing that writes is ever described. Two workspaces' same-named queries keep separate
   types. A failed describe saves the version with the reason.
3. **The hot path is unchanged.** `benchmarks/oltp.py` before and after, on Python and on the data plane, is
   within noise. A typed version costs one lookup in memory.
4. **Upgrades.** The migration runs on both metadata stores. The previous release's fixtures upgrade cleanly. A
   rolling upgrade serves throughout.
5. **Documentation.** A how-to, "Generate a typed client from a saved query", using `openapi-typescript` and
   `openapi-generator`. Updates to API.md and MCP.md, including the limits: SQLite's types are declared, not
   enforced; `NaN` is a string; integers past 2^53. A changelog entry.

### 10. It ships experimental

`result_columns`, `column_types`, the describe endpoint and `queryapigate describe` go into
`experimental.py`'s registry. Typed rows in `/openapi.json` and MCP are additive. They narrow `{type: object}` to
named properties, and a client generated from today's schema keeps working. Graduation is decided with the rc1
list of what stays experimental; the workspaces decision already holds rc1 back.

### 11. Decided (2026-12-01)

1. **Warn, don't block.** Publishing a breaking change that recent callers depend on is reported - by Validate,
   with the callers, and in the audit log - and the Console asks for confirmation; the API doesn't refuse it. An
   administrator may have told the callers already, and with no deployments depending on it yet there is nothing a
   block would protect.
2. **Graduate before rc1.** It ships experimental and graduates in a later 0.x release, before 1.0.0-rc1 - rc1 is
   still a few releases away, so its shape can settle first.

## Alternatives considered

- **Infer types from the SQL alone,** with sqlglot and the connection's schema. Masking already traces each result
  column to its source columns.
  - Rejected as the source of types. A function's or an expression's type needs every dialect's typing rules, and
    sqlglot's `annotate_types` covers them unevenly. Views and `SELECT *` need the live schema anyway.
  - The database already knows, and a describe asks it. It may still serve, later, as a fallback for SQLite
    expressions.
- **Learn types from values at run time,** as Parquet does now. Rejected: nulls and empty results carry no type,
  and the types drift from run to run. That is the problem being fixed.
- **Declare every column by hand.** Rejected as the main source: tedious, and silently wrong after a change. Kept
  only to fill `unknown` (section 4).
- **Describe on every run, or validate each response.** Rejected: a cost on the hot path that performance work has
  kept small, for a check that a describe and a refresh make unnecessary.
- **Store the types in the version's definition.** Rejected: derived data in a format people write and rc1
  freezes. Every refresh would change the version's `etag`, and configuration as code would report differences no
  one made (section 5).
- **Closed rows** (`additionalProperties: false`). Rejected: a query whose shape drifted would make strict clients
  reject every response, not just ignore a new column.

## Consequences

**Positive:**

- **Typed clients.** A client generated from `/openapi.json` gets one property per column, so a renamed column
  fails at compile time in the consuming application, not in production.
- **Agents.** MCP tools tell agents each column's type and meaning together.
- **Exports.** Parquet exports keep one schema across runs, including empty ones, which the Trino and lakehouse
  path depends on.
- **Changes.** A saved query's breaking changes are reported before they're published, with who they affect.
- **Tools that read OpenAPI.** SDK generators, API gateways, and tools that turn OpenAPI into GraphQL get real
  row types without anything new in QueryAPIGate's core.

**Negative:**

- **Saving runs SQL.** A save runs a zero-row statement against the database. It is bounded (reads only, 10 s,
  never failing the save), but it is new load from an editor's action.
- **Types can go stale.** A `SELECT *` follows its tables, and an `ALTER TABLE` changes a query's shape without a
  new version. The first run, Refresh and the CLI cover it, but between a schema change and a refresh, the
  declared types are wrong.
- **Weak spots.** SQLite types plain columns only, and SQLite doesn't enforce them. MongoDB has only what people
  declare.
- **The wire shape is now documented, so it is a contract.** Each kind's wire shape (section 1) can only change
  as a breaking change. B6 already froze it; this writes it down.
- **Bigger schemas.** `/openapi.json` and MCP's tool list grow with the column count. They are built per caller,
  so they are cached by the versions and the caller's masking rules.
