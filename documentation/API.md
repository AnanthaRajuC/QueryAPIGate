# API reference

Base URL when running locally: `http://127.0.0.1:5000`. The same information is available interactively at `/docs`
and as an OpenAPI document at `/openapi.json`. Each fixed operation there has an `operationId` - its endpoint's name,
such as `create_connection` or `execute_sql` - covered by the compatibility promise, so a generated client's method
names stay; a saved query's is `run_` and its name, `run_<name>_post` for its POST form.

If the server has any key configured - `QUERYAPIGATE_API_KEY` or a scoped key created through `/api/v1/api-keys` - send it
with every request as `X-API-Key: <key>` (`/health`, `/docs`, `/console` and `/openapi.json` are always public, and
`/metrics` has its own rule - [Observability](#observability); `/openapi.json`'s saved-query section still varies with
who's asking). See
[Authentication and permissions](#authentication-and-permissions).

| Endpoint | Method | Purpose |
|----------|--------|---------|
| [`/execute_sql`](#execute-sql) | POST | Run ad-hoc SQL |
| [`/q/<name>`](#run-a-saved-query) | GET, POST | Run a saved query as an endpoint |
| [`/connections/<name>/schema`](#connections) | GET | List a connection's tables/views and their columns |
| [`/catalog`](#the-api-catalogue) | GET | The saved queries this caller can reach, and the terms they're offered under |
| [`/events`](#live-events-server-sent-events) | GET | Live events: every run, as it happens (Server-Sent Events) |
| [`/api/v1/...`](#management-api-v1) | GET, POST, PATCH, DELETE | The Management API: saved queries, connections, API keys, roles, collections, history, audit, settings and more (admin only) |
| `/health` | GET | `{"status": "ok", "version": "...", "time_zone": "Asia/Kolkata", "utc_offset": "+05:30"}` - the server's zone: the one the Management API's RFC 3339 timestamps carry the offset of, and the one other timestamps (run events, `/catalog`) are in (`time_zone` is `null` when the server can't name it) |
| [`/metrics`](#observability) | GET | Prometheus text-format metrics |

## Common query parameters

These apply to every endpoint that returns rows.

| Parameter | Default | Description |
|-----------|---------|-------------|
| `format` | `json` | `json`, `ndjson`, `csv`, `tsv`, `xml`, `yaml`, `xlsx` or `parquet`. For the POST endpoints it may also be given in the JSON body. |
| `page` | `1` | 1-based page number. |
| `page_size` | `10` | Rows per page, at most `QUERYAPIGATE_MAX_PAGE_SIZE` (default 1000). |
| `cursor` | - | A saved query with a `keyset`: the page after the one whose `X-Next-Cursor` this is - see [Cursor pagination](#cursor-pagination). Not with `page`. |
| `timeout` | server limit | Seconds the query may run before it is cancelled with a 504. It can lower the server limit (`QUERYAPIGATE_QUERY_TIMEOUT`, default 30; `0` disables it) but never raise it. For the POST endpoints it may also be given in the JSON body. |

Paging happens *within* the statement's own row window. A query that ends in `LIMIT 3` returns at most 3 rows
whatever `page_size` is, and `LIMIT 25` with `page_size=10` gives pages of 10, 10 and 5, then `X-Has-More: false`.
Every form is understood: `LIMIT n [OFFSET m]`, `LIMIT m, n`, `LIMIT ALL`, `OFFSET m` alone, and
`[OFFSET m ROWS] FETCH FIRST n ROWS ONLY`. Each number may be a bound `:parameter`, whose value must then be a
non-negative whole number. A `LIMIT` inside a subquery, a string or a comment is left alone. Responses carry
`X-Page`, `X-Page-Size` and `X-Has-More` (`true` when another page exists). A query that returns no rows - a write
among them - answers the format's own empty document, `200`, `X-Row-Count: 0`: `[]` in JSON and YAML, a CSV or TSV of
the header row alone, an empty NDJSON body, `<data />`, a sheet or Parquet file with the columns and no rows (a result
with no columns at all - a write, a Mongo find that matched nothing - is an empty CSV, and can't be Parquet:
`400 invalid_format`). Before 1.0 it was `{"message": "No results returned"}` in every format.

### How values are written

A value keeps what it is, in every format:

| Database type | JSON and NDJSON | CSV, TSV, XML |
|---|---|---|
| Timestamp with a time zone (`TIMESTAMPTZ`) | ISO 8601 with its fraction and offset: `"2026-11-22T12:03:10.123456+05:30"` | `2026-11-22 12:03:10.123456+05:30` |
| Timestamp without one (`TIMESTAMP`, `DATETIME`) | `"2026-11-22 12:03:10"`, with `.ffffff` when it has a fraction | the same |
| `DECIMAL`, `NUMERIC` | a number with the database's exact digits: `12345678901234567890.123456789`, `-12.50`; `NaN` and infinities, which JSON has no number for, as strings | the same digits |
| Binary (`BLOB`, `BYTEA`, `VARBINARY`) | base64: `"SGVsbG8="` | base64 |

A timestamp with a zone is written in the database session's zone, with that offset. YAML writes timestamps and
decimals as YAML does (a decimal as its float); a sheet has no time zones or decimals, so it holds the timestamp's wall
time and the decimal as a number; Parquet keeps the database's own types. A JSON parser that reads every number as a
float (JavaScript's `JSON.parse`) still rounds a long decimal: parse it as a decimal to keep it. A masked column's
`hash` is the same as before: it's taken from the database's value, not from how it's written.

Before 1.0 a timestamp with a zone lost its offset and fraction in JSON, a decimal was a float, and binary was its
bytes read as UTF-8, every invalid byte lost.

## Execute SQL

`POST /execute_sql?format=json&page=1&page_size=5`

~~~json
{
    "sql": "SELECT * FROM film WHERE film_id > :min AND title LIKE :name",
    "params": {"min": 10, "name": "C%"},
    "connection_name": "examples"
}
~~~

- `:name` markers are **bound parameters**: values are sent to the database separately from the SQL. Markers inside
  string literals, comments and Postgres `::` casts are ignored. Every marker needs a value in `params`.
- Unless the server sets `QUERYAPIGATE_ALLOW_WRITES=1`, only a single `SELECT`, `WITH`, `SHOW`, `DESCRIBE`, `EXPLAIN` or
  `VALUES` statement is accepted (403 otherwise; 400 for several statements).

## Streaming exports

`page_size` is capped (`QUERYAPIGATE_MAX_PAGE_SIZE`, default 1000) - there is normally no way to pull a full result
larger than that in one call. `?stream=true` lifts that cap: the whole result is streamed straight from the
database cursor as it comes in, rather than built up in memory first, so an export far larger than fits in memory
can still be downloaded. It works on both `POST /execute_sql` and `GET`/`POST /q/<name>`:

~~~bash
curl -X POST 'http://127.0.0.1:5000/execute_sql?stream=true&format=csv' \
     -H 'Content-Type: application/json' \
     -d '{"sql": "SELECT * FROM film", "connection_name": "examples"}' -o film.csv
~~~

- Only `format=csv`, `tsv`, `ndjson` or `parquet` are streamable (400 for `json`/`xml`/`yaml`/`xlsx` - those formats all
  need the whole document structure in memory to write correctly, so paging still applies to them normally). Parquet is
  written to a temporary file by DuckDB first - its footer comes last - and then sent, so its first byte arrives once
  the query has finished; memory stays within DuckDB's own, which spills to disk.

### Parquet

`?format=parquet` (paged or streamed) and `queryapigate export --format parquet` work on every database type. The rows
are written by DuckDB - the `duckdb` extra, included in the Docker image; without it the request answers `500
format_unavailable`. Column types come from the values: integers `BIGINT` (`DECIMAL(38,0)` past 64 bits), floats
`DOUBLE`, decimals `DECIMAL(38, scale)` - exact, not converted to floats - booleans, `DATE`, `TIMESTAMP`
(`TIMESTAMPTZ` with a time zone) and `TIME`; anything else, or a mix, `VARCHAR`. A database that returns dates as text
(SQLite) gives text columns, as its driver does. Content type `application/vnd.apache.parquet`.
- `page`/`page_size` are rejected together with `stream=true` (400) - the whole point is that there is no page.
- **Always read-only**, regardless of `QUERYAPIGATE_ALLOW_WRITES` or the calling key's own write permission - a large
  export has no business mutating data. A write statement gets the usual 403 from the SQL guard.
- The response carries `Content-Disposition: attachment` with a filename, so a browser hitting the URL directly
  downloads it rather than navigating in-page.
- For a saved query, the run is still appended to `execution_history` once the stream finishes, but `cache_ttl` is
  ignored - caching would mean building the whole body in memory first, exactly what streaming avoids.
- If the connection or SQL itself is invalid, that surfaces as the usual JSON error before any data is sent. A
  failure *partway through* an already-started stream cannot change the response's status or body shape any more,
  though - the client just sees the download end early; check the server log for what actually happened.
- How much this bounds the *server's* memory, not just removing the cap, varies by database - MySQL, PostgreSQL and
  ClickHouse stream from the server without buffering the whole result client-side first; SQLite, H2, the generic
  `jdbc` type and DuckDB still bound this project's own memory to one batch at a time, but the underlying engine or
  driver may materialise more than that internally - see [Connection pooling](DATABASE_CONNECTION_CONFIGURATION.md#connection-pooling)
  for the per-dialect detail and what it means for how long a pooled connection stays checked out.
- `QUERYAPIGATE_STREAM_MAX_ROWS`, if set, caps how many rows a single export returns - unlike `page_size`, nothing
  bounds `stream=true` by default, since the whole point is not buffering the result to know its size up front. A
  malformed value is rejected at startup, the same as `QUERYAPIGATE_RATE_LIMIT`. Past the cap, the export ends early
  (whatever HTTP headers and rows already went out stand; there's no way to retroactively mark an in-progress `200`
  as partial) and a `WARNING` is logged naming the connection and the limit hit. `GET /metrics`'s
  `queryapigate_stream_exports_total` counts a capped export under `status="truncated"`, distinct from `"success"`; a
  saved query's `execution_history` still records it as `"success"` with the truncated row count - it did succeed,
  just not to completion.
- **MongoDB** streams too, from 0.37: `?stream=true` on a saved `mongo` query and on `POST /execute_mongo`, with the
  same limits, grants and history. Documents don't share a schema, so NDJSON writes each one whole, Parquet makes
  every field a column, and CSV and TSV take their columns from the projection or the first 1,000 documents - a
  field first seen later is left out and counted in the run's history as `fields_dropped`
  ([MongoDB connections](DATABASE_CONNECTION_CONFIGURATION.md#mongodb-connections)).

## Exports to object storage

> **Stable** since 0.20, under the compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)). Formats, path placeholders and fields on
> destinations, exports and runs may still be added. Limit: credentials are given - AWS instance roles aren't used.

A saved query's full result, delivered as a file to a bucket or a folder - Parquet, CSV or NDJSON, written by
DuckDB in steady memory ([ADR 0004](adr/0004-exports-to-object-storage.md)). Two resources:

**A destination** is where exports may write: an `s3://`, `gs://` or `r2://` prefix, or a local folder (only inside
`QUERYAPIGATE_EXPORT_DIRS`, and never the server's home), and the credentials to write there - stored like a connection password (masked, `${VAR}`, or encrypted with
`QUERYAPIGATE_ENCRYPTION_KEY`). Every write goes through a DuckDB connection locked to that prefix, so nothing can be
written anywhere else.

~~~json
{"name": "partner-acme", "url": "s3://acme-exchange/from-us/", "region": "eu-west-1",
 "user": "AKIA...", "password": "${ACME_SECRET_KEY}"}
~~~

**An export** is a saved query, its parameters, a format, a destination and an object path:

~~~json
{"name": "acme-daily-orders", "query": "orders_since", "params": {"region": "EU"}, "format": "parquet",
 "destination": "partner-acme", "path": "orders/{date}/orders_{run}.parquet",
 "incremental": {"column": "updated_at", "parameter": "since", "start": "2026-01-01"}}
~~~

- It runs the query's **published** version. `path` may use `{name}`, `{date}`, `{time}`, `{run}` (the run's id) and
  the query's parameters (`{region}`, plain values only).
- **Incremental:** each run binds the largest `column` value it last delivered (the **watermark**; `start` the first
  time) to `:since`, so the query - `WHERE updated_at > :since` - returns only what changed. The watermark moves only
  after the file is written: a failed run is sent again next time, never lost. `PATCH` with `{"watermark": ...}` (or
  `null`) rewinds or resets it.
- `skip_empty` (default `true`): a run with no rows writes no file. `timeout`: seconds, within the server's limit.

| Method and path | What it does |
|---|---|
| `GET`, `POST /api/v1/destinations` | List; create one (`destination_exists`) |
| `GET`, `PATCH`, `DELETE /api/v1/destinations/{name}` | One destination; change it (the masked secret sent back keeps it); remove it - refused while an export uses it (`destination_in_use`). `If-Match` |
| `POST /api/v1/destinations/{name}/test` | Write one small probe object (`_queryapigate_probe.csv`) under the prefix: url, credentials and permission at once. `POST /api/v1/destinations/test` does it for fields not saved yet |
| `GET`, `POST /api/v1/exports` | List; create one - checked against the destination and the published query (`export_exists`) |
| `GET`, `PATCH`, `DELETE /api/v1/exports/{name}` | One export, with its `watermark` and whether it is `running`. `If-Match` |
| `POST /api/v1/exports/{name}/runs` | Run it now; answers `201` once the object is written: `{"id", "object", "rows", "bytes", "watermark": {"from", "to"}}`. `409 export_running` (with `retry_after`) while another run of it holds the lease |
| `GET /api/v1/exports/{name}/runs` | Its newest runs, from run history |

From the server's shell, with no server running: `queryapigate exports run NAME`, `queryapigate exports list`, and
`queryapigate export QUERY --to DESTINATION --out PATH` for a one-off.

**Memory:** a run streams the rows through the server once, into a temporary file, and DuckDB writes from it on one
thread - about 150 MB for a local file whatever the size, 180-300 MB to S3 for 2-6 million rows (measured). The step by
step: [deliver a daily file to a partner's bucket](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/44-deliver-a-daily-file-to-a-partners-bucket.md).

Scheduling stays with cron, a Kubernetes CronJob or Airflow. Each run is in run history (`transport: "export"`,
with the destination, the object and the watermark), and the `export_failing` alert fires while an export's newest
run failed. Owners and admins define destinations and exports (`destinations.write`, `exports.write`) - that decides
who receives data; a developer may run one (`exports.run`); every administrator can read them - destinations
included, through `exports.read`: a destination exists for its exports, so there is no `destinations.read` of its own.

## Save a query

`POST /api/v1/queries` creates a saved query with its first version; `POST /api/v1/queries/{name}/versions` adds the
next version (see [Management API (v1)](#management-api-v1)):

~~~json
{
    "name": "film_by_id",
    "sql": "SELECT * FROM film WHERE film_id = :id",
    "parameters": {"id": "int"},
    "connection_name": "examples",
    "author": "anantha",
    "description": "Look up a film",
    "tags": ["example"],
    "publish": true
}
~~~

- `name` may contain letters, digits, spaces, `.`, `_` and `-`. A name already taken is a 409; add a version instead.
- `parameters` declares the query's parameters and their [rules](#parameter-rules). The definitions are checked when you save (400 with an `errors` map if any is invalid), and every parameter declared must be used in `sql`.
- `connection_name` (optional) is the default connection when a run does not name one.
- `cache_ttl` (optional, seconds) caches a response - see [Response caching](#response-caching).
- `collection` (optional, on create) files the query under a [collection](#collections). It belongs to the query, not to a version: change it later with `PATCH /api/v1/queries/{name}`.
- `publish` (default false): a new version is a draft until published - see [Drafts and publishing](#drafts-and-publishing).
- A Mongo query sets `"query_type": "mongo"` and `mongo_collection`, `mongo_filter`, `mongo_projection`, `mongo_sort` instead of `sql`.
- Response: `201` with the query and its versions, and an `ETag`.

## Run a saved query

`GET /q/film_by_id?id=7&format=csv` - query-string arguments other than `format`, `page`, `page_size`,
`connection_name` and `version` become parameters.

`POST /q/film_by_id` - the JSON body may contain `params`, `connection_name`, `version`, `format` and `timeout`
(anything else is refused, `unknown_field`). `placeholders`, the same as `params`, is deprecated since 1.0.0 and may
be removed in 2.0.0 - send `params`:

~~~json
{"params": {"id": 7}, "connection_name": "examples", "version": 1}
~~~

- The **published** version runs unless `version` is given (see [Drafts and publishing](#drafts-and-publishing)).
- `connection_name` from the request wins over the saved default.
- Each run is recorded in that version's `execution_history` (time, connection, status, rows, duration, plus
  `request_id`/`key_name` - see [Observability](#observability)). Lists show a version's newest 50 runs
  (`QUERYAPIGATE_HISTORY_LIMIT`); how many are kept, and for how long, is configurable - see
  [Run history](#run-history).

### Cursor pagination

`?page=` is an `OFFSET`: page 1,000 makes the database read and skip 999 pages first, and a row added or removed
between two calls shifts every page after it - a client paging through a feed sees a row twice, or never. A saved
query that declares a **`keyset`** pages with a cursor instead:

~~~json
{"name": "orders_feed", "sql": "SELECT id, created_at, total FROM orders WHERE customer = :customer",
 "keyset": ["created_at desc", "id"], "...": "..."}
~~~

- **`keyset`** is one to four of the query's result columns, unique together and never null, each written as in an
  `ORDER BY` - a name or a `"quoted"` one, then `asc` (the default) or `desc`. A column the described result doesn't
  have refuses the save; so does a parameter named `cursor` or `qag_after_<n>` (the names a cursor's values are bound
  by), or a statement that writes.
- **Every page is in the keyset's order.** The statement runs as a subquery, filtered to the rows after the cursor and
  ordered by the keyset: `SELECT * FROM (<sql>) qag_keyset WHERE (created_at < :a0) OR (created_at = :a0 AND id >
  :a1) ORDER BY created_at DESC, id`. The cursor's values are bound as parameters, never written into the SQL. An
  index on the keyset's columns serves it.
- **Each page answers** `X-Next-Cursor` while more rows follow, and `Link: <...?cursor=...>; rel="next"` - the URL
  of the next page, with the same arguments. `GET /q/orders_feed?customer=7&page_size=50&cursor=<X-Next-Cursor>`
  is that page. With `page` as well it's `400 invalid_paging`; a cursor from another query, or from before its keyset
  changed, is `400 invalid_cursor`.
- **A cursor isn't signed** and needs no secret: it's the last row's keyset values, encoded, and all it can say is
  where in the caller's own result to start.
- **Masking:** no cursor is given when a keyset column is masked for the caller - it would carry the column's real
  value - and one sent is `400 cursor_unavailable`: a cursor is a `WHERE` on its values, which could find out what
  masking hides. `?page=` still pages it for them.
- Cached pages keep their cursor; each cursor is a cache entry of its own. Over MCP, its tool takes `cursor` and
  answers `next_cursor` ([MCP.md](MCP.md)).
- **The data plane** serves a keyset query's pages itself - the same rows and headers, and cursors either one reads -
  when its keyset's columns are integers or text and the caller has no masking. Measured on a million-row PostgreSQL
  table: about 5,000 pages a second at 0.7 ms each, against about 600 through Python alone, and a cursor 900,000 rows
  in costs what the first page does (offset page 9,000: 41 ms). A date, timestamp or decimal keyset is served by
  Python.

### A parent row and its children in one call

A form that captures a record and the rows that point at it - a person and their contacts, an order and its lines -
can be one saved query. On PostgreSQL, a writable CTE inserts the parent and hands its new id to the children's
`INSERT`:

~~~json
{
    "name": "register_person",
    "sql": "WITH p AS (INSERT INTO person (full_name) VALUES (:full_name) RETURNING id) INSERT INTO person_contact (person_id, kind, value) SELECT p.id, c.kind, c.value FROM p, unnest(ARRAY[:kinds], ARRAY[:vals]) AS c(kind, value) RETURNING person_id, kind, value",
    "parameters": {"full_name": {"type": "str", "required": true},
                   "kinds": {"type": "list", "items": "str"}, "vals": {"type": "list", "items": "str"}},
    "connection_name": "crm", "description": "Register a person and their contacts", "publish": true
}
~~~

`POST /q/register_person` with `{"params": {"full_name": "Asha Rao", "kinds": ["email", "phone"], "vals":
["asha@example.com", "+91 98450 00000"]}}` writes the person and both contacts.

- **One statement, so all of it or none:** a contact the database refuses (a `CHECK`, a foreign key) leaves no
  person behind.
- The children can come as two [list parameters](#parameter-rules) side by side, as here; as fixed fields
  (`VALUES ('email', :email), ('phone', :phone)`); or as one JSON text, `json_to_recordset(CAST(:contacts AS json))`
  - though its contents aren't checked by parameter rules, only by the database.
- The answer is a page of the rows `RETURNING` gives (the page size), however many were written.
- MySQL, MariaDB and SQLite don't allow an `INSERT` inside a `WITH`. On a database with stored procedures, a saved
  `CALL register_person(:full_name, ...)` does the same in one call.
- Send an [`Idempotency-Key`](#retrying-a-write-idempotency-key) with it, so a form submitted twice registers once.
- On every database with transactions, and as plain `INSERT`s anyone can read: [query steps](#query-steps)
  (experimental), several statements in one transaction.

### Retrying a write: `Idempotency-Key`

A client whose write timed out, or whose connection dropped, doesn't know whether it ran. Sent with an
`Idempotency-Key` header, a write - a saved query's on `/q/`, or ad-hoc SQL on `/execute_sql` - runs once, however
often it's retried:

~~~bash
curl -X POST -H 'X-API-Key: ...' -H 'Idempotency-Key: order-7f3a' -H 'Content-Type: application/json' \
  -d '{"params": {"item": "pen"}}' https://api.example.com/q/add_order
~~~

| The same key again | Answer |
|---|---|
| with the same request, after it succeeded | the first answer, as it was - `Idempotent-Replayed: true`, nothing run |
| with another request (another query, version, parameters, SQL or format) | `422 idempotency_key_reused` |
| while the first is still running | `409 idempotency_in_progress`, `Retry-After: 1` |
| after it failed - any 4xx or 5xx | runs it: only a write that succeeded is kept |
| after a day | runs it: answers are kept 24 hours |

- A key is 1 to 255 visible ASCII characters - a UUID is a good one - plain or as a quoted string; anything else is
  `400 invalid_idempotency_key`. It's the caller's own: another key, or another signed-in user, with the same value
  is a different key. It's kept hashed.
- Only a write that succeeded is kept. One that failed changed nothing, so there's no second write to stop - and what
  it failed on may be fixed by the retry: a database file that didn't exist yet, a grant since given.
- A read ignores the header: running it again changes nothing. A write's answer larger than 1 MiB isn't kept - the
  key still stops a second write, and a retry gets `409 idempotency_response_not_kept`.
- A process that stops mid-write leaves its key taken until its lease ends - the query timeout and a minute - and then
  another call may run it. Browsers may send the header (CORS allows it) and read `Idempotent-Replayed`.

An AI agent's insert over MCP has its own `idempotency_key` argument ([MCP.md](MCP.md)).

### Drafts and publishing

Every saved query has at most one **published** version: the one `/q/<name>` runs, and the one the catalog,
`/openapi.json`, MCP tools, Postman and bundle exports describe. A version that was never published is a
**draft**, also once a newer one is published over it. So is a version newer than the published one (after a
rollback), and every version of a query with nothing published. A query with nothing published isn't served at all:
`/q/<name>` answers 404.

- **Drafts are invisible to callers.** Only the admin key can run one, and only by asking for it by number
  (`?version=3`), to test it before publishing. For any other key, a draft's number answers the same 404 as a
  version that never existed.
- **Older versions that were live stay runnable** with `?version=`.
- **A new version is a draft unless saved with `"publish": true`.** The Management API also publishes,
  unpublishes and rolls back to any earlier version. `queryapigate collection import` and `examples load` publish
  what they save.
- **Deleting the published version** falls back to the newest older version that was live, never to a draft. With
  none, the query is left unpublished.
- `GET /api/v1/queries` shows each query's `published_version` (`null` when nothing is published).

Stores created before this (schema 3 and older) are upgraded on first start with every query published at its
newest version, so nothing a caller sees changes.

Until 0.60 the store didn't record which versions had been live, and a draft that a newer version was published over
could be run with `?version=`. Upgrading can't tell such a draft from a version that was live, so every version older
than the published one counts as having been live then. Delete the ones no caller should reach.

`POST /execute_sql_from_file` and `POST /execute_sql_with_parameters_from_file`, which ran a saved query named in
the body, were deprecated in 0.14 and removed in 0.15 - use `/q/{name}`.

### Deprecating and retiring a query

Retire a saved query the way HTTP clients and code generators understand, not by deleting it one day:

~~~bash
curl -X PATCH -H 'X-API-Key: ...' -H 'Content-Type: application/json' \
  -d '{"deprecated": true, "sunset": "2027-03-31", "successor": "films_v2"}' \
  https://api.example.com/api/v1/queries/films/versions/3
~~~

| Field | Meaning | What callers see |
|---|---|---|
| `deprecated` | the date it was deprecated (`true`: today) | every answer: `Deprecation: @<unix seconds>` (RFC 9745). `/openapi.json`: its operations `deprecated: true`, so generated clients warn where it's called. MCP: its tool's description starts with it. `/catalog`: the three fields |
| `sunset` | the date it stops answering; implies `deprecated` | until then, `Sunset: <date>` (RFC 8594); from 00:00 UTC that day, `410 query_sunset`, naming the successor - and it leaves `/openapi.json` and the MCP tools |
| `successor` | what to use instead: a saved query's name, a path or a URL | `Link: </q/films_v2>; rel="successor-version"` - under the same `/w/<workspace>` prefix the call used |

- They change in place on a version (`PATCH /api/v1/queries/{name}/versions/{n}`, audited as `set_query_lifecycle`),
  as a query's limits do, and a new version keeps them unless it gives its own - a new version of a deprecated query
  is deprecated. `"deprecated": false` undoes all three.
- **Who to tell:** a query's detail (`GET /api/v1/queries/{name}`) has `lifecycle` - the three fields and `callers`,
  who ran it in the last 7 days - while its published version is deprecated.
- In a configuration file they're fields of the query, kept when the file leaves them out.
- A deprecated query is served by Python, not the data plane: its headers, and its 410, are Python's.
- In the Console: the query's **Lifecycle** tab, with who called it lately.

## Response caching

Opt-in, per saved query: set `cache_ttl` (seconds) when [saving it](#save-a-query), or turn it on/off or retune it
for an existing version in place with `PATCH /api/v1/queries/<name>/versions/<n>` (admin only,
`{"cache_ttl": <seconds>}`, `0` or `null` turns it off) - not a new version,
so it never bumps `execution_history` or the query's version number, the same way moving a query's collection
doesn't. A cached response is only ever served for that exact name, version, connection, resolved parameter
values, `format` and page - anything else is a separate entry. It is **never** used for a query whose SQL is a
write (`INSERT`/`UPDATE`/`DELETE`/DDL), regardless of `cache_ttl`: caching such a query would silently skip the
write on every call after the first.

A fresh response carries `ETag`, `Cache-Control: private, max-age=<cache_ttl>` and `X-Cache: MISS` - `private`, so
the caller's own client may keep it but no shared cache (a CDN, a caching proxy) in front of the server may. A request within the TTL
gets the same body with `X-Cache: HIT`; send back `If-None-Match: <ETag>` to get `304 Not Modified` with no body
instead. A cache hit is not appended to `execution_history` - nothing ran against the database. The cache is kept
in this one process's memory by default, or shared across restarts/instances when `QUERYAPIGATE_REDIS_URL` is set
(see [Installation & Setup](INSTALLATION_AND_SETUP.md#shared-response-cache-redis) and the Caching tab in the admin
UI) - either way it is shared across every API key that can use the connection, since it stores nothing an
authorized caller could not already see by running the query itself.

**Kept fresh by live queries' signals** (experimental, with [live queries](#live-queries) on): a write through
QueryAPIGate, or a change Debezium reports, makes every cached response that reads the changed tables a miss, so the
next call runs the query again and caches the new result - a long `cache_ttl` stops meaning stale reads. A
response whose tables can't be told (a `jdbc` or `h2` connection, a `{name}` text placeholder) is a miss after any
change on its connection. With Redis, a change reported to any instance reaches every instance's next call; the
in-process cache only hears of the changes its own process takes (its writes, and Debezium's posts to it), so with
more than one process - several containers, or writes through `queryapigate mcp` - use Redis. A change made in the
database that nothing reports - no Debezium, not through QueryAPIGate - is still only seen at the TTL.

## Parameter rules

`parameters` (`query_parameters` in the store and a version-1 bundle) maps each parameter name to its type, or to an
object of rules. A parameter is sent beside the arguments that control a call, so it can't be named `format`, `page`,
`page_size`, `connection_name`, `version`, `timeout`, `stream`, `approval` or `idempotency_key`, nor start with `_`
(kept for controls to come) - in `parameters` or as a `:name` in the SQL. Such a query is refused when it's saved (`400 invalid_body`); one saved
before 1.0 still runs. A saved query's own name is listed over MCP as a tool, which limits names too
([MCP](MCP.md#whats-exposed)).

~~~json
{
    "rating":     {"type": "str", "enum": ["G", "PG", "R"], "default": "PG", "description": "MPAA rating"},
    "max_length": {"type": "int", "min": 1, "max": 600, "default": 120},
    "title":      {"type": "str", "required": false, "min_length": 2, "pattern": "[A-Za-z ]+"},
    "id":         "int"
}
~~~

| Rule | Applies to | Meaning |
|------|-----------|---------|
| `type` | any | `int`, `float`, `str` or `bool` (aliases `integer`, `number`, `string`, `boolean`), or `list` ([experimental](#list-parameters), with `items`). Query-string text is converted; JSON values must already have the right type. Untyped parameters accept any single value. |
| `required` | any | Defaults to `true`, or to `false` when a `default` is given. An optional parameter with no value and no default is bound as `NULL`, so `(:title IS NULL OR title LIKE :title)` works. |
| `default` | any | Used when the request supplies nothing. It must itself satisfy the other rules. Cannot be combined with `"required": true`. |
| `enum` | any | The value must be one of these. |
| `min`, `max` | numbers | Inclusive bounds. |
| `min_length`, `max_length` | text | Length bounds. |
| `pattern` | text | A regular expression the whole value must match (at most 500 characters). |
| `description` | any | Shown in `/docs` and in the MCP tool's input schema - what an agent reads to call it. |
| `example` | any | A sample value, shown in `/openapi.json` and in the MCP tool's input schema. It must itself satisfy the other rules. |
| `embed` | text | [Semantic search](#semantic-search), experimental: the caller passes text, and the server turns it into a vector (`pgvector`) before binding it. Text only; not combinable with `from_claim`. |
| `from_claim` | any | Take the value from a claim of the caller's [sign-in token](#signed-in-users-jwt) - e.g. `"sub"` - never from the request. Always required; no `default`. |
| `items`, `min_items`, `max_items` | lists | A [list](#list-parameters)'s item type (`int`, `float`, `str`), and how many items it takes (1 to 1000 by default). |

Requests that break a rule are rejected with **400** before anything reaches the database, with every problem listed:

~~~json
{
    "error": "Invalid parameters: rating must be one of: G, PG, R; max_length must be at most 600",
    "errors": {"rating": "must be one of: G, PG, R", "max_length": "must be at most 600"}
}
~~~

Parameters used in the SQL but not declared still work: they are required and passed through as supplied.
Requests rejected this way are not recorded in the query's `execution_history`.

### List parameters

> **Experimental**: new in 0.56 (a production test's `IN (:ids)`); its rules and how a query string gives one may
> change before it graduates.

A `list` parameter is for `IN (:ids)`: `{"type": "list", "items": "int"}`, its items `int`, `float` or `str`. A
caller gives it as a JSON array in a POST body (`{"params": {"ids": [1, 2, 3]}}`), or in the query string as the
name repeated: `?ids=1&ids=2&ids=3`, which is how OpenAPI describes an array and how generated clients send one. Each
item is bound on its own - the SQL sent is `IN (%s, %s, %s)` - so a list never becomes SQL text, and an index on the
column is used as for any value.

~~~json
{"ids": {"type": "list", "items": "int", "min": 1, "max_items": 50, "description": "Order ids"}}
~~~

The value rules (`enum`, `min`/`max`, `min_length`/`max_length`, `pattern`) apply to each item, and two more to the
list: `min_items` (default 1, and at least 1: `IN ()` isn't SQL) and `max_items` (default and at most 1000). A
bad list is a 400 that names the item: `ids item 2 must be an integer`, `ids must have at most 50 items`. In the
query string any other parameter still takes its first value. An optional list with no value binds a single `NULL`,
so `IN (:ids)` then matches nothing. A list can't be `embed` or `from_claim`. The v1 API reads it back as
`"type": "array"` with `items` (`integer`, `number`, `string`), `min_items` and `max_items`, and takes that shape too.
In the Console's Run tab a list is typed comma-separated and sent as the name repeated. The data plane serves it.

### Text placeholders (legacy)

Saved SQL may also contain `{name}` placeholders, which are substituted **as text** before the query runs. Because the
value becomes part of the SQL, what it may be depends on where the placeholder stands:

- **inside quotes** (`'{city}%'`): a number, a boolean, or a string made only of letters, digits, whitespace and
  `. , : @ % + / -`;
- **outside them** (`ORDER BY {column}`): a number, a boolean, a name (`price`, `shop.orders`), or a comma-separated list
  of those, each with `ASC`, `DESC` and `NULLS FIRST`/`LAST` if you like. Any other text - an expression, a condition -
  only if the parameter's `enum` lists it or it is the parameter's `default`: then it is yours, not the caller's.

Anything else is rejected. Prefer bound `:name` parameters.

## List, change and delete saved queries

Through the [Management API](#management-api-v1): `GET /api/v1/queries` lists them (filter by `search`,
`collection`, `connection` or `status`), `GET /api/v1/queries/{name}` shows one with every version and its SQL, and
`DELETE /api/v1/queries/{name}` (or `.../versions/{n}`, one version - the query goes with its last) removes it.
Deleting the published version publishes the newest older one, if any - see
[Drafts and publishing](#drafts-and-publishing).

## Management API (v1)

`/api/v1/...` is the versioned interface to QueryAPIGate's own configuration, built one resource at a time
([ADR 0001](adr/0001-console-and-management-api.md)). The Console at `/console` uses it, and so can scripts,
Terraform or GitOps tooling. Only [administrators](#administrators-and-admin-roles) may call it, each operation as
their role allows. Every request and response is described in full in `/openapi.json`, under the "Management API v1"
tag.

**Conventions, the same on every resource:**
- **Errors** are `{"error": "...", "code": "...", "request_id": "..."}`. Branch on `code`, which is stable (for
  example `query_not_found`, `query_exists`, `version_not_found`, `precondition_failed`, `unknown_field`,
  `invalid_request`, `unauthorized`, `forbidden`). `error` is for people and its wording can change. `request_id`
  matches the `X-Request-Id` header and the server log.
- **Optimistic concurrency.** Reading a query returns an `ETag`. Send it back as `If-Match` on a change and the
  change is refused with `412 precondition_failed` if the query changed in the meantime, through any route.
- **Unknown fields are refused** (`unknown_field`), so a typo never silently does nothing.
- **Names.** A list's filter names what it filters by (`GET /api/v1/queries?connection=`); a body field names the
  object's own field (`connection_name`). "Role" is two things, always said apart: an API key's *role*, a template of
  grants (`/api/v1/roles`), and an administrator's `role`, what they may do (owner, admin, developer, auditor). The
  routes outside `/api/v1` keep their original snake_case (`/execute_sql`).
- **Lists that grow are paged** - `/history`, `/audit`, `/write-requests`, `/jobs`: `limit`, and the response's
  `next_cursor`, sent back as `cursor` for the next page (`null` on the last). Every other list is complete in one
  answer - what an administrator configures (queries, connections, deleted connections, keys, roles), or a window
  with its own `limit` (an export's newest `runs`). Paging may be added to one later, opt-in: without `limit`, still
  the whole list.
- **Timestamps are RFC 3339 with the server's offset** - `"created_at": "2026-11-22T12:03:10+05:30"` - the instant
  they name, whatever zone the client is in. A calendar date stays a date: a key's or token's `expires_at`
  (`2026-12-31`, valid through the end of that day). A time a filter takes (`since`, `until`) may be RFC 3339 with any
  offset or `Z`, or the server's own local `YYYY-MM-DD HH:MM:SS`, or a date. Before 1.0 every timestamp was the
  server's local wall-clock time with no offset, as the store keeps it.

### Queries

| Method and path | What it does |
|---|---|
| `GET /api/v1/queries` | Every saved query's summary, including `created_at` (its first version), `last_used_at` (its newest stored run) and `cache_ttl`. Filters: `search` (name, description or tag), `collection`, `connection`, `status` (`published`, `unpublished`, `draft`). |
| `POST /api/v1/queries` | Create a query with its first version: `name`, `description`, `sql`, `connection_name`, `parameters`, `tags`, `cache_ttl`, `collection`, `mask` (query-level [column masking](#column-masking), SQL only), `mcp` (expose as an MCP tool, default `true`). A draft unless `"publish": true`. 409 `query_exists` if the name is taken. |
| `GET /api/v1/queries/{name}` | The query with every version, each with its `status` (`published`, `draft` or `previous`) and `run_count` (its runs stored in history). |
| `PATCH /api/v1/queries/{name}` | Change its `collection` (`null` removes it). |
| `DELETE /api/v1/queries/{name}` | Delete it and every version. |
| `POST /api/v1/queries/{name}/versions` | Add a version: a draft unless `"publish": true`. The published version keeps serving. A body without `mcp` keeps the query's own - its published version's, or else its newest one's - since it's switched in place, below; `mask` is the body's, like every other field. |
| `GET /api/v1/queries/{name}/versions/{n}` | One version. |
| `PATCH /api/v1/queries/{name}/versions/{n}` | Change its `cache_ttl`, `mcp` (MCP-tool exposure) or `record_parameters` (whether run history keeps each run's parameter values, off by default; audited as `set_record_parameters`) in place - not a new version. A new version keeps the query's `record_parameters` unless it says otherwise. |
| `DELETE /api/v1/queries/{name}/versions/{n}` | Delete one version; see [Drafts and publishing](#drafts-and-publishing) for what happens to the published one. |
| `POST /api/v1/queries/{name}/publish` | `{"version": n}`: publish a draft, or an older version to roll back. |
| `POST /api/v1/queries/{name}/unpublish` | Stop serving it; every version is kept. |
| `GET /api/v1/queries/{name}/versions/{version}/flow` | The tables and joins the version's SQL touches, and the SQL formatted. `sources` lists the real tables it reads (no CTEs), each with the `schema` (or database) and `catalog` it's named with - `null` where the SQL leaves that to the connection; each join's `left` is the table its condition joins to. And what it does with them: `columns` (the columns read from each table), `parameters` (where each bound parameter is used: its clause and the condition, as written), `outputs` (each result column traced to the `table.column`s it comes from, or the `expression` computing it), `ctes` (each with what it reads), `reads` (what the statement reads outside its CTEs), `clauses` (WITH, SUBQUERY, JOIN, WHERE, GROUP BY, HAVING, WINDOW, UNION, DISTINCT, ORDER BY, LIMIT) and `changes`: what a write does, one entry per INSERT, UPDATE, DELETE or MERGE (a writable CTE's first) - its `operation` and `table`, each column it sets with the `value`, `parameters` and source columns that go in, each condition of its `where`, its `conflict` clause, and what it `gives` back. In a write, a parameter's clause is VALUES, SET or ON CONFLICT where it isn't a filter. Best effort: a query that can't be analyzed (Mongo, an unsupported dialect, a parse failure) has an `error` and no tables; a part that can't be told is empty. `changes` is read for H2 and JDBC connections too. |
| `GET /api/v1/queries/{name}/history` | Its runs, newest first. Paged with `limit` and `cursor` (`next_cursor` in the response); filters `version`, `status`, `key`, `since`, `until`. A run of a version with `record_parameters` on carries `parameters`, the values it was bound with (text cut at 200 characters); no run keeps them otherwise ([Data protection](DATA_PROTECTION.md)). |
| `GET /api/v1/queries/{name}/stats` | Its figures from every run counted, by the hour: `runs`, `errors`, `avg_duration_ms`, `max_duration_ms`, `avg_rows` (per successful run), `last_run_at`, `days` (runs and errors per day, in the server's time zone), `last_24_hours`, and `since`, the first hour counted. `version` for one version; every version without it. History keeps each version's newest runs (`QUERYAPIGATE_HISTORY_LIMIT`, 50) or a sample of them (`QUERYAPIGATE_HISTORY_SAMPLE_RATE`), so totals are read here, not from it: every run is counted, sampled out or not, served by Python or a data plane. Kept 400 days; counting starts at the upgrade to 0.55, from the runs history held then. |
| `GET /api/v1/queries/{name}/metrics` | Its figures over `window` - `24h` (the default), `7d`, `30d` or `90d` - what the Console's Metrics tab draws: a `summary` (`runs`, `errors`, `availability` in percent, `avg_ms`, `max_ms`, `p50`, `p75`, `p90`, `p95`, `p99`, `avg_rows`, `rows`), a `series` with every hour (24h, 7d) or day (30d, 90d) of the window - `at`, its start on the server's clock, and the same figures - `versions` (runs a point of each version, with every version), the top 20 `callers` and `other_callers`, and `sources`: runs by the door they came through (`rest`, `mcp`, `export`, `dataplane`). Percentiles are read from latency buckets - within a quarter of the true value, never above `max_ms`. `detail_since` is the first hour with latency and callers: hours counted before the upgrade to schema 24 have totals only. `version` for one version; every version without it. |
| `POST /api/v1/queries/validate` | Check a definition without saving it. Returns every problem found, the parameters the SQL uses and the tables it reads. |

v1 names fields for what they are: `sql` (not `sql_query`), `parameters` (not `query_parameters`), and no
`filename`, because `name` is the identity. A parameter rule is the same object as in
[Parameter rules](#parameter-rules), with type names `integer`, `number`, `string` and `boolean`. `author`
defaults to the calling key's name.

~~~bash
curl -X POST http://127.0.0.1:5000/api/v1/queries -H 'X-API-Key: <admin key>' -H 'Content-Type: application/json' \
     -d '{"name": "film_by_id", "description": "One film", "connection_name": "examples",
          "sql": "SELECT * FROM film WHERE film_id = :id", "parameters": {"id": {"type": "integer"}}}'
# a draft: /q/film_by_id answers 404 until it is published
curl -X POST http://127.0.0.1:5000/api/v1/queries/film_by_id/publish -H 'X-API-Key: <admin key>' \
     -H 'Content-Type: application/json' -d '{"version": 1}'
~~~

### Connections

| Method and path | What it does |
|---|---|
| `GET /api/v1/connections` | Every connection's `name`, `db`, `active`, `host`, `port`, `database`, `user`, `example`, timestamps and live `usage` (queries, errors, rows, average latency since the process started). Never credentials. |
| `POST /api/v1/connections` | Create one: `name`, `db` (required), `host`, `port`, `user`, `password`, `database`, `active` (default true), and `options` for driver settings (`sslmode`, `jdbc_url`, ...). 409 `connection_exists` if the name is taken. |
| `GET /api/v1/connections/{name}` | One connection, with its `options`. The password is masked as `********` unless it is a `${ENV_VAR}` reference; so is a [secret in another field](DATABASE_CONNECTION_CONFIGURATION.md#secrets-in-other-fields), such as a JDBC URL's password. |
| `PATCH /api/v1/connections/{name}` | Change some fields; everything not mentioned is kept, driver options included. Send the mask (or leave `password` out) to keep the stored password; `null` removes an optional field. Honours `If-Match`. |
| `DELETE /api/v1/connections/{name}` | Body `{"reason": "..."}`, required (`reason_required`), and kept in the audit log. Every saved query using it stops working. |
| `GET /api/v1/connections/deleted` | Deleted connections, newest first, with who deleted them, when and why. |
| `POST /api/v1/connections/test` | Try to connect with the given fields (an unsaved form), or a saved connection's own by `name`. Nothing is saved. A connection that can't be reached is a 502 `connection_failed` with the driver's message in `detail` (any password in it is redacted). |
| `POST /api/v1/connections/databases` | The databases on that server, for the same two kinds of body. |
| `GET /api/v1/connections/{name}/schema` | Its tables and columns, with their [descriptions](#descriptions); `?database=` reads another database on the same server, for the types that have more than one (MySQL, PostgreSQL, ClickHouse, Trino, MongoDB); on any other it is `400 unsupported_operation`. |
| `GET /api/v1/connections/{name}/descriptions` | What its tables and columns mean, and its notes - see [Descriptions](#descriptions). |
| `PATCH /api/v1/connections/{name}/descriptions` | Set or remove some: `{"items": [{"table", "column", "description"}]}`. |
| `POST /api/v1/connections/{name}/descriptions/import` | Its database's own table and column comments, as descriptions. |

Every change is audited exactly as the legacy routes audit theirs. A password appears in an audit entry only as
`"changed"`, never its value.

### API keys and roles

| Method and path | What it does |
|---|---|
| `GET /api/v1/api-keys` | Every key's grants (`connections`, `queries`, `collections`, `allow_writes`, `allowed_write_ops`, `allowed_tables`, `rate_limit`, `allowed_ips`, `max_concurrent`, `query_timeout`, `max_rows`, `quota`), `effective_limits` (each against the server's now), `usage_this_period` (with a quota), `active`, `expires_at` and `expired`, `created_at`, `created_from_role`, `last_used_at` and live `usage`; after a rotation, `previous_expires_at` (the old secret works until then) and `previous_last_used_at`. Never secrets. |
| `POST /api/v1/api-keys` | Create one, from explicit grants or from a `role` (whose grants are copied once; no grant fields then). The response's `secret` is the only time it is ever shown, and is sent with `Cache-Control: no-store`. 409 `key_exists`, 404 `role_not_found`. |
| `GET /api/v1/api-keys/{name}` | One key. |
| `PATCH /api/v1/api-keys/{name}` | Change some grants, `expires_at` or `active` (`false` revokes it at once); `null` clears an optional field. `connections`, `queries`, `collections`, `allow_writes` and `active` have nothing to clear to: `null` is a `400 invalid_body` (`[]` or `false` says it). Honours `If-Match`. |
| `POST /api/v1/api-keys/{name}/rotate` | Reissue its secret: the response carries the new `secret`, shown this once (`Cache-Control: no-store`), and the old one keeps working for `grace_minutes` (default 60, at most 10080 - a week; 0 stops it at once). Name, grants, expiry and history stay; `active`, expiry, `allowed_ips` and the rate limit apply to both secrets alike. 409 `key_rotation_pending` while an old secret from the last rotation still works. Audited as `rotate_api_key`. |
| `DELETE /api/v1/api-keys/{name}/previous` | Stop the old secret now, before its grace period ends. 404 `previous_secret_not_found` when none works. Audited as `end_previous_secret`. |
| `DELETE /api/v1/api-keys/{name}` | Revoke and remove it: anything still using it stops working immediately. |
| `GET /api/v1/roles` | Every role's grants, with `keys_created`: the keys created from it. |
| `POST /api/v1/roles` | Create one. 409 `role_exists`. |
| `GET`, `PATCH`, `DELETE /api/v1/roles/{name}` | As for keys. A role is a template: changing or deleting it never touches a key already created from it. |

A name is 1-100 letters, digits, spaces, `.`, `_` or `-` (`invalid_name`). Every change is audited, never with a
secret.

### Administrators

| Method and path | What it does |
|---|---|
| `GET /api/v1/me` | Who you are: `name`, `role`, `via` (`token`, `break-glass`, `open`), your role's `capabilities`, and `data_access` (whether you may run SQL). Any administrator. |
| `GET /api/v1/administrators` | Every administrator: `name`, `role`, `email`, `active`, `created_at`, `created_by`, `last_seen_at`, `tokens` (how many). Owners only. |
| `POST /api/v1/administrators` | Create one: `{"name": "alice", "role": "developer", "email": "alice@corp.com"}`. 409 `admin_exists`, or `name_taken` for an API key's name. Owners only. |
| `GET`, `PATCH`, `DELETE /api/v1/administrators/{name}` | One administrator; change `role`, `email` or `active` (`false` stops all their tokens at once; `null` is a 400); remove them with their tokens. Honours `If-Match`. 409 `last_owner` when the change would leave no active owner and `QUERYAPIGATE_API_KEY` isn't set. |
| `GET /api/v1/administrators/{name}/tokens` | Their tokens: `id`, `label`, `created_at`, `expires_at`, `expired`, `last_used_at` - never the secret. |
| `POST /api/v1/administrators/{name}/tokens` | Issue one: `{"label": "laptop", "expires_at": "2027-01-01"}` (both optional; no `expires_at`, no expiry). The response's `secret` (`qagadm_...`) is the only time it is shown, sent with `Cache-Control: no-store`. |
| `DELETE /api/v1/administrators/{name}/tokens/{id}` | Revoke one; their other tokens keep working. |

Tokens: every administrator may list, issue and revoke **their own**, whatever their role; anyone else's take an
owner.

An administrator's `role` is their **server-wide** one, and may be `null` - required on create, so it is a choice:
they then have only the roles their workspace memberships give them, listed under `workspaces`
([Workspaces](#workspaces)). `GET /api/v1/me` adds the `workspace` a call acts in, whether `role` is `server_wide`,
and those `workspaces`.

### Workspaces and their members

| Method and path | What it does |
|---|---|
| `GET /api/v1/workspaces` | Every workspace - `name`, `description`, `created_at`, `created_by`, `members` (how many) - for a server-wide owner, admin or auditor; the ones you belong to otherwise. |
| `POST /api/v1/workspaces` | Create one: `{"name": "team-a", "description": "Payments"}`. 409 `workspace_exists`. Owners only. |
| `GET`, `PATCH`, `DELETE /api/v1/workspaces/{name}` | One workspace (404 for one you may not see, as for one that doesn't exist); change its `description`; remove it - only when it owns nothing (409 `workspace_not_empty`, with what it still has in `contents`), and never `default` (409 `workspace_protected`). A removed workspace's name isn't given again (409 `workspace_name_retired`): its run history and audit log still name it. Changing and removing: owners only. |
| `GET /api/v1/workspaces/{name}/members` | Who has a role in it: `admin`, `role`, `created_at`, `added_by`. |
| `PUT`, `DELETE /api/v1/workspaces/{name}/members/{admin}` | Give an administrator a role in it - `{"role": "developer"}` - or change it; take them out (404 `member_not_found`). A server owner's, or the workspace's own owner's. |

### History and audit

| Method and path | What it does |
|---|---|
| `DELETE /api/v1/history?caller=` | Forget a person: delete every run by that caller, its events, its usage counts, its async jobs and its runs' counts by caller (`caller_hours`; a query's own totals name no one and stay) (`dry_run=true` counts them; anything but `true` or `false` is a 400, never an erasure). Audited as `forget_caller`, by the caller's SHA-256 - pseudonymous: confirmable by someone who knows the name. With several instances, runs another has queued may land a second later: check with `dry_run`. Owners only (`history.forget`); [Where data goes](DATA_PROTECTION.md#a-person-asks-for-their-data-to-be-erased). |
| `GET /api/v1/history` | Every saved query's runs, newest first, as `{items, next_cursor}`. Filters: `query`, `version`, `status` (`success` or `error`), `key`, `since` (inclusive) and `until` (exclusive), each a date or a time; `limit` (default 100) and `cursor`. One query's runs alone: `GET /api/v1/queries/{name}/history`. |
| `GET /api/v1/audit` | Administrative changes, newest first: each entry's `timestamp`, `actor`, `action`, `target`, `changes`, and its place in the [hash chain](#a-tamper-evident-chain) (`seq`, `hash`). Filters: `action`, `actor`, `target`, and `q` (matches the time, actor or target). The response also carries `total` (entries stored, before filtering), `actions` (every action in the log) and `retention` (how many entries the log keeps, `QUERYAPIGATE_AUDIT_LOG_LIMIT`). Paged: `limit` entries (1-1000, default 1000), and `next_cursor` - send it as `cursor` for the next page; `null` on the last. |
| `GET /api/v1/audit/delivery` | Each [SIEM output](#streaming-the-audit-log-to-a-siem)'s progress: `delivered_seq`, `behind`, `last_error`, the delivering `instance`. |
| `GET /api/v1/audit/verify` | Walk the audit log's hash chain from its anchor: `{"intact": true, "first_seq", "last_seq", "keyed", ...}`, or `{"intact": false, "break": {"seq", "action", "timestamp", "problem"}}` - `problem` is `changed`, `changed_before`, `missing`, `out_of_order` or `unkeyed_after_keyed`. |

### Collections and the example APIs

| Method and path | What it does |
|---|---|
| `GET /api/v1/collections` | Every collection by `name`, with its `queries` and the `keys` and `roles` whose grants reach it; `uncollected` lists the queries in none. File a query under one with `PATCH /api/v1/queries/{name}`. |
| `PATCH /api/v1/collections/{name}` | Rename it: `{"name": "new"}`. Grants follow, and nobody's access narrows part-way. Into an existing collection only with `"merge": true` (409 `collection_exists` otherwise), which also finishes a rename that was interrupted. |
| `GET /api/v1/collections/{name}/postman` | The collection as a Postman Collection v2.1 file. It holds no key. |
| `POST /api/v1/collections/import` | A collection bundle - `{"bundle": {...}, "on_conflict": "fail", "collection": null, "dry_run": false}` - imported as `queryapigate collection import` does: checked whole, then all or nothing (409 `query_exists` on a conflict). The answer lists each query with what happens to it (`created`, `new_version`, `skipped`, `conflict`), the connections not defined here, and the keys and roles gaining access. `dry_run: true` answers that and writes nothing, reporting a conflict instead of refusing it. See [Exporting and importing a collection](#exporting-and-importing-a-collection). |
| `GET /api/v1/examples` | Whether the [example APIs](EXAMPLES.md) are installed: `loaded`, or `partial` when only some are (scenarios loaded on their own, or an interrupted load), the `scenarios` installed in full, and what they are. A server-wide role's: the examples are the server's. |
| `POST /api/v1/examples` | Install them, the example workspace and its members too - or, with `{"scenarios": [...]}`, only those (idempotent; completes an interrupted load). The example keys' secrets and the members' admin tokens are in the response, shown this once. 409 `examples_conflict`, changing nothing, if something that isn't an example holds one of their names. A server-wide owner's. |
| `DELETE /api/v1/examples` | Remove exactly what is marked as an example, and the example workspace unless something of yours is in it (`workspace_kept`). `keys_still_granted` names other keys granted an example collection, whose grant now reaches nothing. A server-wide owner's. |

### The response cache

| Method and path | What it does |
|---|---|
| `GET /api/v1/cache/entries` | What is cached right now (in-process or Redis), soonest to expire first: each entry's `key`, `content_type`, `size_bytes`, `ttl_remaining_s` and `meta` (query `name`, `version`, `connection`, `format`). Never the body. |
| `DELETE /api/v1/cache/entries` | Evict everything: the next call to each query runs it for real. |
| `GET /api/v1/cache/entries/{key}` | The cached body, with its real content type - what a caller receives on a hit. 404 `cache_entry_not_found` once it has expired or been evicted. |
| `DELETE /api/v1/cache/entries/{key}` | Evict one entry early. |

Clearing the cache is housekeeping, not a change, so it is not audited.

### Settings and MCP

| Method and path | What it does |
|---|---|
| `GET /api/v1/usage/quotas` | Every caller's `calls` and `rows` for this day and this month - what [usage quotas](#usage-quotas) count. |
| `GET /api/v1/settings` | The server's effective configuration, as sections (`id`, `title`, `description`, `area` - the Console tab it's under - and `rows`). Each row has the `env` variable, its displayed `value`, its `source` (`env`, `file` for a secret read from its `NAME_FILE`, or `default`), `env_value`, the raw value for a `.env` export, `secret`, and `group`, a heading within the section or null. A secret's `value` only says whether it is configured, and its `env_value` is always null; `secret` is also true for a value holding one, such as a URL with a password. Read-only: change settings in the environment and restart. |
| `POST /api/v1/settings/rekey` | Re-encrypt every stored password (connections and destinations) under the first key in `QUERYAPIGATE_ENCRYPTION_KEY`, so the others can be removed - all in one transaction, or nothing when one can't be decrypted. `{"check": true}` only reports: `keys`, `values`, `by_key` (how many under each listed key, in order), `under_old_keys`, `undecryptable`; a rekey adds `rekeyed`. Owners only (`secrets.rotate`); audited as `rekey`, counts only. See [Rotating the key](#rotating-the-key). |
| `GET /api/v1/mcp/status` | `{reachable, port}`: whether something answers on the MCP server's port. A plain TCP connect, run only when you ask. |
| `GET /api/v1/mcp/tools` | What `tools/list` returns for an unrestricted caller: each tool's `name`, `description`, `kind` (`ad-hoc` or `saved query`), `params` and `read_only`. Computed in this process, so it works whether or not `queryapigate mcp` is running. |

### Removed routes

Before `/api/v1` existed, QueryAPIGate was managed through unversioned routes. Each was deprecated when its v1
successor shipped, and all were removed together before 1.0, so they are not part of the 1.x contract:

| Removed | Use instead |
|---|---|
| `GET /list_files`, `GET /view_file_content`, `PATCH /save_sql_to_file`, `DELETE /saved_sql/{name}`, `PUT /saved_sql/{name}/collection`, `PUT /saved_sql/{name}/cache_ttl`, `GET /query_flow` | `/api/v1/queries` (the flow is `/api/v1/queries/{name}/versions/{n}/flow`) |
| `GET`/`PATCH /connections`, `DELETE /connections/{name}`, `POST /connections/test`, `POST /connections/databases` | `/api/v1/connections` |
| `/api_keys`, `/roles` | `/api/v1/api-keys`, `/api/v1/roles` |
| `GET /history`, `GET /audit_log` | `/api/v1/history`, `/api/v1/audit` |
| `GET /settings`, `/settings/mcp_status`, `/settings/mcp_tools` | `/api/v1/settings`, `/api/v1/mcp/status`, `/api/v1/mcp/tools` |
| `/cache/entries` | `/api/v1/cache/entries` |
| `/collections`, `/examples` | `/api/v1/collections`, `/api/v1/examples` |

`GET /connections/{name}/schema` and `GET /connections/{name}/table_ddl` stay: a scoped key may browse the schema of
a connection it is granted. A deprecated route carries a `Deprecation` header (RFC 9745) and a
`Link: <successor>; rel="successor-version"` header, and `/openapi.json` marks it, for as long as the changelog's
deprecation policy says it keeps working.

## Collections

A **collection** is one named group a saved query belongs to - at most one, unlike `tags`, which are free-form
and multi-valued. It exists for three things: browsing (the admin UI groups the API Repository list by
collection), access (a key can be granted a whole collection instead of a hand-maintained list of names) and
moving queries around as a unit ([export and import](#exporting-and-importing-a-collection)).

**Where it lives.** On the query's own file, as a top-level `"collection"` next to the version numbers
(`{"collection": "reporting", "1": {...}}`) - there is no separate registry to fall out of step with the queries.
Deleting a query removes its membership; a collection exists exactly while at least one query is in it; moving a
query is one atomic file write and **not** a new version, since the SQL did not change. A hand-edited value that
is not a valid name is read as *no collection*, so a grant can never reach a query through a spelling the API
would have refused.

**Names** are 1-63 characters of lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit.
Anything else - including `Reporting` - is rejected with `400`, never silently case-folded, so two spellings of
one collection cannot coexist.

**Moving a query.** `PATCH /api/v1/queries/<name>` (admin only) with `{"collection": "reporting"}`, or
`{"collection": null}` to take it out of any. A new query can also be created into one with `collection` in
[`POST /api/v1/queries`](#save-a-query). Either way, if a key or role would gain the query, it takes `access.write` (an
owner or admin); a developer gets `403 role_forbidden`, naming who would gain it. The audit log records exactly who is
affected - a `move_query` entry with the keys and roles that gained and lost access, or a `save_query` entry with those
that gained it - and the admin UI shows the same before you confirm:

~~~json
{"action": "move_query", "target": "top_rented_films",
 "changes": {"collection": {"from": null, "to": "reporting"}, "keys_gaining_access": ["acme-corp"],
             "keys_losing_access": [], "roles_gaining_access": [], "roles_losing_access": []}}
~~~

**Listing.** `GET /api/v1/collections` (admin only) returns every collection with its queries and the keys and roles
granted it, plus the queries in no collection. A collection that only a grant still names (its queries have all
moved away) is listed with `"queries": []`, so a grant that has gone inert is visible instead of hiding:

~~~json
{"items": [{"name": "reporting", "queries": ["active_rentals", "top_rented_films"], "keys": ["acme-corp"],
            "roles": ["partner"]}],
 "uncollected": ["loose_query"]}
~~~

`GET /api/v1/queries` and `GET /catalog` also carry each query's `collection`.

### Granting access to a collection

A key (or role) takes a `collections` list of names:

~~~json
{"name": "acme-corp", "connections": [], "collections": ["reporting"]}
~~~

It reaches every query **currently** in those collections, on any connection, and works like `queries`: additive
(it only ever adds reach), read-only, and never ad-hoc SQL. Deliberately:

- **No `"*"` wildcard.** "Every query in any collection" would widen itself with each new collection.
- **No write access through a collection.** A write grant stays spelled out per query in `queries`.
- **Names must exist when granted** (`400`, listing the real ones - a typo would otherwise be a grant that
  reaches nothing and looks exactly like a working one). Names a key already holds are exempt, so re-saving a key
  whose collection has since emptied still works.
- **The grant is live**, unlike a role, which is copied once. That is the point - nobody maintains a list - and
  its cost, since filing a query into a collection changes what every key granted it can run. So every move is
  written to the [audit log](#audit-log) with the keys that gained or lost access, and `GET /api/v1/collections`
  shows who reaches each collection *before* you move anything.

A role's `collections` are copied onto a key at creation like every other role field.

`/openapi.json`, `/catalog` and the run path all decide reachability through one function, so a collection grant
is honoured (or not) identically by all three - a test compares them across every kind of grant.

### Renaming a collection

`PATCH /api/v1/collections/<name>` (admin only) with `{"name": "new-name"}` renames it, carrying every key and role grant
with it. It is ordered so that no key loses reach at any moment: grants are widened to hold both names, the
queries are re-filed, and only then is the old name dropped. If the process dies part-way, access is never
narrower than intended and running the same rename again completes it - which is why an already-existing target
requires `"merge": true` (409 `collection_exists` otherwise - a half-finished rename looks exactly like one). The
response lists the queries, keys and roles changed; the audit log records a `rename_collection` entry.

### Exporting a collection to Postman

`GET /api/v1/collections/<name>/postman` (admin only) downloads the collection as a **Postman Collection v2.1** file,
ready for Postman's *Import*; the CLI does the same with `queryapigate collection export <name> --format postman
[--base-url https://api.example.com] [--out file]`, and the admin UI has a **Postman** button on each collection's
header. Each query becomes a folder-free list of `GET {{baseUrl}}/q/<name>` requests:

- **Parameters** are the query string, named and documented from the query's own rules (type, `enum`, bounds,
  description). A required parameter is on, with an example that satisfies its rules (its default, the first `enum`
  value, the lower bound, `true`, ...); an optional one is present but switched off, so enabling it is one click.
  `format`, `page` and `page_size` are always offered, off.
- A `pattern` cannot be turned into an example, so that parameter is left empty and its description says to fill
  it in. A query with no default connection gets a `connection_name` entry to complete.
- **No credential is ever written.** Authentication is a collection-level `X-API-Key` header from the `{{apiKey}}`
  variable, which is empty: set it (and check `{{baseUrl}}`, which defaults to the server the file came from, or
  `http://127.0.0.1:5000` from the CLI) after importing.
- It is a **snapshot of each query's latest version** - export again after queries or their parameters change. It
  is a file rather than a live link because Postman cannot send an `X-API-Key` header when importing from a URL,
  and `/openapi.json` shows an anonymous caller none of the saved queries. Export only: there is no import from
  Postman, since that would mean guessing the SQL - use the [bundle](#exporting-and-importing-a-collection) to move
  queries between servers.

### Exporting and importing a collection

~~~sh
queryapigate collection export reporting --out reporting.json      # or stdout without --out
queryapigate collection import reporting.json --dry-run
queryapigate collection import reporting.json --on-conflict skip
~~~

A bundle (`"format": "queryapigate-collection"`, `"format_version": 2`) holds the **latest version of each
query's definition** - SQL, description, tags, declared parameters, default connection name, `cache_ttl`, any
query-level `mask`, and `mcp` exposure - each query in the fields `POST /api/v1/queries` and a configuration file
take (`sql`, `parameters`, `columns`; `collection` is the bundle's). Version 1, written before 1.0, named them as
the store does (`sql_query`, `query_parameters`, `column_descriptions`); an import reads either. Nothing else: no execution history, no API keys or roles, no connection details (a connection is referenced by
name and must exist where you import; missing ones are reported as a warning).

Import is held to exactly the rules saving a query is, and is all-or-nothing up to the point of writing: the
whole bundle is validated and checked for conflicts first, so a problem in the tenth query stops the import
before the first is written. An unknown field in an entry is an error rather than silently dropped. When a name
already exists, `--on-conflict` decides: `fail` (default - import nothing), `skip` (leave the existing query
alone), or `new-version` (add the bundle's as the next version). `new-version` never moves a query out of a
*different* collection - that would silently change which keys can reach it - so that case is a conflict too.
Each query is written atomically and audited as a `save_query` with `"source": "import"`; if the process dies
part-way, re-run with `--on-conflict skip` to finish. `--collection NAME` imports into a different collection
than the bundle's. Like `queryapigate export`, it runs in-process against `QUERYAPIGATE_HOME` with the same reach
as the admin key - no server needs to be running.

**Over the API and in the Console.** `POST /api/v1/collections/import` takes the same bundle, with `on_conflict`,
`collection` and `dry_run` as the command line's options (`queries.write`). With `"dry_run": true` it answers what
would happen to each query - `created`, `new_version`, `skipped` or `conflict` - and reports a conflict rather than
refusing it, so it can be shown first. Filing new queries in a collection that API keys or roles are granted gives
them reach they don't have now, so that takes `access.write` (owners and admins), as moving a query in does; the
answer's `gaining_access` names them. The audit log records an `import_collection` entry with the counts, beside each
query's `save_query`. In the Console, **API Repository → Import collection** picks the file, shows that preview,
asks what to do with queries that already exist, and imports.

~~~sh
curl -X POST localhost:5000/api/v1/collections/import -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d "{\"bundle\": $(cat reporting.json), \"on_conflict\": \"skip\", \"dry_run\": true}"
~~~

## Configuration as code

> **Stable** since 0.30, under the compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)). Kinds and
> fields may still be added to `format_version` 1, and commands and options to the CLI; anything else would be a new
> `format_version`, with this one still read. Limits: the file doesn't hold the server's settings, administrators or
> their roles (*Not in the file*, below).

One file describes what a server holds - connections, destinations, roles, saved queries, API keys' grants,
descriptions and exports - so it can be reviewed as a pull request, kept in git, and promoted from one environment to
the next. `queryapigate config export` writes a server's file; `queryapigate config diff` says, field by field, what
applying one would change; `queryapigate config apply` makes the server match it.

~~~sh
queryapigate config export --out queryapigate.yaml        # or stdout; --kinds roles,api_keys for some of it
queryapigate config diff queryapigate.yaml                # exit 0: no changes, 2: changes, 1: problems in the file
queryapigate config diff --json queryapigate.yaml         # the same, for a script
queryapigate config apply queryapigate.yaml               # all or nothing; --dry-run, --prune
queryapigate config new-key                               # a secret and its secret_sha256, for a new key
~~~

**A file describes one workspace** ([Workspaces](#workspaces)): an optional top-level `workspace:
team-a` says which; without it, `default` - as every file before workspaces. It is applied there and only there, and
it must exist (a file fills a workspace, it doesn't make one). `config export --workspace team-a` writes one, with
its `workspace:`; `config diff` and `config apply` go by the file's. Over the API, a file is applied only to the
workspace the call is for - `/w/team-a/api/v1/config/apply` - and refused anywhere else. Pruning and what a file
manages are per workspace too.

Against a running server, for CI: `POST /api/v1/config/diff` and `POST /api/v1/config/apply` (`?prune=true`,
`?dry_run=true`), with the file as JSON or as YAML (`Content-Type: application/yaml`). Owners only - the
`config.apply` capability, since a file can change anything; a workspace's own owner applies its file - with its
password-holding connections and destinations left out of it, since their `${VAR}` references are a server-wide
role's ([what a workspace doesn't do](#workspaces)). Or the CLI, with `--server`: it posts the file and shows
the answer as it would locally, the key from `QAG_API_KEY` (never an argument, so never in a log), and opens no
store of its own:

~~~sh
QAG_API_KEY=<owner key> queryapigate config diff  --server https://prod.example.com queryapigate.yaml
QAG_API_KEY=<owner key> queryapigate config apply --server https://prod.example.com queryapigate.yaml
~~~

`GET /api/v1/config/export` (`?kinds=`, `?examples=true`; owners only) is the other way: a running server's
configuration, as `config export` writes it - `queryapigate config export --server URL` saves it to a file.

**Promoting between environments.** `queryapigate config promote` does both in one step - development to staging,
staging to production - exporting from one running server and applying to the other, every change audited there:

~~~sh
QAG_FROM_API_KEY=<dev owner key> QAG_TO_API_KEY=<prod owner key> \
  queryapigate config promote --from https://dev.example.com --to https://prod.example.com --dry-run
~~~

- It copies **saved queries and their descriptions** by default. Connections, keys and roles usually differ by
  environment - another database host, other callers - so they're copied only when `--kinds` names them. A query
  promoted needs its connection to exist on the target under the same name.
- `--dry-run` shows what would change on the target, and changes nothing; `--prune` also deletes there what a file put
  there and the source no longer has. A password the source holds as a value travels as a `${VAR}` reference, to set
  where the target runs.
- Each server's key is in its own environment variable (`QAG_FROM_API_KEY`, `QAG_TO_API_KEY`, else `QAG_API_KEY`) -
  never an argument. Both must be an owner's (`config.apply`). With workspaces, `--workspace` names the one to copy.

~~~yaml
format: queryapigate-config
format_version: 1
connections:
  - name: warehouse
    db: postgres
    host: db1
    port: 5432
    user: reporting_ro
    password: ${WAREHOUSE_PASSWORD}   # a reference, never the password
    database: analytics
roles:
  - {name: partner, connections: [], collections: [finance], rate_limit: 60/minute}
queries:
  - name: monthly_revenue
    collection: finance
    connection_name: warehouse
    description: Revenue per month
    sql: SELECT month, revenue FROM revenue_by_month WHERE month >= :since
    parameters: {since: string}
api_keys:
  - {name: partner-a, role: partner, secret_sha256: 50d858e0985ecc7f60418aaf0cc5ab587f42c2570a884095a9e8ccacd0f6545c}
descriptions:
  warehouse:
    - {table: revenue_by_month, description: "Revenue per calendar month, net of refunds"}
~~~

Write `${VAR}` references in block style, as above: inside `{...}` on one line, YAML reads the braces as its own.

- **Each object takes the Management API's fields** - what `POST /api/v1/connections`, `/roles`, `/queries` (with
  `sql` and `parameters`), `/api-keys`, `/destinations` and `/exports` take, and the items of
  `/connections/{name}/descriptions`, keyed by connection. Each is checked by the API's own rules, and every problem
  in a file is reported at once, naming the object and the field (`invalid_config`).
- **No secret is ever in it.** A connection's or destination's `password` must be a `${VAR}` reference, expanded where
  the server runs; a value is refused. An API key carries `secret_sha256`, the hash the store keeps - required for a
  new key, and a different one is a new secret. An export turns a password the store held as a value into a reference
  named for it (`${QAG_LEGACY_PASSWORD}`) and lists the variables to set, and for `QUERYAPIGATE_SECRET_ENV_VARS` to
  allow (`QAG_*`) - without it, no `${VAR}` is read; applying that file reads the password from
  the server's environment from then on, and the diff says so.
- **A key's `role` stays live**: `role: partner` means the key has `partner`'s grants, so a change to the role in the
  file changes its keys too (through the API, a role is a template copied once).
- **A section left out is left alone**, and so is what the server has that the file doesn't - the diff lists it.
  A saved query whose definition changes gets a new version, published; one whose collection alone changes is moved.
  A query's `mask` and `mcp` are compared only when the file gives them (as its `author` is): a file that leaves them
  out keeps the query's own, so one written before a query was masked or taken off MCP never undoes either.
  The examples (`queryapigate examples load`) are exported only with `--examples`.
- **Not in the file:** the server's settings (environment variables), administrators and their tokens, run history,
  usage counters, the audit log, and a query's earlier versions.

**Applying is all or nothing.** The file is checked and compared with the store, and every change made, in one
transaction holding the store's write lock: each through the same function the API uses for it, and audited as the
API would audit it - `via: config` - under one `config_applied` entry naming who applied it and the file's SHA-256.
A problem at any step (`invalid_config`, naming the object) rolls all of it back, audit entries included. A file
that changes nothing writes nothing, so applying the same file twice records nothing the second time.

- A key's new `secret_sha256` is a rotation: the old secret keeps working for 60 minutes, as `rotate` gives it. A new
  key's secret is the one its hash is of from the start; two keys can't have one secret (`key_secret_taken`).
- **What a file manages:** everything a file has applied, or named, is marked managed (schema 15, `config_managed`).
  **`--prune` deletes only managed objects** the file no longer has - never what was made in the Console or the API
  and no file has named - and, for a connection the file lists descriptions for, the descriptions it doesn't list.
  Deleting is refused where the API refuses it (a destination an export writes to), and changes nothing then.

**At startup, for GitOps.** `QUERYAPIGATE_CONFIG_FILE` names a file the server applies as it starts, before it serves
- once per file: every file applied is recorded by its hash (`config_applied`), so with several instances the first to
start applies it, under the store's write lock, and the others find it done; and a change made since in the Console
isn't undone at every restart (applying the file by hand does undo it). A file that can't be applied stops startup
with its problems, changing nothing - in a rolling update the new pods don't come up, and the ones still serving keep
what they have. `QUERYAPIGATE_CONFIG_PRUNE=1` prunes at startup too. The Helm chart's `configAsCode` mounts the file
and sets these ([DEPLOYMENT.md](DEPLOYMENT.md#kubernetes-helm)).

**Locked to the file.** With `QUERYAPIGATE_CONFIG_LOCKED=1`, what a file manages changes only through a file: every
`/api/v1` change to one of those objects - an edit, a delete, a new version, a rotation, renaming a collection a
managed query is in - answers `409 config_managed`. Running an export, and everything no file manages, works as
always. `GET /api/v1/config/managed` lists what's managed and whether it's locked; the Console tags each such object
*managed* (or *managed · locked*). Without the lock, a change made in the Console shows as drift in `config diff`.

## Example APIs

Four worked scenarios (reporting, dashboard, export, partner) and an example team's workspace, `example-stores`,
with three members, ship with the package and can be loaded into a home folder and removed again - see
[Example APIs](EXAMPLES.md) for the walkthrough. Over HTTP (an administrator reads them; loading and removing take a
server-wide owner, as they make and remove administrators):

- `GET /api/v1/examples` - `{"loaded": true, "partial": false, "scenarios": [...], "connection": "examples",
  "queries": [...], "roles": [...], "keys": [...], "collections": [...], "workspace": {...}}`. `partial` means some of
  it is installed - scenarios loaded on their own, or an interrupted load; `scenarios` names those installed in full. `workspace` is the example workspace - `{"name", "workspace", "connection", "queries", "roles",
  "keys", "members"}` - or `null` when it isn't there.
- `POST /api/v1/examples` - install them, or with a body `{"scenarios": ["examples-partner"]}` only those, each with
  what it needs: `examples-reporting`, `examples-dashboard`, `examples-export`, `examples-partner`, `example-executive`
  (the role spanning two collections - it loads both) and `example-stores` (the example workspace). An unknown name is
  `400 invalid_body`, changing nothing; loading the rest later completes them. Idempotent; the response lists what was `added` (`added.workspace`: what
  went into the example workspace), with the example keys' secrets (`key_secrets`) and the example members' admin
  tokens (`admin_tokens`), shown this once. `409 examples_conflict` and nothing changed if a query, role, connection,
  file, workspace or administrator that is *not* an example already holds one of their names.
- `DELETE /api/v1/examples` - remove exactly what is marked `example`, the example workspace's members, and the
  workspace once nothing else is in it (`workspace_kept`: what of yours keeps it, or `null`), and report any keys
  still granted an example collection (`keys_still_granted`), whose grant now reaches nothing.

The same as `queryapigate examples load|unload|status`, and `QUERYAPIGATE_LOAD_EXAMPLES=yes` loads them at startup
(a problem there - a name conflict, a read-only home - is a logged warning, never a startup failure; a malformed value
is rejected). Loading records one `load_examples` audit entry, not one per query; removal records `unload_examples`.
`GET /api/v1/queries` marks each query with `"example": true/false`.

## Connections

`GET /api/v1/connections` lists connections, and `GET /api/v1/connections/{name}` shows one; stored passwords are
shown as `********` (values that are `${ENV_VAR}` references are shown as written). Each entry also carries a live
`usage` object -
`{"queries": ..., "errors": ..., "rows": ..., "avg_duration_ms": ...}` - aggregated from the same in-process
counters `/metrics` renders (see [Observability](#observability)), so the admin UI's Connections tab can show
how much a connection has actually been used without a separate Prometheus query. `avg_duration_ms` is
`null` until at least one query has run against it since this process started; the numbers reset on restart
- they are a live view of *this process*, not a durable history (see a saved query's own
[`execution_history`](#run-a-saved-query) for that).

`POST /api/v1/connections` adds one; `PATCH /api/v1/connections/{name}` changes some of its fields and keeps the
rest (`null` removes an optional one). Sending the `********` mask back, or leaving `password` out, keeps the stored
password. Driver settings (`sslmode`, `jdbc_url`, ...) go in `options`.

~~~json
{
    "name": "reporting",
    "db": "postgres",
    "host": "db.internal",
    "port": 5432,
    "database": "reports",
    "user": "readonly",
    "password": "${REPORTING_PASSWORD}",
    "active": true
}
~~~

`DELETE /api/v1/connections/reporting` with `{"reason": "..."}` removes one (the reason is required, and kept in the
audit log). `POST /api/v1/connections/test` tries a connection without saving it. See [DATABASE_CONNECTION_CONFIGURATION.md](DATABASE_CONNECTION_CONFIGURATION.md)
for the connection fields.

A `${VAR}` password reference is expanded from the environment at connection time and never written to disk as
plaintext. A literal password is encrypted at rest when `QUERYAPIGATE_ENCRYPTION_KEY` is set (see
[Encryption at rest](#encryption-at-rest-for-connection-passwords) below); without that variable it is stored
as given, in `queryapigate.db` on disk, not just masked in API responses. The server logs a startup
warning naming any connection whose password is still a literal string with no protection at all, so a
deployment that hasn't adopted either convention finds out - nothing blocks it, this is a nudge, not an
enforcement.

### Encryption at rest for connection passwords

Set `QUERYAPIGATE_ENCRYPTION_KEY` to a Fernet key (`python -c "from cryptography.fernet import Fernet;
print(Fernet.generate_key().decode())"`) and every literal connection password - existing ones immediately at
startup, new ones the moment they're saved - is encrypted before it touches disk, decrypted only in memory at
the instant a connection is actually opened. Needs the `cryptography` package
(`pip install "queryapigate[encryption]"`, included in `[all]`); a clear error at startup names the missing package
if `QUERYAPIGATE_ENCRYPTION_KEY` is set without it. A `${VAR}` reference is untouched either way - it was never a
secret stored in the file to begin with.

An encrypted password is masked the same as a literal one in `GET /api/v1/connections/{name}` and the audit log
(`********`) - the stored ciphertext itself is never returned to a client. Losing or rotating
`QUERYAPIGATE_ENCRYPTION_KEY` fails clearly rather than quietly: a connection whose password can't be decrypted
returns a `500` naming the problem, and the server logs a startup warning if encrypted passwords exist on
disk but no key is configured to read them - the same "fail closed, say why" precedent `expires_at` and
`rate_limit` already follow for a key's own malformed data. There is no way to recover an encrypted password
without the key that encrypted it; keep `QUERYAPIGATE_ENCRYPTION_KEY` itself somewhere safe, outside
`QUERYAPIGATE_HOME` and outside version control, the same way you would any other credential.

#### Rotating the key

`QUERYAPIGATE_ENCRYPTION_KEY` takes several keys, comma-separated ([ADR 0009](adr/0009-key-rotation.md)): the first
encrypts, every one decrypts. Restart with `<new-key>,<old-key>`, run `queryapigate rekey` (or
`POST /api/v1/settings/rekey`) to re-encrypt every stored password - connections' and destinations' - under the new
key, then restart with `<new-key>` alone. `queryapigate rekey --dry-run` (or `--check`, its name before 1.0) only reports how many are under each key. Until
the old keys are gone, startup logs a warning and the `encryption_key_rotation_incomplete` alert says what's left. Each
listed key is validated at startup, by its place in the list (*Key 2 of 2 in QUERYAPIGATE_ENCRYPTION_KEY must be a valid
Fernet key*). Step by step, with several instances:
[How to encrypt passwords at rest](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/22-encrypt-passwords-at-rest.md#changing-the-key).

`GET /connections/reporting/schema` lists its tables and views for self-service query writing:

~~~json
{
    "tables": [
        {"name": "orders", "type": "table", "columns": [
            {"name": "id", "type": "integer", "nullable": false, "position": 1},
            {"name": "customer_id", "type": "integer", "nullable": false, "position": 2}
        ]}
    ],
    "truncated": false
}
~~~

`truncated` is `true` only if the connection has more than 5000 columns across all its tables and views combined,
in which case the list was cut off.

### Secrets from files and secrets managers

> **Stable** since 0.34 for `${VAR}`, `${file:...}`, `${vault:...}` and `vault-database` credentials, under the
> compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)), tested on every push against
> Vault 1.21 ([ADR 0021](adr/0021-live-events-and-secrets-graduate.md)). Providers, credential sources, Vault sign-in
> methods and settings may still be added; the reference forms, the `credentials` shape and the allow-lists stay as
> they are. AWS - `${aws-sm:...}` and `aws-rds-iam` - is still experimental: see
> [Secrets and credentials from AWS](#secrets-and-credentials-from-aws). Limits: a resolved value is used for up to
> `QUERYAPIGATE_SECRET_CACHE_SECONDS` after it's rotated or revoked; what an allowed reference names, an administrator
> can still send to a host of theirs (bind Vault roles to their hosts); whoever can write inside an allowed folder
> decides what a `${file:...}` reads; over an `http://` `QUERYAPIGATE_VAULT_ADDR` the server's Vault token crosses the
> network unencrypted; Vault leases are revoked when a process stops, not when it crashes.

A connection's or destination's field can name where its secret lives instead of holding it - resolved when the
connection is opened, kept in memory a while, and never written anywhere. Responses, diffs and configuration files
show the reference as written.

| Reference | Resolved from |
|---|---|
| `${VAR}` | The server's environment - only the variables `QUERYAPIGATE_SECRET_ENV_VARS` lists. Unset, none. |
| `${file:/run/secrets/warehouse}` | A file - what the Secrets Store CSI driver, Docker secrets and Vault Agent write. Read again as soon as it changes, so a password rotated in place is used by the next connection; one trailing newline is dropped; at most 64 KiB. |
| `${vault:secret/data/warehouse#password}` | A field of a secret in Vault's KV engine, version 1 or 2: the path as Vault's API names it (`secret/data/...` for version 2), `#`, the field. |
| `${aws-sm:prod/warehouse#password}` | An AWS Secrets Manager secret, by name or ARN - with `#field`, that field of its JSON; without, the whole string. Experimental: [below](#secrets-and-credentials-from-aws). |

A reference can stand alone (`"password": "${file:/run/secrets/warehouse}"`) or sit inside a value
(`"jdbc_url": "jdbc:...;password=${file:/run/secrets/warehouse}"`).

**Nothing is reachable until you say so.** A provider reads whatever the server can, which is more than any one
connection should: an administrator could point a connection at a host of theirs and have the server send them a
secret meant for something else. So `${file:...}` reads only inside `QUERYAPIGATE_SECRET_FILE_DIRS` (comma-separated
absolute folders, symbolic links followed) - unset, it's refused - and never the server's home, where its store is.
A reference outside is refused when it's saved (`invalid_body`), and again when it's used, in case the list shrank
(`connection_misconfigured`). The server's own `QUERYAPIGATE_*` and `OTEL_*` settings are never reachable, by any
reference, and nor are the credentials it may itself run with - `AWS_*`, `AZURE_*`, `ARM_*`, `GOOGLE_*`, `GCP_*`,
`VAULT_*` and `KUBERNETES_*` - which reach far more than one connection's secret. Nor, through `${file:...}`, is a
file one of them names (`QUERYAPIGATE_ENCRYPTION_KEY_FILE`, `QUERYAPIGATE_VAULT_TOKEN_FILE`,
`AWS_WEB_IDENTITY_TOKEN_FILE`...), the Kubernetes and EKS service account tokens, or anything under `/proc` - whatever
`QUERYAPIGATE_SECRET_FILE_DIRS` allows. `${VAR}` reads only the variables `QUERYAPIGATE_SECRET_ENV_VARS` lists:
names, or prefixes ending in `*` (`WAREHOUSE_PASSWORD,QAG_*`). Unset, it reads none - before 1.0 it read any other
variable - and while connections or destinations reference one without it, the server logs an error at startup naming
the setting that brings them back.

**It fails closed.** A resolved value is kept for at most `QUERYAPIGATE_SECRET_CACHE_SECONDS` (default 300) and
fetched again a little before that. If its provider fails then, the value it gave before is used until its time is
up - with a warning in the log - and never after: the connection fails with `503 secret_unavailable`. Why - the
reference and the provider's error, never the secret - is in the log and in the error's `detail`, which a scoped key
calling a saved query doesn't get, as with a database's own error text: it names where the server's secrets live. A provider that failed isn't asked again for 10 seconds, and while one request
waits on it the others get what's held - so an outage doesn't make every call wait on a timeout.

**Short-lived database credentials.** Instead of a user and password, a connection can say where they come from:

~~~json
{"name": "warehouse", "db": "postgres", "host": "warehouse.internal", "database": "analytics",
 "credentials": {"source": "vault-database", "role": "reporting-ro"}}
~~~

The server asks Vault's database secrets engine for a username and password when a connection is first opened, uses
the pair for every connection opened during its lease, and asks again at 80% of it. Each pooled connection is
retired before its lease ends - a tenth of the lease, between 5 seconds and 5 minutes, before - so a query never runs
on a connection whose user Vault is about to drop. Leases the process took are revoked when it exits cleanly. Any
type with a user and password (not SQLite, DuckDB or H2); with `credentials`, leave out `user` and `password`.

**Vault.** `QUERYAPIGATE_VAULT_ADDR` (with `QUERYAPIGATE_VAULT_CACERT` for a private CA, and
`QUERYAPIGATE_VAULT_NAMESPACE`), and the way this server signs in, `QUERYAPIGATE_VAULT_AUTH`:

| | Needs |
|---|---|
| `token` (default) | `QUERYAPIGATE_VAULT_TOKEN`, or `QUERYAPIGATE_VAULT_TOKEN_FILE` - read again at each sign-in, so the token Vault Agent keeps current there is the one used |
| `kubernetes` | `QUERYAPIGATE_VAULT_K8S_ROLE`; the pod's service account token, from `QUERYAPIGATE_VAULT_K8S_TOKEN_FILE` (the usual path by default) |
| `approle` | `QUERYAPIGATE_VAULT_ROLE_ID` and `QUERYAPIGATE_VAULT_SECRET_ID` (or `_SECRET_ID_FILE`) |

`QUERYAPIGATE_VAULT_AUTH_MOUNT` if the method isn't mounted at its own name, `QUERYAPIGATE_VAULT_DATABASE_MOUNT` if
the database engine isn't at `database`. What Vault lets this server's token read is more than any connection should:
`${vault:...}` reads only under `QUERYAPIGATE_VAULT_PATHS` (comma-separated prefixes, `secret/data/reporting/`), and
`credentials` asks only for `QUERYAPIGATE_VAULT_DATABASE_ROLES` - unset, neither is allowed. **Bind each role to
its database's host** - `reporting-ro@warehouse.internal` or `reporting-ro@warehouse.internal:5432` - and its
credentials go to no other: a connection naming it with another host is refused when saved, tested or used.
Unbound, a role's credentials go to whatever host a connection names. Tested in CI against Vault 1.21 and
PostgreSQL; walkthrough:
[Use short-lived database credentials from Vault](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/56-use-short-lived-database-credentials-from-vault.md).

**When a provider keeps failing**, the `secret_provider_failing` alert (critical) says so after five minutes, and
Settings shows how each provider this instance has used last answered.

**The server's own secrets, from files.** Each setting that is a secret - `QUERYAPIGATE_API_KEY`, `_SECRET_KEY`,
`_DATABASE_URL`, `_REDIS_URL`, `_AUDIT_KEY`, `_MASK_KEY`, `_JWT_SECRET`, `_SSO_CLIENT_SECRET` - can be read from a
file instead, with `_FILE` added: `QUERYAPIGATE_ENCRYPTION_KEY_FILE=/run/secrets/fernet`. Read at startup, as the variable
would be; setting both is refused. Settings says which came from a file.

#### Secrets and credentials from AWS

> **Experimental** - may change in any minor release, always noted in the changelog
> ([what that means](../CHANGELOG.md#versioning-and-compatibility)): tested in CI against a Secrets Manager stand-in,
> not AWS, and RDS IAM authentication against neither, so the reference form and settings may still change as they
> meet real AWS ([ADR 0021](adr/0021-live-events-and-secrets-graduate.md)).

Through boto3 (`pip install "queryapigate[aws]"`; in the image already), with the standard credential
chain - IRSA on EKS (the chart's `serviceAccount.annotations`), an instance or task role, the usual `AWS_*`
variables - and region (`QUERYAPIGATE_AWS_REGION`, else boto3's). `${aws-sm:...}` reads only secrets whose names
begin with one of `QUERYAPIGATE_AWS_SECRET_PREFIXES`, and `aws-rds-iam` makes tokens only for
`QUERYAPIGATE_AWS_RDS_HOSTS` (names, or suffixes starting with a dot: `.abc123.eu-west-1.rds.amazonaws.com`) - unset,
neither is allowed.

For RDS and Aurora, `"credentials": {"source": "aws-rds-iam"}` makes an IAM authentication token the password of the
connection's own `user` - PostgreSQL or MySQL, good for 15 minutes, signed by the server from its own AWS credentials
(nothing is sent to AWS to make it). A token is a password, so only over TLS: a PostgreSQL connection needs
`sslmode` `verify-full` (with `sslrootcert`, the RDS CA bundle) or `require`, a MySQL one `ssl_ca`. Leave out the
`password`. Tested in CI to the token's signature; whether RDS accepts it can only be tested against RDS.

## Descriptions

> **Stable** since 0.30, under the compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)). Fields - of a
> description, and where descriptions are served - may still be added; none is removed or renamed except through the
> deprecation process. Limits: comments are imported from PostgreSQL, DuckDB, MySQL and ClickHouse only; a table's or
> column's description is up to 2,000 characters and a connection's notes up to 20,000; and another database browsed
> with `?database=` is shown without them.

An AI agent - or a new colleague - sees `orders.amt` and `cust_tier`; it writes the right SQL only if it's told "net
revenue in EUR, refunds excluded". A connection keeps a description for each table and column, and its own
**notes** (which joins to use, how a metric is worked out):

```bash
curl -X PATCH http://127.0.0.1:5000/api/v1/connections/shop/descriptions -H "X-API-Key: $TOKEN" \
  -H 'Content-Type: application/json' -d '{"items": [
    {"table": "orders", "column": null, "description": "One row per order"},
    {"table": "orders", "column": "amt", "description": "Net revenue in EUR, refunds excluded"},
    {"table": null, "description": "Join orders to customer on customer_id. Revenue is SUM(amt) over paid orders."}
  ]}'
```

- `table` null is the connection's notes (up to 20,000 characters); `column` null a table's own description; a
  table's or column's is up to 2,000. A null or empty `description` removes one. Names match case-insensitively.
- **Import what's already there:** `POST /api/v1/connections/{name}/descriptions/import` reads the database's own
  comments - `COMMENT ON` in PostgreSQL and DuckDB, table and column comments in MySQL and ClickHouse - as
  descriptions with `"source": "database"`. One written by a person (`"source": "written"`) is kept unless the body
  says `{"overwrite": true}`. It answers how many it `found`, `imported` and `kept`.
- **Served with the schema:** `description` on each table and column of `GET /connections/{name}/schema` (and
  `/api/v1`'s), and `notes`; MCP's `list_tables`; and the [data dictionary](MCP.md#descriptions-and-the-data-dictionary)
  resource. Only for the tables a caller can reach (`allowed_tables`) - and a caller restricted to some tables gets
  no notes, which may name any table - and a column the caller gets masked says so:
  `"masked": "hash"` (or `mask`, `null`, `drop`, or `refused` for a view column a rule may mean) - so an agent doesn't
  plan around a value it will never see. Another database browsed with `?database=` is shown without them.
- **A saved query's own result columns** are described in its definition: `"columns": {"amt": "Net revenue in EUR"}`
  on `POST /api/v1/queries` (and its versions), carried in its MCP tool's output schema.
- Who may: reading with `connections.read`, changing and importing with `connections.write` (owners and admins).
  Every change is in the audit log - `update_descriptions` or `import_descriptions`, with what each one said before
  and after.
- **They go with their connection:** deleting a connection deletes its descriptions, so a connection given its name
  later - another database, perhaps - starts with none.

In the Console: the schema browser's **✎** beside a table describes it and its columns; **✎ Describe connection**
holds the notes and **Import comments**.

## Administrators and admin roles

The people and pipelines that manage QueryAPIGate are **administrators** ([ADR 0003](adr/0003-named-administrators.md)),
each with a role, signing in with their own **admin tokens** - `qagadm_...`, sent as `X-API-Key` like any key, stored
only as hashes, each with an optional expiry. An administrator may hold several (a laptop, a CI job) and revoke each
alone; deactivating the administrator stops them all.

| Role | May |
|---|---|
| `owner` | everything, including administrators, re-encrypting stored passwords under a new key, applying a configuration file and forgetting a person's history |
| `admin` | everything but administrators, re-encrypting passwords, applying a configuration file, forgetting history and loading the examples (they make administrators): connections, API keys and roles, saved queries, cache, settings |
| `developer` | saved queries and collections; read connections, history, the audit log and alerts; run SQL - but no API keys, no connection changes, and no moves that give a key or role new reach |
| `auditor` | read only: queries, connections, API keys and roles, the audit log, history, alerts, instances, settings. No SQL at all |

Owners, admins and developers run SQL and saved queries on every connection, as `QUERYAPIGATE_API_KEY` does. Each
`/api/v1` operation needs one capability (`queries.write`, `access.read`, ...; `GET /api/v1/me` lists yours); a role
without it gets `403 role_forbidden`, naming the `capability`. Any other caller - a scoped key, a signed-in app user -
gets `403 admin_only`.

**The first owner** is created on the server, with no running server or key needed:

~~~bash
queryapigate admins create alice --role owner --email alice@corp.com --label laptop
# Created administrator alice (owner).
# Admin token tok_3f2a9c1b04de for alice (expires 2027-01-03) - store it now, it cannot be shown again:
#   qagadm_...
~~~

`--expires YYYY-MM-DD|never` (default: 90 days). `queryapigate admins token NAME` issues another (for one who lost
theirs); `queryapigate admins list` lists them. Or create administrators in the Console, or through
`/api/v1/administrators`, with the shared key.

**`QUERYAPIGATE_API_KEY` is the break-glass key.** It keeps working, as an owner, so nothing breaks on upgrade. Once
an active owner exists, each use is logged as a warning and recorded in the audit log (`break_glass_used`, at most
every 10 minutes per process), which raises the `break_glass_used` alert for 24 hours. When everyone signs in with
their own token, remove it from the environment: **authentication stays required while any administrator exists**,
and the last active owner can't be demoted, deactivated or removed while the shared key isn't set (`409 last_owner`).

Administrator names and API key names never overlap (`409 name_taken`), so a name in the logs, `/metrics` and run
history means one caller; `admin`, `cli`, `startup` and `-` are reserved, for administrators and - since 0.52, for
new ones - API keys alike (`400 invalid_name`): `admin` is every administrator's label in `/metrics`.

### Console sign-in through SSO

> **Stable** since 0.30, under the compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)). Settings, the
> claims it reads, and fields of `/auth/session` may still be added. Limits: one identity provider at a time, through
> OpenID Connect (no SAML); and a role comes from the provider's groups at sign-in, so a change there reaches an open
> session when it ends - `QUERYAPIGATE_SSO_SESSION_HOURS` - unless the administrator is switched off here, which ends
> it at once.

Administrators sign in to the Console through the organisation's identity provider (OpenID Connect) - its MFA and
policies apply, and their role comes from their groups:

| Variable | Effect |
|---|---|
| `QUERYAPIGATE_SSO_ISSUER` | The provider's issuer URL; its endpoints and keys come from its published metadata |
| `QUERYAPIGATE_SSO_CLIENT_ID`, `QUERYAPIGATE_SSO_CLIENT_SECRET` | This server, registered at the provider as a confidential client |
| `QUERYAPIGATE_SSO_REDIRECT_URL` | The callback as the provider calls it - `https://data.example.com/auth/sso/callback` |
| `QUERYAPIGATE_SSO_ROLES` | Groups to roles: `owner=qag-owners,admin=qag-admins,developer=qag-devs,auditor=qag-audit` |
| `QUERYAPIGATE_SSO_GROUPS_CLAIM` | The ID token claim with the person's groups (default `groups`) |
| `QUERYAPIGATE_SSO_SESSION_HOURS` | How long a session lasts (default 8, at most 168) |
| `QUERYAPIGATE_SSO_DEFAULT_ROLE`, `QUERYAPIGATE_SSO_ALLOWED_DOMAINS` | For providers whose ID tokens carry no groups: a role (never owner) for a verified email at these domains - only together |

- **The flow** is the authorization code flow with PKCE, run by the server: `GET /auth/sso/login` sends the browser
  to the provider; `GET /auth/sso/callback` takes the sign-in back - once, and only in the browser that started it
  - exchanges the code with the client secret, and checks the ID token: signature, issuer, audience (the client
  ID), nonce, expiry. The browser never holds a token.
- **Who**: the person is bound to their administrator by the provider's `sub`, never by email; the first sign-in
  creates the administrator (`via: sso`). **The role is the groups'**, at every sign-in - the most capable that maps;
  none, and the sign-in is refused (`sso_no_role`). An administrator of [workspaces](#workspaces) only - no
  server-wide role, invited with `{"sso": "pending"}` - stays one: their memberships let them in, with or without a
  group, and `QUERYAPIGATE_SSO_DEFAULT_ROLE` never makes them server-wide; a group that maps does, as for anyone.
- **The session** is an `HttpOnly`, `Secure`, `SameSite=Strict` cookie, and a request is authenticated by it only
  together with the session's CSRF token in `X-QAG-CSRF` - which the Console reads from `GET /auth/session`. Sent
  with an `X-API-Key` or `Authorization` header, the header is judged instead. `POST /auth/sso/logout` ends it.
- **Administrators who had tokens before** keep their name and history: `PATCH /api/v1/administrators/alice` with
  `{"sso": "pending"}` binds her at her next SSO sign-in, by a verified email matching hers - once. From then on her
  role is her groups' (changing it here is `409 sso_managed`); `{"sso": null}` unlinks her. Switching an
  administrator off, or removing one, ends their sessions at once.
- **`QUERYAPIGATE_SSO_ONLY=yes`**: an administrator who signs in through SSO has no personal tokens - theirs stop
  working and none can be issued (`sso_only`), so the provider's MFA and policies can't be routed around. Automation
  accounts, not linked to anyone, keep theirs.
- **A refused sign-in** lands on the Console with `sso_error`: `sso_no_role` (no group with a role), `sso_state`
  (expired, used, or started in another browser), `sso_id_token` (the provider's answer didn't verify),
  `sso_inactive`, `sso_denied` (the provider ended it), `sso_unreachable`, `sso_ambiguous`.
- Every sign-in, refusal and sign-out is in the audit log, and every action in a session says `via: sso`.

## Workspaces

> **Stable** since 0.59, under the compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)):
> the `/w/<workspace>/` prefix on every route, the `/api/v1/workspaces` routes and their members, the `workspace`
> field wherever it appears (audit entries, configuration files), the error codes (`workspace_not_found`,
> `workspace_required`, `workspace_not_empty`, `workspace_name_retired` and the rest), the workspace-qualified names
> in `/metrics`, `QUERYAPIGATE_JWT_WORKSPACE_CLAIM` and `QUERYAPIGATE_MCP_WORKSPACE_CLAIM`, the CLI's `--workspace`,
> and the boundary: a key, a signed-in user or an agent acts only in its own workspace, and a membership's role only
> in its own ([ADR 0023](adr/0023-workspaces.md)). Routes, fields, settings and options may still be added - below,
> what may come; none is removed or renamed except through the deprecation process. Limits: one process, store and
> encryption key for every workspace, and server-wide administrators see all of them; no per-workspace resource
> limits; one audit log, trimmed for all; one JWT issuer; files, folders and secret references are a server-wide
> role's, so a workspace's configuration file holds no passwords; the data plane serves `default` only - each in
> "What a workspace doesn't do", below.

A workspace is **delegated administration inside one server** ([ADR 0023](adr/0023-workspaces.md)): one gateway for
many teams, each managing its own connections, saved queries, API keys, roles, destinations and exports - each name
unique within it - without reaching another's. It is not tenant isolation for a hosted service: every workspace runs
in the same process, on the same store, with passwords under the same encryption key, and server-wide administrators
see everything. It protects teams from each other's mistakes and reach, not from the people who run the server.

- **`default`** holds everything a server had before workspaces, and what is made without naming one. It can't be
  removed. A server that never creates a second workspace sees no difference.
- **Server-wide roles and memberships.** An administrator's own `role` applies everywhere, as before. A
  **membership** gives them one of the same four roles in one workspace and nothing outside it - without what only a
  server-wide role gives: managing administrators, the server's settings, re-encrypting secrets, deleting a
  person's runs, the bundled examples, and creating or removing workspaces. A workspace's owner manages its members,
  and applies its [configuration files](#configuration-as-code) - each to its own workspace only. An administrator
  whose only roles are in other workspaces gets `403 workspace_required`, naming them.
- **Removing** a workspace takes it being empty: what it owns is deleted, or moved, first - never with it.
  Removing an administrator ends their memberships.
- Every change - a workspace created, described or removed, a member added, changed or removed - is in the audit log.

**Reaching a workspace.** Every route - `/q/<name>`, `/execute_sql`, `/catalog`, `/openapi.json`, the Management API
- also answers under `/w/<workspace>/...`, in that workspace: `/w/team-a/q/orders`, `/w/team-a/api/v1/queries`.

- **An API key** belongs to the workspace it was created in, and every call it makes is there - with or without the
  prefix. MCP: a key's tools are its workspace's queries.
- **A signed-in user** (a JWT) belongs to the workspace their token's `QUERYAPIGATE_JWT_WORKSPACE_CLAIM` claim names,
  or `default` when that setting is unset; their role is found by name there. Like a key, they call with or without
  the prefix, and a prefix naming another workspace is `404`.
- **An administrator** acts in the workspace the path names, or `default`. One whose roles are all memberships names
  their workspace; unprefixed, they get `403 workspace_required`.
- **Naming a workspace you aren't in** - or one that doesn't exist - is `404 workspace_not_found`, either way, so a
  caller can't learn which workspaces there are.
- **Kept apart** in each workspace: its run history, usage quotas (two workspaces' keys of one name are two
  callers), cached responses and the cache's management, write requests, descriptions and configuration-file records.
  A local-folder destination is only in `default`: the folders exports may write under are the server's.
- **Files on the server are a server-wide role's.** Saving, testing or repointing a connection that opens local files -
  SQLite, H2, JDBC, a DuckDB file or local `allowed_paths` - takes a server-wide role (`403 role_forbidden`
  otherwise), since whoever chooses the path could read any file the server can. A workspace's own owner runs the ones
  a server administrator set up there, switches them on and off and changes their password, and sets up DuckDB over
  remote storage (`s3://`, `gs://`, `https://`...) and server databases themselves.
- **So are secrets the server reaches for.** A connection or destination whose fields hold a secret reference -
  `${VAR}`, `${file:...}`, Vault, AWS - or `credentials` is saved, tested and repointed by a server-wide role (`403
  role_forbidden` otherwise): the allow-lists that bound them are the whole server's, so a workspace's owner naming one
  could have another team's secret sent to a host of their own. They run those connections, switch them on and off,
  and replace a reference with a password typed in; a connection or destination with a password of its own is
  theirs to set up.
- **The Console**: once there is a second workspace, a switcher under the wordmark picks the one the tab works in -
  every screen then reads and changes that workspace's things - and the **Workspaces** screen lists them, creates and
  removes them (owners), and manages each one's members. An administrator whose roles are all in workspaces starts
  in their first.
- **Configuration files and the CLI**: a file's `workspace:` says where it applies
  ([Configuration as code](#configuration-as-code)); `queryapigate export`, `exports run|list`, `collection
  export|import`, `config export` and `examples` take `--workspace NAME`.

**Seeing what happened, per workspace.**

- **The audit log**: each entry says where it happened - `workspace`, inside the hash chain - or `null` for the
  server's own (its administrators, sign-ins, re-keying). A member reads their workspace's entries; a server-wide
  role reads all of them, or one workspace's (`?workspace=`). Verifying the chain, its delivery to a SIEM and the
  list of instances are the server's: server-wide roles only.
- **Alerts** are the workspace's own - its keys, quotas, queries, connections, exports, writes waiting for approval.
  The server's alerts (an open server, the shared key used, SSO, encryption, the audit trail, history) are for
  server-wide roles.
- **Live events** (`/events`, and `queryapigate events` at `/w/<workspace>/events`) reach the subscribers of the
  workspace the run happened in.
- **`/metrics`** counts a key or connection outside `default` under its workspace-qualified name -
  `key="team-b/partner"`, `connection="team-b/lite"` - so two workspaces' `partner` keys are two series. `default`'s
  names are as they were.

**What a workspace doesn't do.** These are its limits as it stands - plan around them; the
[threat model](THREAT_MODEL.md)'s Workspaces section gives the reasons.

- **No per-workspace resource limits.** The connection pool, event-stream slots, async-job runners, webhook
  delivery threads and the load on a shared database are the whole server's: one busy workspace - many slow jobs,
  slow webhook receivers, long queries - slows the others. What bounds a workspace is its keys' own rate limits,
  quotas and `query_timeout`/`max_rows`, and `QUERYAPIGATE_JOB_MAX_QUEUED`, which is per caller, not per workspace.
  Give a team that needs guaranteed capacity a server of its own.
- **One audit log.** It is trimmed to its newest `QUERYAPIGATE_AUDIT_LOG_LIMIT` entries for every workspace together,
  so one workspace's many changes push out others' older entries. Keep the whole record by streaming it to a SIEM or
  setting `QUERYAPIGATE_AUDIT_LOG_EXPORT_FILE`.
- **One identity setup.** Signed-in users come from the server's one JWT issuer (`QUERYAPIGATE_JWT_ISSUER`,
  `QUERYAPIGATE_JWT_JWKS_URL`); a claim - `QUERYAPIGATE_JWT_WORKSPACE_CLAIM`, and `QUERYAPIGATE_MCP_WORKSPACE_CLAIM`
  for AI agents - picks the workspace, not a per-workspace issuer. Console SSO groups (`QUERYAPIGATE_SSO_ROLES`) give
  server-wide roles only: memberships are given in QueryAPIGate, by a workspace's owner, and someone invited to a
  workspace signs in through SSO with no group needed.
- **Local files, folders and secret references are the server's.** Connections that open files on the server,
  fields holding `${VAR}`/`${file:...}`/Vault/AWS references, and local-folder destinations (`default` only) are a
  server-wide role's to set up - above.
- **A workspace's configuration file holds no passwords.** A file never holds a secret, only a reference, and a
  reference is a server-wide role's - so a workspace's owner keeps the `connections` and `destinations` that have a
  password out of their file, and sets those up in the Console or the API, where they type the password in. A
  section left out is left alone; one that's in the file is the truth, so a connection in it without its
  `password` loses the stored one (`config diff` shows it). Queries, roles, keys, descriptions, exports and webhooks
  (a webhook's `secret` left out is kept) go in the file as for anyone.
- **Server-wide views.** `/metrics` covers every workspace, with qualified names (set `QUERYAPIGATE_METRICS_TOKEN`
  on a server with workspaces); verifying the audit chain, the instance list and the server's alerts are server-wide
  roles'. An administrator's name is one caller's on the whole server, so a workspace's owner making a key can learn
  that an administrator of that name exists - the name only.
- **The data plane serves `default`.** The Rust data plane ([ADR 0030](adr/0030-shipping-the-data-plane.md)) answers
  `default`'s saved queries; a call in another workspace is passed to the Python server, so it gets Python's
  throughput.
- **The people who run the server**, and the shared process, store and encryption key - the first paragraph above.

**What may still be added.** Per-workspace resource limits, identity-provider groups mapped to memberships,
per-workspace folders or issuers, and a way for a workspace's file to keep a stored password are possible later - as new settings, fields and options, without removing or
renaming any route, field or behaviour described here.

## Authentication and permissions

`QUERYAPIGATE_API_KEY`, if set, is a full-access **admin** key - the break-glass key once named administrators
exist (above) - unrestricted, exactly as before this section
existed. Scoped keys are additive, managed through `/api/v1/api-keys` (admin only), and can only run queries: a
list of connection names they may use (or every connection), and whether they may write at all. A scoped
key can never do more than the server-wide settings already allow - `allow_writes` on a key can only narrow
`QUERYAPIGATE_ALLOW_WRITES`, never widen it - and can never manage connections, saved queries or other API keys;
only the admin key can. Creating your first scoped key turns on authentication for the whole server
immediately, even without `QUERYAPIGATE_API_KEY` set - and since only the admin key can manage the server, doing
that without also setting `QUERYAPIGATE_API_KEY` locks configuration changes out until you do (the server logs a
warning at startup in that state).

A key's secret is never stored - only its SHA-256 hash, in `queryapigate.db` (`QUERYAPIGATE_HOME`). It is generated
by the server and returned exactly once, when the key is created; there is no way to recover it afterwards,
only to revoke it (`DELETE /api/v1/api-keys/<name>`) and create a new one.

`POST /api/v1/api-keys` creates a key:

~~~json
{"name": "reporting", "connections": ["reporting-db"], "allow_writes": false}
~~~

The `201` response is the key's grants and state plus its `secret` (`sk_...`), shown this once and sent with
`Cache-Control: no-store`.

`connections` is required: a list of connection names, `"*"` for every connection, or `[]` for none (the key runs
only the saved queries and collections it's granted). Left out, it's a `400 invalid_body` - before 1.0 it meant every
connection. A key created from a `role` takes the role's.
`GET /api/v1/api-keys` lists keys (name, grants, active, expiry, created_at, `created_from_role`, `last_used_at` -
never the hash or secret). Each entry also carries a live `usage` object -
`{"queries": ..., "errors": ..., "rows": ...}` - the same live, in-process aggregation `GET /api/v1/connections`
carries (see above), giving a key's activity alongside its grants; unlike a connection's, a key's `usage`
never includes `avg_duration_ms` - the underlying latency histograms aren't split by key, to keep `/metrics`'
bucketed output from growing with the number of keys (see [Observability](#observability)).
`PATCH /api/v1/api-keys/reporting` changes any grant, `expires_at` or `active` (`false`
revokes it immediately) without rotating the secret. `DELETE /api/v1/api-keys/reporting` removes it outright.
Creating several keys with the same grants repeatedly? See [Permission roles](#permission-roles-templates)
below for a reusable template - `POST /api/v1/api-keys` with `"role": "<name>"` instead of these fields.

### Per-saved-query access (external clients)

`connections` grants a key everything on a connection - every saved query on it, plus ad-hoc SQL if
`allow_writes` and the server allow it. That fits an internal caller, but not an external one who should
only ever reach a specific, curated list of saved queries and nothing else on the connection behind them.

A key's `queries` grant covers that case: a list of saved-query names it may run **regardless of
`connections`**, independent of and additive with whatever `connections` already allows - never a narrower
version of it. A key can have `connections: []` (no connection access at all) and still run every query
named in `queries`, but it can never reach ad-hoc SQL through this grant, since `queries` only ever
authorizes the specific named saved query, not the connection behind it - and only on **that query's own
connection**: a request that names a different one with `?connection_name=` (or that supplies one for a query with
no default) is `403` unless the key also holds a real grant on that connection. This applies equally to a
[collection grant](#granting-access-to-a-collection).

A saved query a key can't run at all - no `queries`, collection or connection grant reaches it - answers `404
query_not_found`, word for word as a name that was never used, over REST, MCP and live queries: a key can't find out
which names exist (before 1.0 it was a `403` naming the query's connection). Administrators, who can list every query,
still get the `403`.

~~~json
{"name": "acme-corp", "connections": [], "queries": ["monthly_revenue", "active_users"], "allow_writes": false}
~~~

`queries` may also be `"*"` for every saved query by name (still never ad-hoc SQL) - a middle tier between a
single-connection key and a full-access one, for a caller that should see the whole curated catalogue but
never write raw SQL. Omitted (or `[]`) grants nothing extra beyond `connections`, unchanged from before this
field existed. `/openapi.json` and `/docs` reflect a key's actual reach: a `queries`-scoped key sees only
its own approved queries in the catalogue, not the full internal list.

To grant a whole group instead of naming each query, see [Granting access to a collection](#granting-access-to-a-collection).

### Per-query write curation

A `queries` entry can be an object instead of a plain name, adding write access to that one query
specifically - on top of, never instead of, whatever `allow_writes` already grants:

~~~json
{"name": "partner", "connections": [], "allow_writes": false,
 "queries": ["read_orders", {"name": "submit_order", "allow_writes": true}]}
~~~

Here `partner` can run `read_orders` read-only and `submit_order` (a write) - a single curated write
endpoint - with no blanket write access, no connection access, and no ad-hoc SQL of any kind. A plain string
entry stays exactly what it always was: read access only. `"*"` can never carry write access, by design - a
key wanting write access to a specific query must enumerate its `queries` list explicitly rather than hiding
a write grant behind a wildcard picked for unrelated read access. Still subject to the usual ceiling: never
wider than server-wide `QUERYAPIGATE_ALLOW_WRITES`, and the query's SQL still has to pass the normal guard (a
single statement, actually a write, and - if the key has [`allowed_write_ops`](#write-operation-granularity)
- one of the permitted keywords).

### Key expiry

A key can carry an optional `expires_at` (`YYYY-MM-DD`) for time-boxed access - a trial integration, a
partner engagement with a known end date - that stops authenticating on its own once the date passes,
without anyone having to remember to come back and revoke it:

~~~json
{"name": "trial-partner", "connections": ["reporting-db"], "expires_at": "2026-12-31"}
~~~

Valid through the *end* of that date (23:59:59), not from its start. Checked live on every request, the
same way `active` already is - there is no background sweep, so nothing to schedule or fail silently. Omit
it (or leave it unset) for a key that never expires; `PATCH /api/v1/api-keys/<name>` with `{"expires_at": null}`
clears an existing expiry without rotating the secret, and `PATCH` without the field at all leaves whatever
expiry (or lack of one) the key already had untouched.

### Last used

`GET /api/v1/api-keys` reports `last_used_at` for a key once it has authenticated at least one request - useful
for noticing a stale key nobody has called in months (a candidate to revoke) or confirming a newly-issued
one actually got wired up on the other end. Updated at most once a minute per key regardless of how often
it's actually used, so a busy key doesn't turn every request into a disk write - read it as "roughly how
recently," not an exact timestamp. A key that has never been used has no `last_used_at` field at all.

### Per-key rate limiting

`QUERYAPIGATE_RATE_LIMIT` (see [Rate limiting and CORS](#rate-limiting-and-cors)) applies server-wide, by client
IP, shared by every caller. Hand scoped keys to several external clients and they all draw from the same
budget - one noisy integration can exhaust it for everyone else. A key's own `rate_limit` gives it an
individual quota instead:

~~~json
{"name": "acme-corp", "connections": [], "queries": ["monthly_revenue"], "rate_limit": "100/minute"}
~~~

Same `N/period` grammar as `QUERYAPIGATE_RATE_LIMIT` (`second`, `minute`, `hour` or `day`). Checked **in
addition to** the server-wide limit, never instead of it - a key can never use its own quota to exceed the
ceiling every caller already sits under, and a per-key limit still applies even when
`QUERYAPIGATE_RATE_LIMIT` is unset entirely, since throttling one specific external caller is a reasonable ask
on its own. Omitted (or `null`) means no limit of this key's own - `PATCH /api/v1/api-keys/<name>` with an
explicit `{"rate_limit": null}` clears an existing one, the same pattern `expires_at` uses.

**Bursts.** A key's bucket starts full, so `1000/hour` lets it spend all 1000 calls in its first second.
`rate_limit_burst` caps how many may come at once:

~~~json
{"name": "acme-corp", "connections": [], "queries": ["monthly_revenue"], "rate_limit": "1000/hour",
 "rate_limit_burst": 20}
~~~

The bucket holds 20 calls and refills at the limit's own pace, one every 3.6 seconds, so the key makes 20 calls at
once, then about one every 3.6 seconds, and never more than 1000 in an hour. It's a whole number from 1 to the
limit's count, and needs a `rate_limit`: clearing the limit clears its burst, and lowering the limit below the burst is
refused. Roles carry it too, and a key created from a role copies it. The server-wide `QUERYAPIGATE_RATE_LIMIT` has
its own, `QUERYAPIGATE_RATE_LIMIT_BURST`. A refusal is the same `429` with `Retry-After`; `X-RateLimit-Key-Limit` is
still the limit's count.

### Per-key limits: concurrency, time and rows

A rate limit counts calls, not their cost: twenty slow queries a minute stay under `60/minute` and can still hold
every connection in the pool. Three more grant fields, on keys and roles ([ADR 0011](adr/0011-per-key-limits-and-quotas.md)),
give one caller less than the server allows - each **narrows** the server's own limit, never widens it:

~~~json
{"name": "acme-corp", "connections": [], "queries": ["monthly_revenue"], "max_concurrent": 2, "query_timeout": 5, "max_rows": 500}
~~~

| Field | What it limits | Effective |
|---|---|---|
| `max_concurrent` (1-1000) | queries this caller has running at once - from when one is sent until its last row is read, so a stream or a large export holds its slot as long as it runs; REST, ad-hoc SQL and MCP tools all count, a cached response and a live `/events` stream don't | over it: `429 too_many_concurrent`, `Retry-After: 1` - not queued |
| `query_timeout` (seconds, 0.1-86400) | how long one query may run | the smallest of this, the call's `timeout` and `QUERYAPIGATE_QUERY_TIMEOUT` |
| `max_rows` (1-10,000,000) | rows one call returns | the smaller of this and the server's limit for that kind of call: a page is cut to it (pages of `max_rows`, `X-Has-More`), a stream stops there, an MCP result is `truncated` |

- **With several instances**, `max_concurrent` is counted in Redis (`QUERYAPIGATE_REDIS_URL`), one count for all of
  them. Each running query holds a slot with a lease - its time limit plus 30 seconds, renewed while a stream runs -
  so a slot held by a process that died is freed when its lease ends. Without Redis, or while it's failing, each
  process counts its own, as rate limits do.
- **A value above the server's** is kept as granted, and the server's applies: the server's limit can change later. A
  key's `effective_limits` (`GET /api/v1/api-keys/{name}`) says what each comes to now.
- **Signed-in users** get their role's, counted per user. Administrators and the break-glass key have none.
- `null` clears one (`PATCH /api/v1/api-keys/{name}` with `{"max_rows": null}`), as for `rate_limit`.

### A saved query's own limits

A key's limits protect the server from one caller. A heavy query - a report that scans a big table - is exposed to
every key that can reach it, so protecting the database behind it that way means limiting each of them. A saved query
can carry limits of its own, counted **across every caller**, administrators too:

| Field | Limits | Over it |
|---|---|---|
| `max_concurrent` (1-1000) | runs of this query at once, across every caller and instance - a stream holds its place until its last row | `429 query_busy`, `Retry-After: 1` |
| `rate_limit` | runs of this query, in the keys' grammar (`100/minute`) | `429 query_rate_limited`, with `Retry-After` |
| `rate_limit_burst` | how many of `rate_limit`'s runs may come at once (see [bursts](#per-key-rate-limiting)) | |

Set them when saving a version (`POST /api/v1/queries`, `.../versions`), or change them in place, as `cache_ttl` is:

~~~bash
curl -X PATCH -H "X-API-Key: $ADMIN" -H "If-Match: $ETAG" -H 'Content-Type: application/json' \
  -d '{"rate_limit": "600/minute", "rate_limit_burst": 20, "max_concurrent": 4}' \
  http://localhost:5000/api/v1/queries/monthly_revenue/versions/3
~~~

`null` clears one; clearing `rate_limit` clears its burst. A new version that leaves them out keeps the query's own,
and so does a configuration file - neither lifts a limit by leaving it out. What counts is a run that reaches the
database: REST, a stream, an MCP tool, a live query's re-run. A **cached answer doesn't**, so `cache_ttl` and a rate
limit work together - the limit caps how often the database is asked. Neither do ad-hoc SQL on the same tables, nor a
scheduled export, which isn't a call. With `QUERYAPIGATE_REDIS_URL` they're counted in Redis, one budget across
instances. Without Redis, a query with limits of its own is served by Python, never the data plane, so every run is
counted in one place; with it, the data plane counts them in the same buckets.

**Every saved query also has a share of a server process's request threads** (`QUERYAPIGATE_QUERY_SHARE`, default
`0.5`), with nothing to set on the query. While a query is slow - one of its runs has taken a second or more, now or in
the last minute - it may hold at most that share of the threads at once. Its further calls are refused at once with
`503 query_share` and `Retry-After: 1`, so the other queries keep the rest of the threads: waiting would hold a thread
too. A fast query is never refused, however many threads it holds. It is per process, needs no Redis, and counts what
`max_concurrent` counts: runs that reach the database. `/metrics` counts the refusals per query
(`queryapigate_query_share_refused_total`), the server logs the first one per query, and 10 in an hour raise the
`query_share` alert. The data plane gives each query
the same share of its pool, and waits instead, which costs it nothing.
Refusals feed the `query_limited` alert. In the Console: the query's **Limits** tab.

### Usage quotas

> **Stable** since 0.30, under the compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)). What counts as a
> call is fixed, as below; periods, counts and fields may still be added. Limits: a caller can overshoot by the calls
> it has in flight, and several instances without Redis count apart (*Precision*, below).

Partner and data-product contracts are written in quotas - "100,000 calls a month" - not per-minute rates. A key or
role can carry one:

~~~json
{"name": "acme-corp", "connections": [], "queries": ["monthly_revenue"], "quota": {"calls": 100000, "rows": 10000000, "per": "month"}}
~~~

- **Per caller, per calendar period:** `per` is `day` or `month`, in the server's time zone. A key has its own
  counter; signed-in users get their role's quota **each**, counted per user. Either count may be left out, not both.
- **What counts:** successful calls that return data - saved queries, ad-hoc SQL, MCP tool calls (not `list_tables`
  or `describe_table`, schema discovery - nor are they refused once a quota is used up),
  cached responses - and the rows they return (a page's `X-Row-Count`; a stream's rows as they leave, however it
  ends). An agent's [write request](MCP.md#write-tools-agents-that-write-approved-by-a-person) counts as a call when
  it's made, with no rows. Refused calls don't: unauthorised, invalid, over a limit, or a database error. Nor does
  what isn't a caller asking for data: exports (they run as their schedule says), live events, MCP resources such as
  the data dictionary, and the Management API.
- **Used up:** `429 quota_exceeded`, naming which (`quota`: `calls` or `rows`), the `limit` and `resets_at`, with
  `Retry-After` until then. A cached response is refused too.
- **Every response to a caller with a quota** carries `X-Quota-Remaining-Calls` and/or `X-Quota-Remaining-Rows`, and
  `X-Quota-Reset` - so a client can slow down before it's refused.
- **Precision:** checked before a call, counted after it, so a caller can overshoot by the calls it has in flight at
  once; the call that crosses the row quota completes (its rows aren't known before it runs - `max_rows` bounds it).
  Counts are kept in the store - written in the run-history batch (`QUERYAPIGATE_HISTORY_FLUSH_INTERVAL`), not a write
  per call - and, **with several instances, counted in Redis** (`QUERYAPIGATE_REDIS_URL`), one counter for all of
  them, seeded from the store. Measured on two instances, 32 clients calling as fast as they could: 1,016 calls
  answered for a quota of 1,000. **Without Redis**, each instance sees the others' counts only once they're written
  and re-read: a burst shorter than that got 1,615 calls through for 1,000. One instance alone is exact.
- **Watching it:** a key's `usage_this_period` (`calls`, `rows`, their limits, `period_start`, `resets_at`);
  `GET /api/v1/usage/quotas` lists every caller's counts for this day and this month, for metering of your own (it's
  not billing); the `quota_nearly_used` alert fires at 80% and when used up. `null` clears a quota.

### IP allowlisting

A key can also be pinned to `allowed_ips`, a list of IP addresses or CIDR ranges (IPv4 or IPv6, mixed
freely) it may authenticate from - real defense in depth for a key handed to an external party with known,
stable infrastructure, since even a leaked key then only works from an expected address:

~~~json
{"name": "trial-partner", "connections": ["reporting-db"], "allowed_ips": ["203.0.113.5", "198.51.100.0/24"]}
~~~

Checked against the same client address `QUERYAPIGATE_TRUST_PROXY`/`ProxyFix` already establish as trustworthy
for [rate limiting](#rate-limiting-and-cors), not re-derived here - set `QUERYAPIGATE_TRUST_PROXY` correctly
behind a reverse proxy, or every caller looks like the proxy's own address. This restricts *who* may use a
key at all, independent of [per-key rate limiting](#per-key-rate-limiting) above, which restricts *how
much* a caller who is already allowed may do. A request from an address outside the list fails exactly like
a wrong key (`401`), not a distinct error - a caller learns nothing about *why* a key didn't work. Omitted
(or `null`) means no restriction - the admin key is never restricted by this at all. `PATCH
/api/v1/api-keys/<name>` with an explicit `{"allowed_ips": null}` clears an existing restriction, the same pattern
`expires_at` and `rate_limit` use.

### Write operation granularity

A key with `allow_writes` on can be narrowed further with `allowed_write_ops`, a list of the specific SQL
statement keywords it may actually perform - `INSERT` but not `DELETE`/`DROP`, for example - rather than
every write keyword being equally permitted once writes are on at all:

~~~json
{"name": "ingest-bot", "connections": ["events-db"], "allow_writes": true, "allowed_write_ops": ["insert"]}
~~~

Only ever narrows write access, never widens it, and never restricts a read-only statement - a key with no
`allow_writes` still can't write regardless of this list. Checked in `sqltools.validate_sql()` against the
statement's own leading keyword (case-insensitive); a rejected statement gets `403` naming the operations
the key *is* permitted. Omitted (or `null`) means every write keyword is equally permitted, exactly today's
behaviour. `PATCH /api/v1/api-keys/<name>` with an explicit `{"allowed_write_ops": null}` clears an existing
restriction, the same pattern `expires_at`/`rate_limit`/`allowed_ips` use.

### Table access restrictions

A key can be narrowed to a specific set of tables it may query, `allowed_tables` - unlike
`allowed_write_ops`, this restricts *every* statement, read or write, since a table a caller shouldn't see is
forbidden regardless of what's being done to it:

~~~json
{"name": "reporting-narrow", "connections": ["reporting-db"], "allowed_tables": ["orders", "customers"]}
~~~

Needs the `sqlglot` package to parse SQL (`pip install "queryapigate[flow]"` - the same optional extra the
Access tab's "Query flow" diagram already uses; a query is rejected with `500` if it's missing while a key
has `allowed_tables` set, rather than silently letting the query through unchecked). Checked against every
table a statement actually touches - joins, subqueries and CTEs are all resolved correctly (a CTE's own name
is never mistaken for a real table), including the target table of a bare `DELETE`/`UPDATE`/`INSERT`. Only
supported for `mysql`, `postgres`, `clickhouse`, `sqlite`, `duckdb` and `trino`
connections, the dialects QueryAPIGate can actually parse for this - **a table-restricted key used against an
`h2` or `jdbc` connection is refused on every query, with a `403` naming the unsupported connection type, never
silently left unrestricted.** On a `mongo` connection the list is the collections the key may `find()` in - one
outside it is refused with `403 table_not_allowed` before the server is asked anything (from 0.34.1; until then it
wasn't checked on MongoDB at all).

Table names are matched case-insensitively and **qualified** (from 0.43; Trino's always were, as
`catalog.schema.table`). A grant or a query's table that leaves out its schema means the connection's default:

| Connection | `customer` means |
|---|---|
| `mysql`, `clickhouse` | the connection's `database`: `crm.customer` |
| `postgres` | `public.customer`, or the connection's `options.schema` instead of `public` |
| `sqlite`, `duckdb` | `main.customer` |

Because case doesn't count, two tables that differ in nothing else - quoted names on PostgreSQL, MySQL on Linux - share a
grant: don't keep something secret in one while granting the other.

So `["customer"]` doesn't reach `billing.customer`: grant that as `billing.customer`. A query naming a catalog too
(`shop.public.orders`) needs a grant written the same way. On PostgreSQL, a table-restricted call runs with
`search_path` set to that default schema, so its unqualified names resolve where they were checked, whatever the
role's own `search_path`. A table-valued function (e.g. ClickHouse's `numbers(10)`) touches no real table, so this
can't meaningfully restrict one.

**Statements whose tables can't be checked are refused** for a table-restricted key, with `403
table_check_failed`: `SHOW`, `SET`, `USE`, `ATTACH`, `PRAGMA`, `CALL`, `PREPARE`/`EXECUTE`, `DECLARE`/`FETCH`,
and any statement the parser keeps only as text. Each could read a table, or its columns, or reroute a later
call's names, without naming it where the check looks. `EXPLAIN` is checked against the statement it explains.
The key's view of the schema follows the same list: `GET /connections/<name>/schema` and MCP's `list_tables` leave
other tables out (a foreign key pointing at one shows as `null`), and `table_ddl` answers a forbidden table with the
same `404` as a table that doesn't exist.

Omitted (or `null`) means no restriction, exactly today's behaviour. `PATCH /api/v1/api-keys/<name>` with an
explicit `{"allowed_tables": null}` clears an existing restriction, the same pattern the other grant fields
use.

**Functions the database defines are opaque.** A table-valued function that reads data (`read_parquet`, `url`,
`table_changes`, ...) is already refused for a table-restricted key (it names no table the list could check); a
*scalar* function the parser doesn't recognise, though, might be a user-defined function that reads whatever it
likes. By default such a name is allowed (it may be a built-in the parser hasn't modelled). Set
`refuse_unknown_functions: true` alongside `allowed_tables` to refuse any statement that calls a function
QueryAPIGate doesn't recognise as a built-in, with `403 table_not_allowed`. Off by default, no effect without
`allowed_tables`, and - like `allowed_tables` itself - defence in depth on top of a database user with only the
rights it needs, not a replacement for one.

### Column masking

> **Stable** since 0.20, under the compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)). Actions, and query shapes masking can
> follow, may still be added - a query refused today may be served masked later. A query served masked today is only
> ever refused instead by a security fix, if serving it could let a value out. Limits: callers with rules are refused
> on H2, JDBC and MongoDB connections, and masking hides values, not answers about them (below).

A `mask` grant - on an API key, a role (copied to keys made from it, and applied to signed-in users mapped to it), an
export, or a **saved query itself** (`mask` in its definition, applied to every caller including administrators) -
hides the values of named **source** columns in everything that caller receives
([ADR 0005](adr/0005-column-masking.md)):

~~~json
{"mask": [{"column": "customer.email", "action": "hash"}, {"column": "*.phone", "action": "mask"}]}
~~~

- `column` is `table.column` or `schema.table.column`, with `*` wildcards.
- `action`: `hash` (HMAC-SHA256, 16 hex characters - equal values give equal codes; keyed with
  `QUERYAPIGATE_MASK_KEY`, or a key the store makes once; a binary value, PostgreSQL `bytea` or MySQL `BLOB`, is hashed
  as the text JSON shows for it, so bytes that aren't UTF-8 count as one replacement character and two values differing
  only there get one code), `mask` (text keeps its first character, an email its
  domain: `j***@example.com`; other values become null), `null`, `drop` (the column is removed), or `keep` (left as is
  on purpose - for a view, below). The strictest that applies wins.

**Traced, not matched by name.** Each result column is traced through the SQL to the table columns it is computed
from - aliases, expressions, CTEs, subqueries, unions, joins, window functions - with the connection's schema to
expand `SELECT *`; one computed from a masked column is masked as a whole (`lower(email)` is hashed). Applied on
`/q/<name>` and `/execute_sql` in every format, paged or streamed, MCP tools and exports; a cached response is kept per
set of rules. A query's own rules and the caller's are **unioned** - per column the strictest action wins - so a
query-level mask can only ever tighten what a caller sees, never loosen it.

**A query's own rules are the version's.** They apply to the version they were saved with, so a caller asking for an
older one that was published (`?version=1`) gets it as it was then, unmasked. When you add a rule to hide something,
delete the versions without it (`DELETE /api/v1/queries/{name}/versions/{n}`) - or put the rule on the callers' keys or
roles, where it applies to every version.

**Refused, never served unmasked** (`403 mask_unresolvable`, before the query runs): a result column that can't be
traced - table functions, whole-row references (`SELECT c FROM customer c`), a table alias that renames columns,
`SELECT *` over a `NATURAL` or `USING` join, `LATERAL`, recursive CTEs, DuckDB's `COLUMNS(...)`, functions masking
can't see into - and a view column a rule might mean, until a rule names the view (`*.email`, `view.email`, or
`view.email` with `keep`). A caller with rules is refused on H2, JDBC and MongoDB connections, and never gets the
database's own error text. Needs `sqlglot` (`queryapigate[flow]`; `masking_unavailable` otherwise).

Each run's history entry lists what was masked (`masked`: column, action, source); `GET /catalog` shows a caller with
rules which of each query's columns it gets masked (`masking`), without the source tables. Masking hides values in
results - it doesn't stop a caller that writes SQL from filtering or grouping on a masked column; for that, give it
saved queries only. The step by step: [hide personal data from a partner or an AI agent](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/45-hide-personal-data-from-a-partner-or-an-ai-agent.md).

### Permission roles (templates)

Creating several keys with the same shape of grants - the same connections, the same curated queries, the
same rate limit - means repeating that shape by hand each time. A named role, managed through `/api/v1/roles`
(admin only, stored separately from keys), is a reusable *template* for exactly that: `connections`,
`queries`, `collections`, `allow_writes`, `allowed_write_ops`, `allowed_tables`, `rate_limit`, `allowed_ips`,
`mask`, `max_concurrent`, `query_timeout`, `max_rows` and `quota` - the same grants a key itself carries - and, for
signed-in users only, `require_claim_binding`. It deliberately excludes `expires_at`, which is inherently per-key,
not something a shared template should dictate.

~~~json
{"name": "reporting", "connections": ["reporting-db"], "allow_writes": false, "rate_limit": "200/hour"}
~~~

`POST /api/v1/api-keys` with `"role": "reporting"` instead of specifying grants directly copies that role's fields
onto the new key **once, at creation time**:

~~~json
{"name": "acme-corp", "role": "reporting"}
~~~

This is a template, not a live link - a key created from a role is a fully independent copy from that moment
on. `authenticate()` reads only the key's own stored entry on every request; the role is never consulted
again. **Editing or deleting a role afterward has no effect whatsoever on a key already created from it** -
there is no blast radius to updating a role once keys already exist from it, and no dangling reference to
worry about when deleting one. A key still records which role (if any) it was created from, in
`created_from_role` - purely informational, visible in `GET /api/v1/api-keys`, never consulted by any permission
check.

`role` cannot be combined with any explicit grant field (`connections`, `allow_writes`, `queries`,
`collections`, `rate_limit`, `allowed_ips`, `allowed_write_ops` or `allowed_tables`) in the same
`POST /api/v1/api-keys` request - that combination is rejected with `400`, naming the conflicting fields. Create the
key from the role, then `PATCH` it afterward to customize it away from the template. `expires_at` is the one
field that *can* still be set alongside `role`, since it's per-key by nature rather than part of the shared
template.

`GET /api/v1/roles` lists roles; `PATCH /api/v1/roles/<name>` updates one (the same explicit-null-to-clear convention as
`PATCH /api/v1/api-keys/<name>` for `rate_limit`, `allowed_ips`, `allowed_write_ops` and `allowed_tables`);
`DELETE /api/v1/roles/<name>` removes it - again, with zero effect on any key already created from it.

### Signed-in users (JWT)

An API key identifies an application. For an app whose *users* each sign in - a mobile app, a customer portal -
QueryAPIGate can accept the token your app already has instead, so every user calls the API as themselves and
nobody has to issue them keys:

~~~http
GET /q/my_orders
Authorization: Bearer eyJhbGciOiJSUzI1NiIs...
~~~

Turn it on with **one** way to verify tokens, and a role saying what signed-in users may do:

| Variable | Meaning |
|----------|---------|
| `QUERYAPIGATE_JWT_JWKS_URL` | Your identity provider's signing keys (Auth0, Cognito, Firebase, Keycloak, Azure AD, ...): `https://.../.well-known/jwks.json`. Default algorithm RS256. Requires `QUERYAPIGATE_JWT_ISSUER` and `QUERYAPIGATE_JWT_AUDIENCE`. |
| `QUERYAPIGATE_JWT_SECRET` | Or: a shared secret, for tokens your own backend signs (HS256 by default; at least 32 bytes). |
| `QUERYAPIGATE_JWT_ISSUER` | The `iss` every token must carry. |
| `QUERYAPIGATE_JWT_AUDIENCE` | The `aud` value(s) accepted - this API's identifier at your provider (comma-separated for several). |
| `QUERYAPIGATE_JWT_ALGORITHMS` | Signature algorithms accepted, if not the default. |
| `QUERYAPIGATE_JWT_ROLE` | The [role](#permission-roles-templates) every signed-in user gets. |
| `QUERYAPIGATE_JWT_ROLE_CLAIM` | Or: a claim naming each user's role (a string or a list - the first existing role wins; dotted paths such as `app_metadata.roles` work). Falls back to `QUERYAPIGATE_JWT_ROLE`. |
| `QUERYAPIGATE_JWT_USER_CLAIM` | The claim identifying the user (default `sub`). |
| `QUERYAPIGATE_JWT_WORKSPACE_CLAIM` | A claim naming the [workspace](#workspaces) a user belongs to. The token, not the request path, decides a signed-in user's workspace, so a user signed in for one team can't reach another's by changing the `/w/<workspace>/` prefix. Unset, every signed-in user acts in the default workspace. |

Needs `pip install "queryapigate[jwt]"` (included in the Docker image). Settings that would make checking unsafe
stop startup: both or neither of a secret and a JWKS URL, a JWKS URL without issuer and audience (a provider
signs tokens for every app it serves) or over plain `http://`, a short secret, mixing HMAC and public-key
algorithms (the classic algorithm-confusion attack), or no role.

**What is checked.** The signature; `exp` (required) and `nbf`/`iat`, with 30 seconds of leeway for clock skew;
`iss` and `aud` when set; and only the configured algorithms - never `none`. A failure is a plain `401`, exactly
like a wrong API key. Signing keys are fetched from the JWKS URL once and cached, and fetched again only for a key
id not seen before - a provider rotating its keys just works.

**What a user may do** is their role's grants - connections, queries, collections, writes, tables, `allowed_ips`,
and `rate_limit`, counted per user. Unlike a key created from a role, which copies the role once, signed-in users
use the role *live*: editing or deleting it applies on their next request. A token whose role doesn't exist is
refused. When JWT is on, the server never runs in [open-access mode](#authentication-and-permissions): a request
with neither a key nor a token is refused even if no API key is configured.

**Who they are.** The caller's name is `jwt:<user claim>` - in logs, [run history](#run-history) (filter with
`GET /api/v1/history?key=jwt:alice`) and [live events](#live-events-server-sent-events), so each user's event stream
carries only their own runs. (`/metrics` counts all signed-in users under one `jwt` label, so a large user base
can't multiply its series.) A request carrying `X-API-Key` is judged on that key alone.

**Their own rows, guaranteed.** A parameter with `from_claim` takes its value from the verified token, so a query
can only ever see the caller's data - there is nothing in the request to change:

~~~json
{"name": "my_orders", "description": "The caller's own orders", "connection_name": "shop",
 "sql": "SELECT * FROM orders WHERE customer_id = :customer_id ORDER BY created_at DESC",
 "parameters": {"customer_id": {"type": "str", "from_claim": "sub"}}}
~~~

- A signed-in user who sends `customer_id` anyway gets `400`; a token without the claim gets `403`.
- The admin key has no token and supplies it like any other parameter (for testing). Any other API key - and any
  MCP client using one - gets `403`: it has no token to take the value from.
- It is left out of `/openapi.json`, `/catalog`, Postman exports and MCP tool schemas: callers never send it.

**Every query, not just this one: `require_claim_binding`.** The guarantee above holds for a query that binds the
user; a query granted to the same role without a `from_claim` parameter shows every user every row it returns. For a
role whose users are your customers, say so on the role, and the server holds every query to it:

~~~bash
curl -X PATCH http://127.0.0.1:5000/api/v1/roles/customers -H "X-API-Key: $TOKEN" \
  -H 'Content-Type: application/json' -d '{"require_claim_binding": true}'
~~~

- Its users run only saved queries with at least one `from_claim` parameter; another is `403
  claim_binding_required`, and is left out of their `/catalog`, `/openapi.json` and MCP tools.
- They reach queries by name or collection only - never a connection, so no ad-hoc SQL, `find()` or schema browsing.
  Such a role has `connections: []` (left out, that's what it means here; another value is refused).
- It's a role's alone: a key created from the role doesn't take it - a key has no token to bind. In a
  [configuration file](#configuration-as-code), `require_claim_binding: true` on the role.
- Default off: a role without it works as it always has, for staff tools that do read every row.

A JWT can't be revoked before it expires, so keep token lifetimes short (minutes, refreshed by your app) - as
identity providers do by default. Disabling a user's access at once means taking the query or the role away.

## Security headers

Every response sets these itself, so none depends on a reverse proxy to add them ([ADR 0010](adr/0010-tracing-and-security-headers.md)):

| Header | Value | On |
|---|---|---|
| `X-Content-Type-Options` | `nosniff` | every response |
| `Content-Security-Policy` | `default-src 'none'; frame-ancestors 'none'` | API responses (JSON, CSV, Parquet, ...): rendered by a browser, they run nothing and can't be framed. The Console and `/docs` have their own policy |
| `Referrer-Policy` | `no-referrer` (`same-origin` on the Console and `/docs`) | every response |
| `Cache-Control` | `no-store`, unless the route says otherwise: `private, max-age=<cache_ttl>` for a cached saved query, `no-cache` for live events, the Console's assets their own | every response |
| `Strict-Transport-Security` | `max-age=<QUERYAPIGATE_HSTS_MAX_AGE>` | only when that is set, and only on a request that arrived over HTTPS - behind a proxy, as `QUERYAPIGATE_TRUST_PROXY` lets the server tell |

The MCP server and `queryapigate events` send the same, but HSTS. `Server` carries no version
(`QueryAPIGate` from `queryapigate serve`; gunicorn's is `gunicorn`; the MCP server sends none). `/docs` loads one
exact Swagger UI release, each file with its Subresource Integrity hash, and its CSP allows exactly those files and
its own script - a changed file on the CDN is refused by the browser, rather than run on the page where people type
their API key.

## Compression

A response of 1 KiB or more is gzipped for a client that sends `Accept-Encoding: gzip` - most HTTP clients do - and
says so with `Content-Encoding: gzip`. A page of JSON rows is about 8x smaller (150 KB in under a millisecond).

- **What:** pages in every text format (JSON, NDJSON, CSV, TSV, XML, YAML), streams - chunk by chunk, each sent as
  it's compressed, so rows still arrive as they're read - `/openapi.json`, the Management API, and the Console's files
  (compressed once, kept by their `ETag`). The data plane compresses the pages it serves on the same rules.
- **Not:** Parquet and XLSX (compressed already), a `HEAD`, a 204/206/304, `/auth/` - and a response carrying a secret
  shown once: a new key, an administrator's token, a CDC source's secret, the examples' keys. Compression beside text
  a caller chose is how BREACH reads a secret out of HTTPS.
- `Vary: Accept-Encoding` is on every response that could be compressed, so a cache between never hands a gzipped
  body to a client that didn't ask. `ETag`s are left as they are; `If-None-Match` and `If-Match` also take the weak
  `W/"..."` form a compressing proxy makes of them.
- `QUERYAPIGATE_COMPRESSION=off` turns it off - for a proxy in front that compresses already.

## Health and readiness

| Endpoint | Answers | For |
|---|---|---|
| `GET /health` | `200 {"status": "ok", "version", "time_zone", "utc_offset"}` whenever the process runs | liveness: restart the process when it stops answering |
| `GET /ready` | `200 {"status": "ready", "checks": {...}}`; `200 "degraded"` when Redis is down; `503 "not_ready"` when the metadata store doesn't answer | readiness: send traffic only while it answers 200 |

`/ready` checks the metadata store - every call reads a key or a query from it - and Redis, when
`QUERYAPIGATE_REDIS_URL` is set. Redis doesn't fail it: rate limits, quotas and concurrency fall back to counting per
instance and the cache to a miss, and taking every instance out at once when Redis goes down would make an outage of
a degraded service. It says which check failed, never why (an error can name a host): the log has that. Both need no
key and aren't rate limited; `/ready`'s answer is reused for a second, so probes cost the store at most a query a
second. The MCP server and `queryapigate events` answer both on their own ports. The Helm chart, the Kubernetes
manifest and the scale-out Caddyfile probe readiness on `/ready`. `/health` is answered by a request thread, so while slow
queries hold all of them it waits: the chart checks that the API server's port accepts a connection instead.

## Observability

Every response carries `X-Request-Id` (12 hex characters by default); log lines written while handling that request
carry the same ID and the name of the API key that made it (`admin` for `QUERYAPIGATE_API_KEY`, a scoped key's
own name, or `-` when no key is configured at all), so a request - and who made it - can be traced through
the logs even under concurrent traffic. A caller can supply its own ID by sending `X-Request-Id` - 1 to 64
characters of letters, digits, `.`, `_`, `:` and `-` (a UUID qualifies) - and that ID is then used everywhere
instead: the response header, the log lines and a saved query's run history, so a run can be tied to a trace in the
caller's own system. Anything else (too long, spaces, quotes, non-ASCII) is ignored rather than rejected, and the
response header shows the ID actually used. It is a correlation aid only - nothing authorises by it, and two
requests may share one if the caller sends the same value twice. Browsers can send and read it cross-origin
(`X-Request-Id` is in the CORS allowed and exposed headers). Plain text by default; `QUERYAPIGATE_JSON_LOGS=1` switches to one JSON
object per line (`time`, `level`, `logger`, `request_id`, `key`, `message`). In JSON mode, several log lines
also carry extra structured fields alongside `message` rather than only inside it - the per-query line
(`connection`, `dialect`, `limit`, `offset`, `timeout`, `sql_hash`), the streaming-start line (`connection`,
`dialect`, `sql_hash`), the slow-query warning (`connection`, `dialect`, `duration_ms`), and the per-request
access log line (`method`, `path`, `status`, `duration_ms`, and `serialization_ms` when the response went
through the paged JSON/CSV/TSV/XML/YAML/XLSX/Parquet formatter) - so a log aggregator can filter or aggregate on
those directly instead of parsing the message text. `sql_hash` is a full SHA-256 hex digest of the SQL
text, logged *alongside* the full text (never instead of it) - useful for spotting "did this same query run
elsewhere/before" without a log aggregator having to store or search the SQL itself.

A query that takes at least `QUERYAPIGATE_SLOW_QUERY_THRESHOLD` seconds (default 1; `0` disables it) is logged
as a `WARNING` with the connection, dialect and elapsed time.

A saved query's `execution_history` entries (see [Save a query](#save-a-query)) also carry `request_id`,
`key_name` and `serialization_ms`, so a slow or failed run visible in the admin UI's History tab can be
traced back to the exact structured log line (and caller) that produced it, and so response-formatting time
can be told apart from `duration_ms` (query execution time) - useful for XLSX or other large-page exports,
where encoding cost can rival query time but was previously invisible, folded into "whatever's left over"
between total request latency and query latency.

`GET /metrics` serves [Prometheus text exposition format](https://prometheus.io/docs/instrumenting/exposition_formats/).
It needs no API key. With `QUERYAPIGATE_METRICS_TOKEN` set, a scraper sends `Authorization: Bearer <the token>`;
without one, a server that needs a credential answers only a client on its own machine (a loopback address - before
1.0, anyone who could reach it), and an administrator who may observe reads it from anywhere.
It's open to whoever can reach it unless **`QUERYAPIGATE_METRICS_TOKEN`** is set (at least 16 characters): then it
answers `401` to anyone but a scraper sending `Authorization: Bearer <the token>` and an administrator whose role may
observe - the Console's Metrics screen. Set it wherever the server is reachable from outside: the labels name your API
keys, queries and connections. The Helm chart sets one (`metricsAuth`). Administrators are counted under one `admin`
label, and signed-in users under one `jwt`, so no person's name is a label.

- `process_start_time_seconds` - when this process started, in seconds since the Unix epoch: the name Prometheus
  dashboards expect, so `time() - process_start_time_seconds` is its uptime.
- `queryapigate_requests_total` - HTTP requests by method, endpoint, status and the calling key's name.
  `queryapigate_request_duration_seconds` - the same latency, by method and endpoint only (not by key, to keep
  the bucketed output from growing with the number of keys).
- `queryapigate_queries_total` - SQL queries by connection, dialect, status (`success`/`error`) and the calling
  key's name. `queryapigate_query_duration_seconds` - the same latency, by connection and dialect only.
- `queryapigate_saved_query_calls_total` - calls of a saved query by query, HTTP status and what its response cache
  did: through `/q/<name>`, answered by the server or a data plane, and as an MCP tool. `cache` is `hit` (answered
  from the cache, the database not asked), `miss` (the database asked and the answer kept) or `none` (not cached -
  an MCP tool call is never cached). A call counts once the query is found, so a name a caller makes up never becomes
  a label; one refused before that (no key, the client's or key's rate limit) counts only in
  `queryapigate_requests_total`. One series per saved query, status and cache result. The Console's Home and a
  query's Flow Diagram tab draw their traffic and cache hit rates from it.
- `queryapigate_rows_returned_total` - total rows actually returned, by connection, dialect and the calling
  key's name: the trimmed page for a paged query, or however many rows made it out of a streaming export
  before it finished or failed partway through (a partial count on failure is still counted - that data
  already left the server).
- `queryapigate_active_queries` - a gauge of SQL queries currently executing right now, paged or mid-stream. For
  a streaming export this stays incremented for as long as the client keeps reading, not just for the
  initial query dispatch, since the underlying connection stays checked out the whole time.
- `queryapigate_serialization_duration_seconds` - response body serialization latency (JSON/CSV/TSV/XML/YAML/
  XLSX encoding), by output format, for paged responses only - streaming formats row by row as it goes, so
  there's no equivalent single span to measure there.
- `queryapigate_pool_idle_connections` - idle pooled database connections currently held.
- `queryapigate_rate_limit_rejections_total` - requests rejected by the rate limiter.
- `queryapigate_rate_limit_fallbacks_total` - rate-limit checks counted in this process instead of Redis, because
  Redis failed (see [Rate limiting and CORS](#rate-limiting-and-cors)).
- `queryapigate_cache_hits_total` / `queryapigate_cache_misses_total` - responses served from, or missed in,
  the `cache_ttl` response cache (in-process by default, Redis-backed when `QUERYAPIGATE_REDIS_URL` is set -
  see `/api/v1/settings`). Counted from the same `X-Cache: HIT`/`MISS` header a cacheable response already carries.
- `queryapigate_cache_entries` - responses currently held in the response cache.

Metrics are kept in memory for this one process - the standard Prometheus model: with several instances, scrape each
one and aggregate in queries (the bundled dashboard sums them). That's also why the image runs one gunicorn worker per
container: a scraper reaching a container with several workers would get one of them at random. Scale out with more
containers ([Scaling out](DEPLOYMENT.md#scaling-out)).

### Seeing it: a built-in view, or a real dashboard

The admin UI's **Metrics** tab reads `/metrics` itself and renders it as stat tiles, a couple of bar charts
(requests by status, queries by connection) and a per-connection table (queries, errors, average latency,
rows) - a zero-setup live view for a deployment with no Prometheus/Grafana stack in front of it at all.
It's deliberately a *snapshot*, not a dashboard: the numbers are this process's own totals since it started,
with no history and no trends, the same limits [above](#observability) already describe. It reads `/metrics` as
the administrator signed in to the Console, so it works with `QUERYAPIGATE_METRICS_TOKEN` set too; reading it again
just re-fetches the current numbers - there's no polling or auto-refresh.

For real history, trends and alerting, scrape `/metrics` with Prometheus and import
[`documentation/grafana-dashboard.json`](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/grafana-dashboard.json)
into Grafana (*Dashboards → New → Import*, then upload the file or paste its contents) - it builds on exactly
the metric names listed above, with panels for request/query rate and latency (p50/p95/p99), error rate,
rows returned, active queries, pool occupancy and rate-limit rejections. Each QueryAPIGate process needs its own
scrape target, and the dashboard sums across them.

## Semantic search

> **Experimental** - the embeddings-endpoint settings and the `embed` parameter rule may change as they meet
> more vector stores. Postgres/`pgvector` only for now, and off unless `QUERYAPIGATE_EMBEDDING_URL` is set
> ([what experimental means](../CHANGELOG.md#versioning-and-compatibility), ADR 0025).

A saved query can take **text from the caller and search by meaning**, not just by exact match. Mark a text
parameter `"embed": true`: the caller passes words, and the server turns them into a vector (an *embedding*)
and binds that vector, so the query's SQL can rank rows by [`pgvector`](https://github.com/pgvector/pgvector)
similarity. The embedding is computed on the server, so a caller - or an AI agent - only ever supplies text; it
never sees or chooses the vector, exactly as a [`from_claim`](#signed-in-users-jwt) value is the server's to set.

```json
{"name": "find_articles", "description": "Articles about what you describe", "connection_name": "docs_pg",
 "sql": "SELECT id, title FROM article ORDER BY embedding <=> CAST(:q AS vector) LIMIT :k",
 "parameters": {"q": {"type": "str", "embed": true, "description": "What to search for, in your own words",
                      "example": "comfortable running shoes"},
                "k": {"type": "int", "default": 5, "max": 50}}}
```

Turn it on with an OpenAI-compatible embeddings endpoint:

| Setting | Meaning |
|---|---|
| `QUERYAPIGATE_EMBEDDING_URL` | The embeddings endpoint - OpenAI's (`https://api.openai.com/v1/embeddings`), Azure OpenAI's, or a local Ollama's (`http://localhost:11434/v1/embeddings`). |
| `QUERYAPIGATE_EMBEDDING_MODEL` | The model name, e.g. `text-embedding-3-small` or (Ollama) `nomic-embed-text`. |
| `QUERYAPIGATE_EMBEDDING_API_KEY` | A bearer token for the endpoint, if it needs one. Omit for a local Ollama. |

The same governance applies to a semantic query as any other: column [masking](#column-masking), row-level
[`from_claim`](#signed-in-users-jwt) filtering, rate limits and the audit log all still hold - so an agent can
search your data by meaning while still seeing only what it's allowed to. A query with an `embed` parameter is
refused with `embedding_unavailable` when no endpoint is configured, and with `unsupported_operation` on a
non-Postgres connection - never run with the raw text bound where a vector belongs.

## Tracing (OpenTelemetry)

> **Stable** since 0.50, under the compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)),
> new in 0.23 ([ADR 0010](adr/0010-tracing-and-security-headers.md)). Spans, attributes and resource attributes may
> still be added - a backend ignores what it doesn't know; the span names, the attributes below and what never goes
> into a span stay as they are. Two exceptions follow OpenTelemetry until it marks them stable, each change noted in
> the changelog: `db.response.returned_rows` and `db.response.affected_rows`, and the MCP span (its name and its
> `gen_ai.*` attributes). Limits: with an OTLP endpoint set, the [Rust data plane](DEPLOYMENT.md) forwards every call
> to Python, so a traced `/q/` call doesn't get the data plane's speed; a streamed result's database span ends at
> its first row; spans are exported over OTLP/HTTP only (not gRPC); a collector that's down costs spans, not requests.

Spans to your tracing backend (Jaeger, Tempo, Honeycomb, Datadog...) through OTLP, so the time between your app and
its database shows where it went - authentication, the query, serialising the result. Install the extra and set an
endpoint, the standard way:

~~~bash
pip install "queryapigate[otel]"
OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318 queryapigate serve
~~~

Every other OpenTelemetry variable works as for any service: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`,
`OTEL_SERVICE_NAME` (default `queryapigate`), `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_TRACES_SAMPLER`, the exporter's
`..._HEADERS` and `..._TIMEOUT`, `OTEL_SDK_DISABLED`. An endpoint set without the extra stops the server, saying what
to install. Spans are exported in the background: a collector that's down costs spans, never a slow request. Each
process - `serve`, `mcp`, `events`, an export - is its own `service.instance.id`, the id the Instances screen shows.

| Span | Kind | What it records |
|---|---|---|
| `GET /q/<name>` - the route rule | server | `http.request.method`, `http.route`, `http.response.status_code`, `url.scheme`, `client.address`, `queryapigate.request_id`, `queryapigate.caller`; `error.type` (the error `code`) on a 4xx or 5xx |
| `query <name>` | internal | `queryapigate.query`, `.version`, `.connection`, `.rows`, `.masked`, `.cache` (`hit`, `miss`); `.agent_write` for an agent's write |
| `SELECT sales` - the statement's kind and its target, as [OpenTelemetry's database conventions](https://opentelemetry.io/docs/specs/semconv/database/database-spans/) name it: the collection (`find orders`), else the database, else the server (`SELECT db.internal:5432`); just `SELECT` for a SQLite or DuckDB file | client | `db.system.name`, `db.operation.name`, `db.collection.name` (MongoDB), `db.namespace` (a network database's name), `server.address`, `server.port`, `queryapigate.connection`, `db.response.returned_rows` or `db.response.affected_rows` |
| `serialize <format>` | internal | `queryapigate.format`, `queryapigate.bytes` |
| `tools/call <tool>` (MCP) | server | `gen_ai.tool.name`, `queryapigate.caller`; `error.type` when the tool failed |
| `GET /events` | server | opening a live stream - one span, not one per event |
| `export <name>` | internal | a saved export or `queryapigate export`: `queryapigate.rows`, `queryapigate.bytes` |

- **Never in a span:** parameter values, rows or anything from them, statement text, query strings, headers (keys,
  tokens, cookies), connection passwords, write requests' arguments - a test fails if any does. Spans go to a
  collector whose readers have no data access. Exceptions aren't recorded either, since a database's message can
  carry values: a failed span has `error.type`, the error's code or class.
- **A caller's `traceparent` is continued** on REST and MCP requests, so QueryAPIGate's spans sit inside the
  caller's trace; `queryapigate export` continues `TRACEPARENT` from its environment, for a scheduler that sets it.
  Whether a trace is kept follows `OTEL_TRACES_SAMPLER`: by default the caller's sampled flag decides - set
  `traceidratio` so callers don't.
- **The trace id goes where the request id goes:** `trace_id` in run history entries, in error bodies beside
  `request_id`, and in JSON log lines (with `span_id`).
- A streamed result's database span covers opening the stream, up to its first row, not the whole transfer.

## Live events (Server-Sent Events)

> **Stable** since 0.34, under the compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)),
> with the payload the event log brought in 0.33 ([ADR 0021](adr/0021-live-events-and-secrets-graduate.md)). Event
> types, payload fields, filters and settings may still be added - skip a type or field you don't know; ids, the
> fields below and what each filter means stay as they are. Limits: an event is kept for
> `QUERYAPIGATE_EVENTS_RETENTION_HOURS`, and a resume from further back starts at the oldest still kept; a run dropped
> under back-pressure, before it was written, is no event; a revoked key's or expired token's stream is closed within
> about a minute and a quarter, not at once; a key sees no event from before it was created; one key may hold as many
> of `queryapigate events`' streams as it likes, up to `QUERYAPIGATE_EVENTS_MAX_CONNECTIONS`; the main server's own
> `/events` has no ids or resume, and sees only its own process.

Every run - of a saved query, or of ad-hoc SQL - can be streamed to clients as it happens: a mobile app showing a user
their own requests completing, a dashboard, the Console's Home. There are two ways to serve that stream, with the same
format:

| | `GET /events` on the main server | `queryapigate events` |
|---|---|---|
| For | the Console, a few clients | apps and phones - many clients |
| Open streams | `QUERYAPIGATE_EVENTS_MAX_STREAMS` (default 4) - each holds a request thread | thousands per process (`QUERYAPIGATE_EVENTS_MAX_CONNECTIONS`, default 10,000) |
| Sees runs from | this process only | every worker and instance sharing the store |
| Event ids and resume (`Last-Event-ID`) | no | yes, for `QUERYAPIGATE_EVENTS_RETENTION_HOURS` (default 24) |
| Delay | immediate | up to `QUERYAPIGATE_HISTORY_FLUSH_INTERVAL` (default 1 s), plus `QUERYAPIGATE_EVENTS_POLL_INTERVAL` on SQLite |

**Each key gets its own view, not a shared firehose.** Either way, a real API key is required (unless the server
runs with no keys at all - then only a local client is answered, and any other gets `403 open_access_remote`, as on
every route). The admin key sees every event; any other key sees only the runs made with that same
key since it was created - its own personal activity feed. (A deleted key's name can be given to a new key; the old
one's runs don't come with it.) A stream looks like this:

```
GET /events
X-API-Key: <a scoped key's own secret>

id: 4812
data: {"type": "query.run", "source": "rest", "occurred_at": "2026-10-13 12:00:00", "kind": "saved",
       "query": "monthly_revenue", "version": 3, "connection_name": "warehouse",
       "entry": {"executed_at": "2026-10-13 12:00:00", "status": "success", "rows": 42, "duration_ms": 118.4,
                 "key_name": "mobile-alice", "request_id": "a1b2c3d4e5f6", "transport": "rest"}}
```

| Field | |
|---|---|
| `type` | what happened: `query.run` for every run. More types will be added - ignore one you don't know |
| `source` | where it came from: for a run, the front door - `rest`, `mcp` or `export`; `null` for a run that names none |
| `occurred_at` | when, in the server's time zone, to the second |
| `kind`, `query`, `version` | `saved` with the query and version that ran, or `adhoc` with both `null` - the names [run history](#run-history) uses |
| `connection_name` | the connection it ran on |
| `entry` | the run's history entry. An [ad-hoc run](#ad-hoc-runs)'s carries its SQL as `QUERYAPIGATE_HISTORY_ADHOC_SQL` keeps it |

**Filters.** Ask for less with `?type=`, `?kind=` (`saved` or `adhoc`), `?query=`, `?connection=` and `?status=`
(`success` or `error`), on either endpoint. Each takes one value, and they combine: `/events?query=monthly_revenue&status=error`
is that query's failures. They narrow what the key may see, never widen it, and a resume applies them too. A `kind` or
`status` that can never match is refused with `400 invalid_filter`; a query or connection that doesn't exist yet
simply matches nothing.

**Event ids** are opaque integers that only increase, and are never handed out twice: store the last one and send it
back, but don't read anything else into it ([ADR 0002](adr/0002-event-ids.md)). Until 0.33 an id was a run's history
row id; the event log continued that sequence, so an id held across the upgrade still resumes.

A connection with nothing to say sends a `: keepalive` comment line every 15 seconds so a proxy or client library
doesn't time it out as idle - not an event, safe to ignore.

**Send the key in `X-API-Key` - or a signed-in user's token as `Authorization: Bearer` - never in the URL** (where
it would leak into access logs and browser history). `queryapigate events` closes a stream once its token expires
(checked every minute): reconnect with a fresh token and `Last-Event-ID`. A browser's `EventSource` can't set
request headers, so in a browser read the stream with `fetch()` and a streamed
response body; every mobile platform's own HTTP client can read a streamed response the same way.

### `queryapigate events`

A separate process, run beside `queryapigate serve` against the same `QUERYAPIGATE_HOME` or
`QUERYAPIGATE_DATABASE_URL`, serving `GET /events`, `GET /health` and `GET /metrics` on its own port:

~~~bash
queryapigate events --host 0.0.0.0 --port 5002
~~~

Put it behind the same reverse proxy as the main server, routing `/events` to it - see
[DEPLOYMENT.md](DEPLOYMENT.md#9-live-events-for-many-clients-optional) - so clients keep one base URL.

- **Every instance's runs.** Events come from the event log in the store, not from one process's memory. Every run
  is written there in the same batch as its history row, and an event's `id:` is its id there. On PostgreSQL the
  server is notified the moment a batch is written; on SQLite it checks every `QUERYAPIGATE_EVENTS_POLL_INTERVAL`
  seconds (default 1). So delivery takes up to one `QUERYAPIGATE_HISTORY_FLUSH_INTERVAL` - lower that (e.g. `0.2`)
  for snappier events.
- **Resume.** Reconnect with a `Last-Event-ID` header (or `?last_event_id=` if the client can't set headers) and
  the stream first replays every event after that id that the key may see and asked for, then continues live, with
  nothing missed or repeated in between. `EventSource` sends the header by itself; with `fetch()`, remember the last
  `id:` you read and send it when you reconnect.
- **How far back.** The event log keeps each event for `QUERYAPIGATE_EVENTS_RETENTION_HOURS` (default 24), whatever
  run history keeps: `QUERYAPIGATE_HISTORY_SAMPLE_RATE`, `QUERYAPIGATE_HISTORY_LIMIT` and retention apply to history
  only. A client away for longer gets the stream from the oldest event still kept. One row per run: on SQLite under
  heavy traffic, a shorter window keeps the store small. Runs dropped under back-pressure (see
  [Run history](#run-history)) are lost to both.
- **Limits.** A stream whose key is revoked, deactivated or expires is closed within about a minute (at most 75
  seconds: the key is checked again every 60, at the stream's next write) - and so is an administrator's on
  `/w/<workspace>/events` once they're no longer a member of that workspace. A client that stops
  reading is disconnected once 1,000 events are waiting for it - it reconnects with `Last-Event-ID` and catches up.
  Beyond `QUERYAPIGATE_EVENTS_MAX_CONNECTIONS` open streams, new ones get `503` with `Retry-After`;
  `QUERYAPIGATE_RATE_LIMIT` applies to connection attempts; `QUERYAPIGATE_CORS_ORIGINS` and
  `QUERYAPIGATE_TRUST_PROXY` mean the same as on the main server.
- **Metrics.** `GET /metrics` (behind `QUERYAPIGATE_METRICS_TOKEN`, like the main server's) counts this process's
  open streams (`queryapigate_events_streams`), events delivered, replayed on a resume, and clients cut off for
  falling behind (`queryapigate_events_delivered_total`, `_replayed_total`, `_slow_disconnects_total`), and how long
  an event took from happening to delivery (`queryapigate_events_lag_seconds`, to the second).
- **Scale.** Measured on a 4-core machine shared with PostgreSQL and the load generator: 9,000 concurrent streams
  in one process (about 170 MB), every event reaching all 9,000 within 0.75 s of the request, with the main
  server's own latency unaffected.

### `GET /events` on the main server

Immediate and needs no extra process, but each open stream occupies one of the main server's request threads for
as long as it is open. So at most `QUERYAPIGATE_EVENTS_MAX_STREAMS` (default 4, of the Docker image's 8 threads)
are held at once; beyond that it answers `503` with `Retry-After`, rather than leave no threads for requests
(`0` turns it off). It only sees runs handled by its own process, and has no event ids or resume. A client that
disconnects frees its slot at the next keepalive, within 15 seconds.

## Live queries

> **Experimental** - new in this release ([ADR 0033](adr/0033-live-queries.md)): the `/live` route, its `result`
> events, the `table.changed` signal, the CDC sources API and the settings may change. Off unless
> `QUERYAPIGATE_LIVE_QUERIES` is on. Tested with Debezium on PostgreSQL, MySQL, MariaDB, MongoDB and SQL Server
> ([what experimental means](../CHANGELOG.md#versioning-and-compatibility)).

Live events say that *a query ran*. A live query sends a saved query's **result**, and sends it again whenever the
data behind it changes - including a change made straight in the database, not through QueryAPIGate. An app showing
a price, a job's status or an order subscribes to the query it already calls, and its screen stays current without
polling.

```
GET :5002/live/film_lookup?film_id=7
X-API-Key: <the app's key>

event: result
data: {"query": "film_lookup", "params": {"film_id": "7"}, "rows": [{"film_id": 7, "title": "CRIMSON CITADEL",
       "rating": "PG-13", "rental_rate": 0.99}], "truncated": false, "reason": "subscribe", "refreshed_at": "2026-11-11 05:34:39"}

event: result
data: {..., "rows": [{..., "rental_rate": 1.99}], "truncated": false, "reason": "change", "refreshed_at": "2026-11-11 05:34:43"}
```

- **Where:** `GET /live/<query>?<parameters>` on `queryapigate events` (and `/w/<workspace>/live/...`), with an
  `X-API-Key` or a bearer token, as `/events`. `format`, `page`, `page_size`, `stream`, `version` and
  `connection_name` aren't parameters here.
- **What it sends:** first the current result, as `GET /q/<query>?format=json` returns it, with `reason`
  `subscribe`. Then, each time a table the query reads changes, the query is run again and its result sent with
  `reason` `change` - only if it differs from the last one sent. There are no ids and no `Last-Event-ID`: a live
  query is a state, not a log, so a client that reconnects simply gets the current result first. One that falls
  behind gets the newest result, not every one in between. `: keepalive` comes every 15 seconds when it's quiet.
- **Who may subscribe:** exactly who may run the query. Every result is an ordinary run of the saved query as the
  subscriber - their grants, `from_claim`, masking, `max_rows` and `query_timeout`, and their usage quota, which
  counts every run. Each is in run history with transport `live`. A refusal is the status `GET /q/<query>` would
  answer, before any stream opens (`401`, `403`, `404`, `400` for a missing parameter). A saved query that writes
  is refused with `403 read_only`: re-running it would repeat the write. A stream re-checks its credential every
  minute, as `/events` does.
- **If a re-run fails:** `event: error` with the usual error body. A `401`, `403` or `404` also ends the stream; any
  other error keeps it, and the next change tries again.
- **How often:** one query with the same parameters, by the same caller, is one run however many streams share it.
  For a signed-in user, the same caller also means the same token claims (`exp`, `iat` and the like aside), so two
  tokens that bind different `from_claim` values never share a result.
  It runs again at most once per `QUERYAPIGATE_LIVE_MIN_INTERVAL` seconds (default 1), however many changes arrive:
  a 1,000-row `UPDATE` is one new result per stream.
- **Rate limits:** opening a stream, and each run of a group after a change, is a call against the caller's own
  `rate_limit` (a key's, or a signed-in user's role's), counted with their `GET /q/` calls - across instances when
  `QUERYAPIGATE_REDIS_URL` is set. Opening one over the limit answers `429 rate_limited` with `Retry-After`, before the
  stream opens. A run over the limit is **postponed, not dropped**: no error event; the query runs once the limit
  allows, with every change made meanwhile, and the stream gets that newest result. A run refused by `max_concurrent`
  waits the same way, a second or `QUERYAPIGATE_LIVE_MIN_INTERVAL`, whichever is longer.

**What tells it a table changed: signals.** A signal is a `table.changed` event in the event log - a connection and
the tables that changed there, never row data:

```json
{"type": "table.changed", "source": "cdc:rental", "occurred_at": "2026-11-11 05:39:02", "connection_name": "rental",
 "tables": ["public.film"]}
```

It names no key, so only the admin's `/events` shows it. Signals come from two places:

1. **QueryAPIGate's own writes**, with nothing to set up: a successful write through a saved query, ad-hoc SQL or an
   agent's approved write signals the tables the statement touches (`source` `write`).
2. **Debezium Server**, for changes made anywhere else (`source` `cdc:<source>`). Debezium reads the database's
   change log and posts each change to `POST /ingest/cdc/<source>` on the main server. QueryAPIGate keeps only the
   names of the tables they touched, and answers `204` once that's stored, so Debezium moves on only then.

A subscription listens for the tables its query reads, named as `allowed_tables` names them (`public.film`), and a
MongoDB query for its collection (`rental.film`, the connection's database and the collection). When they can't be
told - SQL on a `jdbc` or `h2` connection, or a `{name}` text placeholder - any signal on its connection re-runs it,
and the result is still sent only if it changed.

**Setting up Debezium: a CDC source.** Each Debezium Server is a CDC source: a name, the connection its changes
belong to, and the secret it signs its posts with. Make one on the Console's *CDC sources* screen, or:

```
POST /api/v1/cdc-sources
{"name": "rental", "connection": "rental", "server_name": "rental"}

201
{"name": "rental", "connection": "rental", "server_name": "rental", "ingest_path": "/ingest/cdc/rental",
 "secret": "whsec_...", "managed_by": null, "last_received_at": null, "previous_expires_at": null, ...}
```

- **The secret is generated** - `whsec_` and 32 random bytes, never chosen by the caller - and shown **only in that
  response**: give it to Debezium straight away. It is stored encrypted with `QUERYAPIGATE_ENCRYPTION_KEY` when that's
  set, as connection passwords are.
- **`server_name`**, optional, is Debezium's `topic.prefix`: a change from another server is refused.
- **`ingest_path`** is where Debezium posts: `/ingest/cdc/<name>`, or `/w/<workspace>/ingest/cdc/<name>` for a
  source in a workspace other than `default` (sources belong to a workspace, as connections do).
- **`last_received_at`** is when a verified post last arrived, heartbeats included, to the minute: `null` means
  Debezium has never reached it.
- **Rotating the secret:** `POST /api/v1/cdc-sources/<name>/rotate` returns a new one, shown once. The old one keeps
  working for `grace_minutes` (default 60, up to a week; `0` stops it at once, for a leaked one), so Debezium can be
  restarted with the new secret any time in between. `DELETE .../previous` stops the old one early.
- `GET`, `PATCH` (`connection`, `server_name`) and `DELETE` work as on the other resources, with `ETag` and
  `If-Match`. Reading needs `connections.read`; changing needs `connections.write`. Each change is audited, never
  with the secret. The API works with live queries off, so sources can be set up first.

Sources can also come from the environment, as before, for a deployment configured only that way:
`QUERYAPIGATE_CDC_SOURCES` is JSON, a secret setting (so `QUERYAPIGATE_CDC_SOURCES_FILE` works too), and its secrets
are `whsec_` and at least 24 random bytes in base64. Its sources are listed in the API and the Console read-only
(`"managed_by": "QUERYAPIGATE_CDC_SOURCES"`), keep `/ingest/cdc/<name>` whatever their `workspace`, and win over a
stored source of the same name - so the API refuses to make one they would hide.

```
QUERYAPIGATE_LIVE_QUERIES=1
QUERYAPIGATE_CDC_SOURCES={"rental": {"connection": "rental", "server_name": "rental", "secret": "whsec_..."}}
```

There, `workspace` names the source's workspace (`default` unless set). Debezium Server's side (PostgreSQL needs
`wal_level=logical`):

```properties
debezium.source.connector.class=io.debezium.connector.postgresql.PostgresConnector
debezium.source.plugin.name=pgoutput
debezium.source.topic.prefix=rental
debezium.source.table.include.list=public.film
debezium.source.snapshot.mode=no_data
debezium.sink.type=http
debezium.sink.http.url=http://queryapigate:5000/ingest/cdc/rental
debezium.sink.http.batch.enabled=true
debezium.sink.http.authentication.type=standard-webhooks
debezium.sink.http.authentication.webhook.secret=${WEBHOOK_SECRET}
```

The source lines differ for each database; the sink lines stay the same. What each one needs, as tested:

| Database | `connector.class` (under `debezium.source.`) | The database needs | A signal names |
|---|---|---|---|
| PostgreSQL | `io.debezium.connector.postgresql.PostgresConnector`, `plugin.name=pgoutput` | `wal_level=logical` | `schema.table` (`public.film`) |
| MySQL | `io.debezium.connector.mysql.MySqlConnector`, a unique `database.server.id` | the binary log in `ROW` format (MySQL 8's default) | `database.table` (`rental.film`) |
| MariaDB | `io.debezium.connector.mariadb.MariaDbConnector`, a unique `database.server.id` | `--log-bin --binlog-format=ROW` | `database.table` |
| MongoDB | `io.debezium.connector.mongodb.MongoDbConnector`, `mongodb.connection.string` | a replica set (a single member is enough) | `database.collection` |
| SQL Server | `io.debezium.connector.sqlserver.SqlServerConnector`, `database.names` | CDC on the database and each table (`sys.sp_cdc_enable_db`, `sys.sp_cdc_enable_table`) and the SQL Server Agent running | `schema.table` (`dbo.film`); the query's `jdbc` connection listens for any of them |

MySQL, MariaDB and SQL Server also need `schema.history.internal` (a file, for Debezium Server) to keep each table's
columns. Debezium Server reads `${VAR}` in its properties from the environment, so the database password and
`webhook.secret` needn't be written in the file.

Each request is checked with the [Standard Webhooks](https://www.standardwebhooks.com/) signature Debezium sends,
and a timestamp more than 5 minutes off is refused. No API key or token is accepted on this route, and a wrong
signature answers the same `404 cdc_source_not_found` as an unknown source. A body that isn't a change event, or comes
from another `server_name`, is `422 invalid_change`; a store that can't take the signal answers `503
store_unavailable` and Debezium retries. Snapshot rows (`op: r`), tombstones and heartbeats signal nothing - prefer
`snapshot.mode=no_data`. Keep `batch.enabled=true`: without it, a 1,000-row `UPDATE` is 1,000 requests.

**Metrics.** `GET /metrics` on `queryapigate events` adds `queryapigate_live_subscriptions`, `queryapigate_live_groups`
(distinct caller, query and parameters being kept fresh), and the counters `queryapigate_live_signals_total`,
`_reruns_total`, `_pushed_total`, `_unchanged_total` and `_postponed_total` (runs held back by a caller's rate limit or
`max_concurrent`, to run once it allows). Many unchanged re-runs for each push means many changes to
a table touch rows nobody is watching.

**The response cache.** Each signal also makes the [cached responses](#response-caching) of the tables it names a
miss, for `GET /q/` callers too - so a query can keep a long `cache_ttl` and still never serve a result older than
the last reported change.

**Limits, for now:** re-runs count against quotas but not rate limits (the subscription itself does);
`queryapigate events` runs the queries itself, so it needs the main server's database drivers and network access;
and on a `jdbc` or `h2` connection a change to any table re-runs every live query on it.

## Query steps

> **Experimental** ([ADR 0040](adr/0040-multi-query-transactions.md)): a version's steps, `returns`, `for_each` and
> dotted values, lists of objects, the `step_rows` error, a run's steps in history, the steps in a query flow, plan
> check or write request may change before it graduates. Not in Postman exports.

A saved query version can hold **steps** in place of one `sql`: up to 16 statements on its connection, run in order in
one transaction, and committed only if every step succeeds. Callers see one API, `POST /q/{name}`, as for any saved
query. A form that saves a record and the rows that point at it - a person and their contacts, an order and its
lines - is then atomic on PostgreSQL, MySQL, MariaDB, SQLite, DuckDB, H2 and other JDBC databases, written as plain
`INSERT`s.

~~~json
{
    "name": "register_person",
    "connection_name": "crm",
    "description": "Register a person and their contacts",
    "steps": [
        {"name": "person", "returns": "one",
         "sql": "INSERT INTO person (full_name, email) VALUES (:full_name, :email) RETURNING id"},
        {"name": "contacts", "for_each": "contacts", "as": "contact", "returns": "none",
         "sql": "INSERT INTO person_contact (person_id, kind, value) VALUES (:person.id, :contact.kind, :contact.value)"},
        {"name": "saved", "returns": "one",
         "sql": "SELECT p.id, p.full_name, COUNT(c.kind) AS contacts FROM person p LEFT JOIN person_contact c ON c.person_id = p.id WHERE p.id = :person.id GROUP BY p.id, p.full_name"}
    ],
    "parameters": {
        "full_name": {"type": "str", "required": true},
        "email": {"type": "str", "pattern": "[^@]+@[^@]+"},
        "contacts": {"type": "list", "min_items": 0, "max_items": 20,
                     "items": {"kind": {"type": "str", "enum": ["phone", "address"]},
                               "value": {"type": "str", "max_length": 200}}}
    },
    "publish": true
}
~~~

`POST /q/register_person` with `{"params": {"full_name": "Asha Rao", "email": "asha@example.com", "contacts": [{"kind":
"phone", "value": "+91 98450 00000"}]}}` answers with the `saved` step's row.

**A step** has a `name` (unique in the version) and one statement in `sql`, and may have:

| Field | What it does |
|---|---|
| `returns` | How many rows the step must give back: `one`, `many` (the default) or `none`. Another number rolls the call back with `409 step_rows`. A step whose row a later step uses is `one`. |
| `for_each`, `as` | Runs the step once per item of a list-of-objects parameter, in order; `as` names the item in the SQL (`for_each`'s name by default). No items, no runs. |
| `max_affected_rows` | The most rows the step may change; more, and the call is rolled back with `409 too_many_rows_affected`. |

The version's `result` names the step whose rows the call answers with - the last step by default.

**Values.** A step's SQL takes the call's parameters as `:full_name`, a column of an earlier `returns: one` step's row
as `:person.id`, and the current item's field as `:contact.kind`. All are bound by the driver, never written into the
SQL text. Each is checked when the version is saved: an earlier step must name the column in its `RETURNING` or
`SELECT` list (`RETURNING *` can't be used this way), and an item field must be in the list's `items`. Parameter names
can't start with `qag__`, which holds these values internally.

**A list of objects** is a `list` whose `items` are field rules, each with the rules a parameter has. Each item is
checked before anything runs: `contacts[1].kind must be one of: phone, address` is a `400`, and nothing is written.
`min_items` can be `0` for such a list. Only a step's `for_each` takes one; a plain saved query refuses it.

**The new id on MySQL.** MySQL has no `RETURNING` (MariaDB 10.5+, PostgreSQL, SQLite 3.35+ and DuckDB have), so the
id comes from a step of its own, on the same connection and in the same transaction:

~~~json
{"name": "insert_person", "sql": "INSERT INTO person (full_name, email) VALUES (:full_name, :email)", "returns": "none"},
{"name": "person", "sql": "SELECT LAST_INSERT_ID() AS id", "returns": "one"}
~~~

On SQLite before 3.35, `SELECT last_insert_rowid() AS id` does the same.

**The new id on H2 and other JDBC databases.** One statement can insert and give the id back as rows - read when the
version is saved, as `RETURNING` is:

| Database | The step that inserts the person and gives `person.id` |
|---|---|
| H2, DB2 | `SELECT id FROM FINAL TABLE (INSERT INTO person (full_name) VALUES (:full_name))` |
| SQL Server | `INSERT INTO person (full_name) OUTPUT INSERTED.id VALUES (:full_name)` |
| Oracle, or any with a sequence | a step `SELECT person_seq.NEXTVAL AS id FROM dual`, then the insert with `:person.id` |

Each is checked as the insert it is: a caller without writes is refused it. H2, Oracle and DB2 give an unquoted
column's name in capitals (`ID`); `:person.id` finds it all the same.

**What a call does, and what it answers:**

| What failed | Answer |
|---|---|
| a parameter or an item breaks a rule | `400`, before anything runs |
| the caller may not write, or a step touches a table or a write the caller's grant doesn't allow | `403`, with `step`, before anything runs |
| the database refuses a step (a constraint, a foreign key) | `500 query_failed`, with `step` - and `item`, when its items ran one by one |
| a step gave back the wrong number of rows | `409 step_rows`, with `step` |
| a step changed more rows than its `max_affected_rows` | `409 too_many_rows_affected`, with `step` |
| the time ran out | `504 query_timeout`: each statement is held to the time limit, and the call stops between steps once the limit has passed |

In every case nothing is changed.

- **Batched items.** A `for_each` step that is a plain `INSERT ... VALUES (...)`, with `returns: none`, sends its
  items as one multi-row `INSERT` - one round trip for all of them, which counts once the
  database is across a network. If it fails, the error names the step but not the item.
- **Checked as any saved query.** Each step is checked on each call against the server's write setting, the caller's
  write permission (a key's `allow_writes`, or a `queries` grant with `"allow_writes": true` for this query),
  `allowed_write_ops` and `allowed_tables`. Masking applies to the rows of the answer.
- **One call is one run:** one rate-limit count, one [`Idempotency-Key`](#retrying-a-write-idempotency-key) (the
  whole transaction runs once), one entry in run history listing each step's `name`, `rows` and `ms`, and a trace span
  per step. It can run as an [async job](#async-jobs), and live queries are told about each step's write.
- **Its own connection only:** `?connection_name=` naming another is refused (`connection_fixed`).
- **On H2 and JDBC connections** autocommit is off for the call's transaction. A generic `jdbc` connection sends a
  `for_each` step's items one by one - Oracle, say, has no multi-row `VALUES` - and, as for any of its statements,
  holds them to no time limit of its own: the call stops between steps once the limit has passed. Agents can't write
  through them over MCP (as for one statement), and their plans aren't checked; Query flow shows what each step writes,
  column by column, and the links between them, but not what a reading step does with its tables. Tested on H2, and on SQL Server 2022 through
  Microsoft's JDBC driver.
- **Isolation** is the database's default (READ COMMITTED on PostgreSQL, REPEATABLE READ on MySQL). On SQLite, a
  steps transaction checks foreign keys (`PRAGMA foreign_keys=ON`), which SQLite otherwise leaves off. MySQL enforces a
  foreign key written at table level, `FOREIGN KEY (person_id) REFERENCES person(id)`, and ignores one written inside a
  column's definition.
- **Not with** `cache_ttl` or `keyset`, and not streamed, paged by cursor, live or exported. A steps
  query needs its `connection_name` - not ClickHouse, Trino or MongoDB - and uses only bound `:name` values, not
  `{name}` text placeholders.
- **Typed result columns** are the result step's, described without running a step - a write's `RETURNING` as the
  `SELECT` it equals ([Typed result columns](#typed-result-columns)) - so `/openapi.json`, MCP's output schema and
  `/catalog` type a steps query's rows as any query's, and `column_types` fills what the describe left `unknown`.
- **Over MCP** a steps query is a tool, as any saved query is. One whose steps all read answers with its first page of
  rows. One with a step that writes runs only as an agent's write
  ([write tools](MCP.md#write-tools-agents-that-write-approved-by-a-person)): its author sets `agent_writes`, each
  step that writes must be an `INSERT`, `UPDATE` or `DELETE` and nothing else (an `INSERT` alone for `"insert"`), and
  the person approving sees every step, its SQL and the arguments. Each step that writes is held to its own
  `max_affected_rows` - when it has none, to 1 row, or to its list's `max_items` for a `for_each` step; a query-level
  `max_affected_rows` is refused. The write request has `steps` in place of `sql`, and `rows_affected` is every
  writing step's rows together.
- **Query flow** (`GET /api/v1/queries/{name}/versions/{version}/flow`) has each step's own flow under `steps` - with
  `writes`, `for_each`, `as`, `gives` (the columns it gives back) and `changes` (what goes into each column, the
  values named as written) - and `links`: each `:step.column` a later step
  takes. **Plan check** (`POST .../plan`) explains each step that reads as the call runs it, a value from an earlier
  step or an item bound to `'1'`; a step that writes isn't checked, and when every step writes it is `not_checked`.
- **The Console** edits steps in New API and New version (What it runs: One statement or Steps): a card per step, and
  under each the values it uses, linked to the earlier step or the list they come from. The SQL tab shows them
  read-only, the Query flow which value goes into which column of which table, step by step, the Query plan each step's
  check; the Run tab calls it with a JSON body (a list of objects as a JSON array), and Approvals shows a write
  request's steps.

A walkthrough: [Save a record and its children in one call](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/71-save-a-record-and-its-children-in-one-call.md).

## Async jobs

> **Experimental** - new in this release ([ADR 0035](adr/0035-async-jobs-and-webhooks.md)): `Prefer: respond-async`,
> the `/api/v1/jobs` routes, a job's fields, the `job.finished` event and the settings may change. Off unless
> `QUERYAPIGATE_JOBS` is on ([what experimental means](../CHANGELOG.md#versioning-and-compatibility)).

A query that takes minutes - a month-end report, a large aggregation on a warehouse - can still be an API. Send the
call with `Prefer: respond-async` (RFC 7240) and it isn't run in the request: it is answered `202 Accepted` with a
`Location` to poll, and run in the background.

```http
POST /q/month_end_report HTTP/1.1
Prefer: respond-async
X-API-Key: ...

{"params": {"month": "2026-11"}, "format": "csv"}
```

```http
HTTP/1.1 202 Accepted
Location: /api/v1/jobs/job_8f2c1a9e04b7d3e15c6a2b9f0d4e7a31
Preference-Applied: respond-async
Retry-After: 2

{"id": "job_8f2c1a9e04b7d3e15c6a2b9f0d4e7a31", "status": "queued", "query": "month_end_report", "kind": "saved", ...}
```

- **Where:** `/q/<name>` (GET or POST) and `/execute_sql`. A MongoDB saved query, an MCP tool call and a live query
  ignore the preference, as RFC 7240 allows, and so does a server with jobs off: the answer is the synchronous one,
  with no `Preference-Applied` - that's how a client tells.
- **Checked before the 202:** everything a synchronous call checks - the caller's grants and the query's reach, the
  parameters against their rules, the statement against `allowed_tables`, writes and `allowed_write_ops`, masking, the
  body's size, rate limits and the usage quota. A call that would be refused is refused the same way, at once. The
  job counts as a call when it's accepted; its rows count as they're produced.
- **The whole result:** a job runs the query as `?stream=true` does (`QUERYAPIGATE_STREAM_MAX_ROWS` caps it), in
  `json`, `ndjson`, `csv`, `tsv` or `parquet`. `page`, `page_size` and `cursor` are `400 invalid_paging`; another
  format is `400 invalid_format`.
- **Writes** may be jobs, under the same rules as the call; a write runs as the paged call does, in a page as large as
  the server allows. `Idempotency-Key` applies when it's sent: a retried submit gets the same job back
  (`Idempotent-Replayed: true`), for a read or a write.
- **At most `QUERYAPIGATE_JOB_MAX_QUEUED`** (default 10) jobs queued or running per caller: more is
  `429 too_many_jobs`.

**Running.** Each `queryapigate serve` process runs `QUERYAPIGATE_JOB_WORKERS` jobs at a time (default 2), on threads
of their own - never the request threads - oldest first, from a queue in the store that every instance shares. A job
runs as its caller **as they are when it starts**: a key revoked, deactivated or expired while it waited, an
administrator removed, a role deleted fails it with `unauthorized`. It runs through the same code as the call, so
masking, `max_concurrent`, the query's own limits, history (`transport: "job"`) and tracing apply.
`QUERYAPIGATE_JOB_TIMEOUT` (default an hour) is its time limit, in place of `QUERYAPIGATE_QUERY_TIMEOUT`; a key's own
`query_timeout`, and a `timeout` the call asked for, still bound it.

A job whose server process stopped while it ran is run again once, by any instance, once its lease lapses (a minute);
a second stop fails it with `job_interrupted`. A write is never run again: it may have committed, so it fails with
`job_interrupted` at once, saying so.

### The job resource

| Route | What |
|---|---|
| `GET /api/v1/jobs/{id}` | The job: `status` (`queued`, `running`, `succeeded`, `failed`, `cancelled`), its times, `rows`, and `result_url` once succeeded, or `error` (`{error, code}`) once failed. `Retry-After` while queued or running. Its caller also sees `request` - the query string and body it was sent with. |
| `GET /api/v1/jobs/{id}/result` | The result, as the call would have sent it (`Content-Type`, `Content-Disposition`, `X-Row-Count`). Sent gzipped as it's stored to a client that accepts gzip. `409 job_not_succeeded` before it has one; `410 job_result_expired` once it's gone. |
| `DELETE /api/v1/jobs/{id}` | Cancel. A queued job never runs (`200`, `cancelled`). A running one is stopped at its next row (`202`, `cancel_requested: true`), on whichever instance runs it - a statement that hasn't produced a row yet runs until it does or its time limit ends it. A write already committed stays committed. `409 job_finished` for a job that already ended. |
| `GET /api/v1/jobs` | The caller's jobs, newest first: `limit` (default 50, at most 200), `cursor` (the last page's `next_cursor`), `status`, `query`. |

- **A job is its caller's.** Another key or user gets `404 job_not_found` for it, as for one that never existed - and
  a new key given a deleted key's name doesn't get the old key's jobs. An administrator whose role has `jobs.read`
  (owners and admins) sees every job of the workspace in the list (`?mine=true` for their own) and by id, with its
  `caller` - never its `request` (parameter values can be personal data) or its result. With `jobs.cancel` they may
  cancel one, which is audited (`cancel_job`).
- **Results are kept** gzipped in the store for `QUERYAPIGATE_JOB_RETENTION_HOURS` (default 24), up to
  `QUERYAPIGATE_JOB_RESULT_MAX_BYTES` compressed (default 64 MiB). A larger result fails the job with
  `job_result_too_large`: deliver it with an [export](#exports-to-object-storage) instead. The job itself is kept a
  week.
- **IDs** are `job_` and 128 random bits.
- **`/metrics`** gains `queryapigate_jobs{status}` (queued and running, across instances),
  `queryapigate_jobs_oldest_queued_seconds` and `queryapigate_jobs_running_here`.

**Hearing it finished.** When a job ends, a `job.finished` event goes to the event log - `job`, `status`, `query`,
`version`, `connection_name`, `rows`, `result_url`, and `error` for a failed one; never rows. Its `status` filter is
`success` for a succeeded job and `error` for a failed or cancelled one. A key sees its own on
[`/events`](#live-events-server-sent-events) (`?type=job.finished`), so an app holding a stream hears its job is done,
and a [webhook](#webhooks) can POST it to a backend. The app then fetches `result_url` with its own credentials.

## Webhooks

> **Experimental** - new in this release ([ADR 0035](adr/0035-async-jobs-and-webhooks.md)): the `/api/v1/webhooks`
> routes, the event types and filters, the payload and the settings may change, and it has a security review to pass
> before it graduates. Off unless `QUERYAPIGATE_WEBHOOKS` is on - webhooks can be set up before, and wait
> ([what experimental means](../CHANGELOG.md#versioning-and-compatibility)).

A webhook is a subscription to a workspace's event log, delivered by POST - so a CRM, a ticketing system or a
serverless function hears of a run, a finished job, an agent's write waiting for approval or a live query's change
without holding a connection open.

```json
POST /api/v1/webhooks
{"name": "crm-sync", "url": "https://crm.example.com/hooks/queryapigate",
 "types": ["job.finished", "query.run"], "filters": {"query": "new_signups", "status": "success"}}
```

The answer holds `secret` - `whsec_` and 32 random bytes - shown this once: the receiver checks each POST's signature
with it. It's stored encrypted like a connection password (`queryapigate rekey` moves it to a new key).

| Field | What |
|---|---|
| `url` | `https://` only. `http://` only to `localhost`, with `QUERYAPIGATE_WEBHOOK_ALLOW_HTTP=1`, for development. No credentials in it. |
| `types` | Which events: `query.run` (a run, saved or ad-hoc), `job.finished` ([Async jobs](#async-jobs)), `write_request.created` (an agent's write waiting for approval, ADR 0008 - never its arguments), `live.changed` (a [live query](#live-queries)'s result changed - the query, never its rows). |
| `filters` | The event stream's: `query`, `connection`, `status` (`success` or `error`), `kind` (`saved` or `adhoc`). They narrow, never widen. |
| `as_key` | An API key's name: the webhook gets what that key sees on `/events` - its own runs and jobs. Without it, every event of the workspace. |
| `active` | `false` pauses it; switched back on, it resumes from where it stopped. |
| `description` | For people. |

**The request** follows the [Standard Webhooks](https://www.standardwebhooks.com) specification, so a receiver can
use its libraries: one event per POST, the body `{"id", "type", "occurred_at", "data"}` - `data` the event as the stream
sends it - with these headers:

- `webhook-id`: the event's id, the same on every retry - a receiver drops a repeat;
- `webhook-timestamp`: seconds since the epoch;
- `webhook-signature`: `v1,` and the base64 HMAC-SHA256 of `<webhook-id>.<webhook-timestamp>.<body>`, keyed by the
  secret's bytes (base64-decoded, without `whsec_`).

`POST /api/v1/webhooks/{name}/rotate` makes a new secret, shown once; the old one signs too for `grace_minutes`
(default a day, `0` stops it at once), each signature space-separated in `webhook-signature`, so the receiver can roll
over without refusing one. `DELETE .../previous` ends that early.

A [configuration file](#configuration-as-code) may give a webhook's `secret` as a `${VAR}` or a secret provider's
reference, so that the receiver and the server read the same secret. That is a server-wide role's to set, and to send
elsewhere - changing the URL of a webhook that has one - as a connection's password reference is
([workspaces](#workspaces)): the allow-lists are the whole server's. A role in a workspace rotates it to a secret of
the server's making.

**Delivery.** At least once, in event order, per webhook: each has a cursor - the last event acknowledged - and a
lease in the store, so one instance delivers it at a time. A `2xx` within 10 seconds acknowledges; anything else - a
status, a timeout, a refused connection, a redirect (never followed) - is retried after 10 s, 1 min, 10 min, 1 h, then
every 6 h. An event that is about to age out of the log (`QUERYAPIGATE_EVENTS_RETENTION_HOURS`) before it's delivered
is skipped and counted as **dropped** - on the webhook's `delivery.dropped`, and in `/metrics` - never silently. A
webhook that has acknowledged nothing for 24 hours is `failing`, and raises the `webhook_failing` alert. One request
at a time keeps the order: a receiver that takes 100 ms caps a webhook at about 10 events a second - for every run
of a busy server, the [run store](DEPLOYMENT.md#a-clickhouse-run-store) or `/events` is the tool.

`GET /api/v1/webhooks/{name}` shows how delivery stands: `delivery.last_event_id`, `delivered`, `dropped`,
`last_delivered_at`, `attempts`, `next_attempt_at`, `last_error` (a status, or why there was none in fixed words -
`connection refused`, `no answer within 10 s`, a TLS or SSRF refusal; never the response's body, and never an
exception's own text, which is in the server's log), `failing_since` and `failing`. `POST .../test` sends a
`webhook.test` event at once and answers with the status it got.

**Connecting.** A name that resolves to several addresses - `localhost` to `::1` and `127.0.0.1`, a receiver with IPv6
and IPv4 - is tried address by address, in the resolver's order, until one answers; each was checked first.

**Where a webhook may point.** It makes the server send requests to a URL an administrator chose, so:

- the host is resolved when each request is made, and every address it resolves to must be a public one - loopback,
  private (RFC 1918, RFC 4193), link-local (which includes the cloud metadata service at `169.254.169.254`), CGNAT,
  multicast and unspecified addresses are refused, unless the host is listed in `QUERYAPIGATE_WEBHOOK_ALLOWED_HOSTS`
  (comma-separated, for a receiver inside your network on purpose);
- the connection goes to the address checked, so the name can't be rebound between the check and the connect - TLS
  still checks the certificate against the name;
- no redirect is followed, and at most 4 KiB of the response is read, then discarded;
- with `HTTPS_PROXY` set, the request goes through the proxy (`CONNECT host:port`), after the same check - the proxy is
  then your egress control (`NO_PROXY` is honoured).

| Route | Capability |
|---|---|
| `GET /api/v1/webhooks`, `GET /api/v1/webhooks/{name}` | `webhooks.read` - owners, admins, developers |
| `POST /api/v1/webhooks`, `PATCH`/`DELETE /api/v1/webhooks/{name}`, `POST .../rotate`, `DELETE .../previous`, `POST .../test` | `webhooks.write` - owners and admins; audited |

A webhook belongs to one workspace and sees only its events. Configuration as code manages them as the `webhooks`
kind, and the Console's **Delivery -> Webhooks** screen lists them with their delivery, creates, tests, rotates and
removes them. **Delivery -> Jobs** lists the workspace's jobs for a role with `jobs.read`, and cancels one.

## Alerts

> **Stable** since 0.20, under the compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)). New kinds and fields may still be added - a
> client should show, or ignore, a `kind` it doesn't know; none is removed or renamed except through the deprecation
> process.

`GET /api/v1/alerts` (admin only) lists what needs attention now, most severe first. The Console shows the same
list on its Alerts screen, as a count on the bell in its header, and in the sentence under Home's title. Every alert is a live
condition, worked out afresh on each request - nothing is stored, and an alert disappears by itself once its cause
does (a key extended, a connection fixed, a query sped up).

~~~json
{"items": [{"id": "key_expiring:partner", "severity": "warning", "kind": "key_expiring",
            "title": "API key 'partner' expires in 3 days",
            "detail": "On 2026-10-07. Calls with it will be refused from then on - extend it, or give its callers a new key first.",
            "since": "2026-10-07", "target": {"type": "key", "name": "partner"}}],
 "checked_at": "2026-10-04 12:47:00"}
~~~

`id` (kind and subject) stays the same while the condition holds, so a client can remember which alerts it has
already reported or dismissed. `target` names what to fix: a `key`, `query`, `connection`, `export`, `webhook`,
`agent`, the `approvals` waiting, the `audit` log, or a `settings` section.

| Kind | Severity | When |
|------|----------|------|
| `open_server` | critical | No API key is configured: anyone can use and change the server |
| `connection_failing` | critical | A connection's last 3 runs in 24 hours all failed for a connection reason (`connection_failed`, `driver_missing`, ...), not bad SQL |
| `key_expired` | warning | An active key's `expires_at` has passed |
| `key_expiring` | warning | An active key expires within 7 days |
| `query_errors` | warning | At least `QUERYAPIGATE_ALERT_ERROR_RATE`% (default 20) of a saved query's last 50 runs in 7 days failed, with 10 runs or more |
| `query_timeouts` | warning | A saved query timed out (`query_timeout`) in the last 24 hours |
| `query_slow` | warning | A saved query's median successful run (of its last 50 in 7 days, 5 or more) is over `QUERYAPIGATE_SLOW_QUERY_THRESHOLD` - typically slow, not slow once |
| `key_rate_limited` | warning | A key's own `rate_limit` refused it 10 times or more in the last hour |
| `client_rate_limited` | warning | `QUERYAPIGATE_RATE_LIMIT` refused one client address 10 times or more in the last hour |
| `query_limited` | warning | A saved query's own `rate_limit` or `max_concurrent` refused 10 calls or more in the last hour |
| `query_share` | warning | A slow saved query was refused 10 calls or more in the last hour for holding its share of a server process's threads (`QUERYAPIGATE_QUERY_SHARE`, `503 query_share`) |
| `history_failed`, `history_dropped` | warning | Runs could not be recorded, or were dropped because the store could not keep up |
| `instances_not_shared` | warning | Several processes share this store, and some of them without Redis - their rate limits and cache are per process |
| `instances_cache_differs` | warning | Processes sharing this store point at different cache servers (`QUERYAPIGATE_REDIS_URL`) - their rate limits and cache are kept apart |
| `instances_versions_differ` | warning | Processes sharing this store run different versions - expected only during a rolling upgrade |
| `break_glass_used` | warning | The shared `QUERYAPIGATE_API_KEY` was used in the last 24 hours although named owners exist |
| `export_failing` | warning | An export's newest run failed - nothing new reaches its destination until one succeeds |
| `rate_limits_not_shared` | warning | Redis failed a rate-limit check in the last ten minutes, so this process is counting limits on its own |
| `key_unused` | info | An active key unused for `QUERYAPIGATE_ALERT_KEY_UNUSED_DAYS` (default 90) |
| `encryption_key_rotation_incomplete` | warning, info | `QUERYAPIGATE_ENCRYPTION_KEY` lists several keys: passwords are still under an old one (warning - run `queryapigate rekey`), or none are and the old keys can be removed (info) |
| `audit_delivery_behind` | warning, critical | An audit log output to a SIEM is more than five minutes behind (critical while delivery is also failing); the entries wait, past the rolling cap |
| `secret_provider_failing` | critical | A secret provider - a file, Vault, AWS - has failed for five minutes in this instance; connections taking a secret from it work only while what it gave before is within its time |
| `audit_chain_broken` | critical | The audit log's hash chain doesn't verify: an entry was changed, removed, inserted or reordered (checked every 5 minutes) |
| `quota_nearly_used` | warning, critical | An API key has used 80% of a usage quota this period (warning), or all of it - its calls are refused until it resets (critical) |
| `writes_awaiting_approval` | warning | AI agents' writes are waiting for a person to approve them; each expires unapproved after `QUERYAPIGATE_WRITE_APPROVAL_MINUTES` |
| `sso_unreachable` | critical | Console sign-in through SSO is on, but the identity provider's metadata can't be fetched - nobody can sign in that way; open sessions keep working |
| `agent_unusual_volume` | warning | An AI agent read at least `QUERYAPIGATE_ALERT_AGENT_ROWS` rows over MCP in the last hour, and ten times its own average hour - see [Agent usage](#agent-usage) |
| `webhook_failing` | warning | A [webhook](#webhooks) has acknowledged nothing for 24 hours (experimental); it keeps retrying every 6 hours, and events that age out meanwhile are counted as dropped |

| Variable | Default | Effect |
|----------|---------|--------|
| `QUERYAPIGATE_ALERT_ERROR_RATE` | `20` | Percentage of a saved query's recent runs that may fail before `query_errors`. `0` turns it off. |
| `QUERYAPIGATE_ALERT_KEY_UNUSED_DAYS` | `90` | Days an active key may go unused before `key_unused`. `0` turns it off. |
| `QUERYAPIGATE_ALERT_AGENT_ROWS` | `10000` | Rows an agent may read over MCP in an hour before a sudden rise is `agent_unusual_volume`. `0` turns it off. |

The history checks read the newest 5,000 runs, so their cost doesn't grow with how much history is kept. Rate-limit
and history-write counts are this process's own, since it started (like `/metrics`): with several instances, each
reports its share. For production paging, alert on `/metrics` from Prometheus too - this list is for the people
running QueryAPIGate day to day, not a replacement for an on-call alerting system.

## Security posture

`GET /api/v1/security/posture` (`access.read`: owners, admins, auditors) answers what could be safer, check by check,
with what each found and what to change - and a score. It reads what the server holds - keys, roles, saved queries,
connections, administrators and settings - never a database, so it answers at once. In the Console: **Access →
Security posture**.

~~~json
{"score": 70, "grade": "C", "counts": {"fail": 6, "manual": 1, "pass": 9}, "checked_at": "2026-12-01 10:14:09",
 "checks": [{"id": "pii_masked", "title": "Personal data is masked", "severity": "high", "status": "fail",
             "summary": "6 columns that look like personal data - a name, an email, an address - leave saved queries unmasked.",
             "fix": "Add a masking rule (hash, mask or drop) on the query, or on every key and role that calls it - ...",
             "items": [{"name": "example_all_rentals", "type": "query", "note": "customer.first_name"}],
             "scope": "workspace"}]}
~~~

A check is `pass`, `fail` - with the objects it found (`items`) and the `fix` - or `manual`: something only its
operator can check. Each failure costs the score by its severity - critical 40, high 15, medium 7, low 3 - and the
grade follows: A from 90, B from 75, C from 60, D from 40, else F. Checks come failed first, most severe first.

| Check (`id`) | Severity | Fails when |
|---|---|---|
| `open_server` | critical | No credential is configured: local callers are an unrestricted administrator |
| `pii_masked` | high | A saved query returns a column that looks like personal data - a person's name, an email, a phone number, an address, a date of birth, a card or IBAN, a password - and neither its own masking rules nor every key and role in the workspace mask it. Found by the column's name, or by a description (the connection's or the query's) that says so; a `SELECT *` isn't seen into |
| `passwords_encrypted` | high | A connection keeps its password in the store as plain text (no `QUERYAPIGATE_ENCRYPTION_KEY`) |
| `narrow_writes` | high | With writes on, a key or role may write with neither `allowed_write_ops` nor `allowed_tables` |
| `shared_admin_key` | medium, low | `QUERYAPIGATE_API_KEY` is set beside named owners (medium), or everyone shares it (low) |
| `stale_admins` | medium | An active administrator hasn't been active in 90 days |
| `writes_unused` | medium | `QUERYAPIGATE_ALLOW_WRITES` is on, but no key, role or agent tool writes |
| `scoped_connections` | medium | A key or role reaches every connection (`"*"`) |
| `keys_used` | medium | An active key hasn't been used in `QUERYAPIGATE_ALERT_KEY_UNUSED_DAYS` (default 90) |
| `agent_writes_approved` | medium | A saved query lets an agent insert without approval (`agent_writes: insert`) |
| `server_rate_limit` | low | There is no `QUERYAPIGATE_RATE_LIMIT`, so guessing keys isn't slowed |
| `mcp_oauth` | low | Saved queries are MCP tools, but agents can't sign in as their users (no OAuth for MCP) |
| `keys_expire` | low | An active key has no `expires_at` |
| `keys_expired` | low | An expired key is still marked active |
| `keys_pinned` | low | An active key has no `allowed_ips` |
| `read_only_accounts` | manual | Always: QueryAPIGate can't see what a database account may do - give each connection one that can only read what its queries need |

The checks on keys, roles, queries and connections read the workspace the request is in. The server's own -
`open_server`, `shared_admin_key`, `server_rate_limit`, `stale_admins`, `mcp_oauth`, `writes_unused`, marked
`"scope": "server"` - are shown to a server-wide role only, as alerts are.

## Agent usage

> **Stable** since 0.30, under the compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)). Fields per agent,
> and kinds of `refusals` and `writes`, may still be added - a client should ignore one it doesn't know. Limits: it
> holds what run history holds (below) - calls refused before they ran aren't in it, a sampled history is a sample, and
> one summary reads at most 100,000 runs.

What each AI agent did over MCP - for "what is this agent asking, and is it trying things it shouldn't?":

```bash
curl 'http://127.0.0.1:5000/api/v1/usage/agents?since=2026-10-10' -H "X-API-Key: $TOKEN"
```

```json
{"since": "2026-10-10", "until": "2026-10-11 10:42:07", "sample_rate": 1.0, "truncated": false, "items": [
  {"agent": "jwt:7222e50f-b640-4e00-ab30-da4c0c9c9261", "calls": 41, "rows": 1830, "errors": 3, "masked_calls": 12,
   "first_seen": "2026-10-10 09:12:44", "last_seen": "2026-10-11 10:40:03", "connections": ["examples"],
   "queries": {"example_top_films": 20}, "adhoc_calls": 21,
   "refusals": {"mask_unresolvable": 2, "table_not_allowed": 1},
   "top_statements": [{"sql": "SELECT first_name, email FROM customer LIMIT 2", "sql_sha256": null,
                       "count": 9, "rows": 18, "errors": 0}, ...]}]}
```

- An **agent** is a caller on the MCP server: an API key, or a signed-in user (`jwt:<sub>`). `since` (inclusive) and
  `until` (exclusive) take a date or a time, in the server's time; or `hours=6` for the last six hours. The default is
  the last 24 hours.
- **`refusals`** counts failures by [error code](#errors): `table_not_allowed`, `mask_unresolvable` or `read_only`
  are an agent trying what its grant doesn't allow. **`masked_calls`** are the calls masking changed.
- **`writes`** counts its write requests over MCP ([write tools](MCP.md#write-tools-agents-that-write-approved-by-a-person))
  by how they ended - pending, approved, done, failed, rejected, expired; an agent with requests and no runs is
  listed too.
- **`top_statements`** are its most frequent ad-hoc statements, whitespace aside - by text, or by `sql_sha256` when
  `QUERYAPIGATE_HISTORY_ADHOC_SQL` is `hash` (none with `none`).
- It's worked out from [run history](#run-history), so it holds what history holds: calls refused before they ran
  (no credential, a rate limit) are only in `/metrics`; with `QUERYAPIGATE_HISTORY_SAMPLE_RATE` below 1, successful
  runs are a sample (`sample_rate` says so; failures are always kept); and at most 100,000 runs are read for one
  summary (`truncated`).
- **`agent_unusual_volume`** ([Alerts](#alerts)) warns when an agent reads at least `QUERYAPIGATE_ALERT_AGENT_ROWS`
  (default 10,000) rows in an hour, and ten times its own average hour over the runs the alerts read.
- Who may: every administrator role (`observe`). In the Console: **Observability → Agents**.

## Instances

`GET /api/v1/instances` (admin only) lists the processes using this store now - every `queryapigate serve` worker,
`mcp` and `events` process seen in the last 90 seconds - and what looks wrong about them:

~~~json
{"items": [{"id": "3f9c2a1b7d4e-4242", "host": "api-1", "pid": 4242, "role": "serve", "version": "0.29.0",
            "shared_limits": true, "started_at": "2026-10-04 09:00:12", "last_seen": "2026-10-04 12:47:03",
            "this": true, "cache": {"url": "redis://cache.internal:6379/0", "server": "Valkey 8.1.12"}}],
 "problems": []}
~~~

Each process records itself at startup and refreshes `last_seen` as it serves requests (at most every 30 seconds), so
the health checks a deployment already runs keep an idle one listed. `cache` is the Redis-compatible server it keeps
its response cache and rate limits in, as it started: the URL with its password redacted, and what the server said it
is from `INFO` (`null` when it didn't answer). `cache` is `null` for a process caching in its own memory, and for one
started before 0.59, until it restarts. `problems` holds `instances_not_shared`, `instances_cache_differs` (the URLs
differ) and `instances_versions_differ`, the same as the alerts of those names; all three are also logged at
startup.

## Run history

Every saved-query run is recorded: when, against which connection, by which key, through which front door
(`transport`: `rest` or `mcp`), with what status, row count and duration. So is every [ad-hoc run](#ad-hoc-runs).
How that history is written and kept is configurable:

| Variable | Default | Effect |
|----------|---------|--------|
| `QUERYAPIGATE_HISTORY_LIMIT` | `50` | Runs kept per saved-query version, unless a retention period is set. |
| `QUERYAPIGATE_HISTORY_RETENTION_DAYS` | unset | Keep **every** run for this many days instead of a per-version count; a sweep every 10 minutes deletes older ones. Best with a [PostgreSQL metadata store](INSTALLATION_AND_SETUP.md#shared-metadata-store-postgresql). |
| `QUERYAPIGATE_HISTORY_SAMPLE_RATE` | `1` | Fraction of *successful* runs recorded, e.g. `0.1` for one in ten on a very busy query. Failed runs are always recorded. A run sampled out is still a [live event](#live-events-server-sent-events). |
| `QUERYAPIGATE_HISTORY_FLUSH_INTERVAL` | `1` | Seconds between batched history writes. `0` writes each run inside its own request. |
| `QUERYAPIGATE_HISTORY_ADHOC_LIMIT` | `1000` | Ad-hoc runs kept in all, newest first, unless a retention period is set. |
| `QUERYAPIGATE_HISTORY_ADHOC_SQL` | `text` | What an ad-hoc run's entry keeps of its SQL: `text` (the first 4,000 characters, with `sql_truncated` when cut), `hash` (`sql_sha256` only - which statements repeat, never their text) or `none`. SQL can embed literal values; choose `hash` or `none` if those may be sensitive. |

**Batched writes.** A request never waits on its history entry: the run is queued in memory and a background
thread writes everything queued in one transaction every `QUERYAPIGATE_HISTORY_FLUSH_INTERVAL` seconds. Reads in
the same process always include its own queued runs (they are written first), so a history read right after a run
shows it; another worker or instance sees it within one interval. A normal shutdown writes what is queued; a
process killed outright loses at most one interval's worth. If the store can't keep up, at most 10,000 runs are
queued per process and newer ones are dropped rather than slowing requests - counted in `/metrics` as
`queryapigate_history_runs_total{outcome="dropped"}`, alongside `recorded`, `sampled_out` and `failed`, with
`queryapigate_history_pending` for the current queue.

### Ad-hoc runs

`POST /execute_sql`, `POST /execute_mongo` (including streamed exports) and MCP's `execute_sql` tool are recorded
too: the questions agents and people ask with no saved query behind them are the ones most worth being able to
look back on. An ad-hoc entry has `"kind": "adhoc"`, `query` and `version` `null`, and:

- the caller (`key_name`), `transport`, `connection_name`, status, rows, duration, and for a failure its `error`
  and [`code`](#errors) - as for a saved run;
- the SQL, as `QUERYAPIGATE_HISTORY_ADHOC_SQL` says;
- `params`: the names of its bound parameters, **never their values**.

Ad-hoc runs are sampled like saved ones (`QUERYAPIGATE_HISTORY_SAMPLE_RATE`; failures always kept) and kept to
`QUERYAPIGATE_HISTORY_ADHOC_LIMIT` in all, or the retention period if one is set. `queryapigate export` records its
runs as saved-query runs by `key_name` `cli`.

~~~json
{"kind": "adhoc", "query": null, "version": null, "executed_at": "2026-10-04 09:12:40", "status": "success",
 "rows": 12, "duration_ms": 9, "key_name": "agent", "transport": "mcp", "connection_name": "warehouse",
 "sql": "SELECT region, SUM(total) FROM orders WHERE placed_at >= :since GROUP BY region", "params": ["since"],
 "request_id": "4be1f07c9d22"}
~~~

### `GET /api/v1/history`

Pages through every stored run, saved and ad-hoc, newest first - across a retention period, for example. Admin
only (it shows every key's activity). `GET /api/v1/queries/{name}/history` is the same for one query.

| Parameter | Meaning |
|-----------|---------|
| `kind` | `saved` or `adhoc`. Each item says which it is. |
| `query`, `version` | Only this saved query (and version). |
| `status` | `success` or `error`. |
| `key` | Only runs made with this API key (`admin` for the admin key). |
| `since`, `until` | RFC 3339 (`2026-11-22T06:33:10Z`, any offset), `YYYY-MM-DD HH:MM:SS` in the server's local time, or `YYYY-MM-DD`; `since` inclusive, `until` exclusive. |
| `limit` | Runs per page, 1-1000 (default 100). |
| `cursor` | The previous page's `next_cursor`. |

~~~bash
curl -H 'X-API-Key: admin-key' 'localhost:5000/api/v1/history?key=partner&status=error&since=2026-10-01'
~~~

~~~json
{"items": [{"query": "film_by_id", "version": 3, "executed_at": "2026-10-01 14:02:11", "status": "error",
              "error": "An error occurred while executing the SQL query", "key_name": "partner",
              "connection_name": "pg", "request_id": "9f2c41d07a1b"}],
 "next_cursor": "WyIyMDI2LTEwLTAxIDE0OjAyOjExIiwgNDgxMl0"}
~~~

`next_cursor` is `null` on the last page.

## Audit log

`GET /api/v1/audit` (admin only) is a durable record of administrative changes - distinct from
[Observability](#observability) above, which covers live request/query traffic, not configuration changes.
Every create, update or delete of an API key, role, connection or saved query appends one entry, newest
first (moving a query between [collections](#collections) is `move_query`, listing the keys that gained or lost
access; renaming one is `rename_collection`):

~~~json
{
  "items": [
    {"timestamp": "2026-09-24 10:03:11", "actor": "alice", "via": "token", "action": "update_key",
     "target": "acme-corp", "changes": {"allow_writes": {"from": false, "to": true}}},
    {"timestamp": "2026-09-24 10:01:47", "actor": "admin", "via": "break-glass", "action": "create_connection",
     "target": "reporting",
     "changes": {"db": "postgres", "host": "db.internal", "password": "********", "active": true}}
  ],
  "total": 2, "actions": ["create_connection", "update_key"], "retention": 500
}
~~~

`actor` is the administrator's name (`admin` for the shared key); `via` says how they authenticated - `token`
(their own admin token), `break-glass` (`QUERYAPIGATE_API_KEY`), `open` (no authentication configured), `cli` (a
command on the server) or `startup`. Entries written before 0.16 have no `via`. Administrators and their tokens are
audited too: `create_admin`, `update_admin`, `delete_admin`, `issue_admin_token`, `revoke_admin_token` - never a
token's secret.

An update's `changes` is a diff of only the fields that actually changed (`{"field": {"from": ..., "to":
...}}`); a create or delete records a full snapshot of the entry instead, since there's no prior or
remaining state to diff against. A connection's `password` is never included as a value in either form -
masked as `********` in a snapshot (the same mask `GET /api/v1/connections/{name}` already uses) and reported only
as the literal string `"changed"` in a diff, so the audit log itself never becomes a second place a real password
leaks from. An API key's entry never includes its secret or hash, the same fields `GET /api/v1/api-keys` already
omits. Capped at 500 most recent entries by default; older ones roll off, the same way a saved query's
`execution_history` is capped per version. Set `QUERYAPIGATE_AUDIT_LOG_LIMIT` to raise or lower that cap for a
busier server or a longer compliance-driven retention window - validated at startup, so a malformed value
fails loudly rather than silently keeping the default. Unlike the streaming row cap, this one is always a
positive count: each audit event trims the table back down to the cap in the same transaction as its own
insert, so letting it grow without bound would mean an ever-larger table and index, not just more disk.

For retention a cap can never satisfy - keeping every entry indefinitely rather than a rolling window of
however many - set `QUERYAPIGATE_AUDIT_LOG_EXPORT_FILE` to a path; every entry is also appended there, one JSON
object per line, and that file is never capped or rewritten. The two writes are independent, so a problem
with one (the export path's directory missing, say) never blocks the other.

### A tamper-evident chain

Since 0.25 ([ADR 0012](adr/0012-tamper-evident-audit-log-and-siem.md)) each entry is a link in a hash chain: `seq` (1,
2, 3 ... across every instance, with no gaps), the previous entry's `hash` as its `prev_hash`, and its own `hash` over
both and the entry. Change, remove, insert or reorder an entry, and every hash from there on stops matching.

- **Keyed, or not.** With `QUERYAPIGATE_AUDIT_KEY` set (32 characters or more, kept outside the store like
  `QUERYAPIGATE_ENCRYPTION_KEY`), each `hash` is `hmac-sha256:...`: someone who can write to the store but hasn't the key
  can't re-sign an edit. Without it, `sha256:...` - consistent, but anyone with the store can recompute every hash
  after an edit; Settings says which is in effect. Setting a key is recorded (`audit_key_set`), and from then on an
  unkeyed entry - or a chain re-written unkeyed from the start - is a break.
- **Rotating the key:** `QUERYAPIGATE_AUDIT_KEY=<new>,<old>` - the first signs, every one verifies; startup records
  `audit_key_rotated`. Keep the old key listed for as long as entries signed with it are kept.
- **The rolling cap still applies:** the chain's anchor remembers the newest entry trimmed, so the oldest kept must
  follow it - removing entries from the start isn't mistaken for a trim.
- **Checking it:** `queryapigate audit verify` (exit 0 intact, 1 broken, 2 can't be checked) or `GET /api/v1/audit/verify`, which name the
  first entry that doesn't verify; `queryapigate audit verify --file` checks a copy on its own - an export file, or
  what your SIEM received, as JSON lines or as the syslog lines a receiver writes - whose entries carry `seq`,
  `prev_hash` and `hash` too. Delivery to a SIEM is at least once, so its copy may hold an entry twice, or out of
  order after a retry: an exact repeat (the same `seq` and `hash`) is dropped and counted, and entries are checked in
  `seq` order; a repeat that differs is `conflicting_copies` - one of the two isn't what was written. Each server
  re-checks every 5 minutes: `audit_chain_broken` (critical).
- **What it can't show on its own:** the newest entries removed - the chain's end can't know what came after it - or a
  rewrite by someone holding both the store and the key. A copy outside the store, in your SIEM, is what shows those.
- **Upgrading to 0.25** chains the entries already stored, as they are, and records `audit_chain_started`: the chain
  proves nothing about them before that moment.

### Streaming the audit log to a SIEM

> **Stable** since 0.32, under the compatibility promise ([what that means](../CHANGELOG.md#versioning-and-compatibility)), tested on every push against rsyslog, syslog-ng and the OpenTelemetry Collector
> (ADR 0019). Outputs, structured-data parameters and record attributes may still be added; the message's MSGID,
> `[meta sequenceId]` and JSON body, and the attributes below, stay as they are. Limits: syslog over TCP has no
> acknowledgement - a receiver that dies without closing the connection can lose the batch sent into it (OTLP's is
> acknowledged); delivery is at least once; no UDP.

Every entry, as it's written, to your SIEM - Splunk, Microsoft Sentinel, Elastic, QRadar, or a log forwarder:

- **Syslog:** `QUERYAPIGATE_AUDIT_SYSLOG_URL=tls://siem.example.com:6514` (TLS, RFC 5425) or `tcp://host:514`; UDP is
  refused - it loses entries silently. RFC 5424 messages, octet-counted: facility 13 (log audit), the `action` as MSGID,
  `[meta sequenceId="<seq>"]`, and the entry as JSON with `seq`, `prev_hash` and `hash`. The server's certificate is
  checked against the system's CAs, or `QUERYAPIGATE_AUDIT_SYSLOG_CA`; `QUERYAPIGATE_AUDIT_SYSLOG_CERT` and `_KEY` give
  a client certificate, for mutual TLS. On Python 3.13 and later the check is strict (RFC 5280): a private CA's
  certificates need their Authority and Subject Key Identifiers - which `openssl` and every real CA add, but a
  hand-rolled script may not (*certificate verify failed: Missing Authority Key Identifier*).
- **OTLP logs:** `QUERYAPIGATE_AUDIT_OTLP=1` - OTLP/HTTP with JSON encoding to `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` (or
  `OTEL_EXPORTER_OTLP_ENDPOINT` + `/v1/logs`), with `OTEL_EXPORTER_OTLP[_LOGS]_HEADERS`. No extra package. Each entry a
  log record: the entry as its body, `queryapigate.audit.seq`, `.hash`, `.prev_hash`, `.action`, `.actor`, `.target`
  as attributes; `service.name` `queryapigate`, scope `queryapigate.audit`.

**Delivery survives the SIEM being down.** Each output's cursor - the last `seq` delivered - is in the store, and one
instance delivers at a time (whichever holds the output's lease; another takes over if it stops). While an output is
behind, the entries it hasn't had are kept past `QUERYAPIGATE_AUDIT_LOG_LIMIT` - up to ten times it. A new output
starts with every entry the store holds. **At least once:** a batch that failed partway is sent again, so the SIEM may
see an entry twice - drop the repeat by `seq` and `hash`. A batch counts as delivered once the OTLP endpoint answered
2xx, or syslog's connection took it; syslog over TCP has no acknowledgement, so a SIEM that dies without closing the
connection can lose the batch sent into it (one that closes it, or refuses the client certificate, is noticed before
anything is written). Where that matters, use OTLP, or a log forwarder next to QueryAPIGate.

`GET /api/v1/audit/delivery` shows each output: `delivered_seq`, `head_seq`, `behind`, `oldest_undelivered_at`,
`last_delivered_at`, `last_error` and the `instance` delivering it. The `audit_delivery_behind` alert says when an
output is more than five minutes behind (critical while it's also failing).

The admin UI's Audit Log tab filters this client-side over what it already fetched - an action dropdown
(populated from whatever actions actually appear) and a search box matching actor, target or timestamp -
and renders a snapshot's `changes` (a create/delete) with any unset field (`null`, `""`, `[]`) omitted rather
than always listing every field, so a key or connection with few grants set doesn't read as a long, mostly
empty list. A diff (an update) is unaffected by this - it never had unset fields in it to begin with, only
whatever actually changed.

## Rate limiting and CORS

Both are off unless the server enables them (`QUERYAPIGATE_RATE_LIMIT`, `QUERYAPIGATE_CORS_ORIGINS`).

- **Rate limit.** When enabled, every response carries `X-RateLimit-Limit` (the quota) and `X-RateLimit-Remaining`. A
  client over its limit receives **429** with a `Retry-After` header (seconds) and
  `{"error": "Rate limit exceeded", "code": "rate_limited", "retry_after": 12, "request_id": "..."}`. `/health` is never limited.
- **Per-key rate limit.** An API key can also carry its own `rate_limit` (same grammar, e.g. `"100/minute"` - see
  [Per-key rate limiting](#per-key-rate-limiting)), checked *in addition to* the server-wide limit above, never
  instead of it - a response carries both header pairs when both apply (`X-RateLimit-Limit`/`X-RateLimit-Remaining`
  for the server-wide one, `X-RateLimit-Key-Limit`/`X-RateLimit-Key-Remaining` for the key's own), and a rejection
  from the key's own limit reads `{"error": "Rate limit exceeded for this API key", ...}` - distinguishable from
  the server-wide rejection's plain `"Rate limit exceeded"`.
- **Shared across instances.** With `QUERYAPIGATE_REDIS_URL` set, both limits are counted in Redis - one budget per
  client address and per key across every instance and process. If Redis fails, each process counts on its own until
  it's reachable again (`queryapigate_rate_limit_fallbacks_total`, and the `rate_limits_not_shared` alert).
- **CORS.** For listed origins the server answers preflight (`OPTIONS`) requests and adds
  `Access-Control-Allow-Origin` to responses, exposing `X-Page`, `X-Page-Size`, `X-Has-More`, `X-RateLimit-*`
  (server-wide and per-key), `Retry-After`, `X-Request-Id`, `X-Cache`, `ETag`, `Deprecation` and `Link` to the page's
  JavaScript. Allowed methods are `GET, POST, PUT, PATCH, DELETE, OPTIONS`; allowed request headers are `Content-Type`,
  `X-API-Key`, `Authorization`, `X-Request-Id`, `Idempotency-Key`, `Prefer`, `If-Match` and `If-None-Match`. Credentials (cookies) are not used.

## Admin UI

The admin UI - the QueryAPIGate Console - is at `/console` ([ADR 0001](adr/0001-console-and-management-api.md)).
It covers the whole workflow: connections, the API Designer (a SQL editor with completion that knows your tables and
columns, a schema browser, Explain, parameterize, run and save), the API Repository (versions, drafts and publishing,
history, curl and CLI snippets, cache, metrics, who can reach each query), API keys and roles, the Access map, caching,
metrics, the audit log, settings and help.

It is a client of the [Management API](#management-api-v1) and the runtime routes only - it adds no server-side
logic of its own. Loading the page needs no API key; the requests it makes are gated exactly like any other client's,
so a scoped (non-admin) key sees "only the admin key" messages wherever it reaches past its grants. It shares its
API-key storage with `/docs` (the same browser-tab-only `sessionStorage` entry), so entering the key on one page covers
both. Interface preferences (theme, table density, default result format) are kept in the browser.

The Console is built with React and TypeScript and ships prebuilt in the wheel and the Docker image - running it needs
no Node.js. `/ui`, where an earlier, hand-written admin page used to be, redirects here.

## Interactive documentation

`/docs` (Swagger UI, backed by `/openapi.json`) documents the generic API and also lists **every saved query as its own
endpoint**, generated from its latest version: its parameters with types, defaults, ranges and descriptions, and
whether a connection must be named. The SQL text is never included.

The generic part is public. When the server sets `QUERYAPIGATE_API_KEY`, the saved-query part is only included for
requests that carry the key - paste it into the box at the top of `/docs` (kept in that browser tab only) or send
`X-API-Key` to `/openapi.json`.

Since `/openapi.json` is a standard OpenAPI 3.0 document, Postman and Insomnia can both import it directly by
URL (Postman: *Import → Link*) to get a ready-made collection of every endpoint, including saved queries once
you've supplied a key - no separate export step.

### The API catalogue

`GET /catalog` answers a different question than `/openapi.json`: not just *how* to call a saved query
(parameters, types, connection) but *under what terms* - whether its response can be cached, whether the
calling key specifically can write through it, and what rate limit governs the calling key itself. That
information already exists (`cache_ttl` on the saved query, a key's own `rate_limit`, per-query write
curation - see [Per-query write curation](#per-query-write-curation)) but was otherwise only visible on
admin-only screens a scoped key can never reach:

~~~json
{
  "queries": [
    {"name": "top_rented_films", "version": 1, "description": "Films ranked by number of rentals",
     "tags": ["reporting", "films"], "collection": "reporting", "connection_name": "rental_db",
     "parameters": {}, "cache_ttl": 60, "can_write": false}
  ],
  "caller": {
    "name": "acme-corp", "admin": false, "allow_writes": false, "allowed_write_ops": null,
    "allowed_tables": null, "rate_limit": "200/hour", "server_rate_limit": null
  }
}
~~~

`queries` is scoped exactly like `/openapi.json`'s saved-query list - a query this caller cannot reach
through `/q/<name>` is never listed here either, so the catalogue never shows a caller something it can't
actually use. `cache_ttl` is `null` when the query isn't cached; `can_write` reflects this specific caller
(a query with no per-query write curation for them still reads `false` even if their key has blanket
`allow_writes`, since blanket access is already visible on their own key). `caller.rate_limit` is this key's
own additional limit (`null` if it has none of its own); `caller.server_rate_limit` is `QUERYAPIGATE_RATE_LIMIT`,
checked in addition to it, never instead of it. Unlike `/openapi.json`, `/catalog` is never public - it
requires authentication like any other functional endpoint, since the whole point is answering "what can *I*
use," which needs a resolved caller to mean anything.

## Typed result columns

> **Experimental** (ADR 0034): the kinds, the `result_columns` and `column_types` fields, the describe route and
> command, and the row schemas may change before it graduates, ahead of 1.0.0-rc1.

A saved query's result columns and their types are known before it runs. When a version is saved, its statement is
**described**: run for no rows (`LIMIT 0` where the window is its own), with each parameter bound to its default, else
its example, else `NULL`, and the driver's column description read. Each column gets a **kind** - the shape of its
value on the wire - and the database's own name for its type:

~~~json
"result_columns": {"source": "describe", "described_at": "2026-12-01 10:00:00", "error": null, "columns": [
  {"name": "id", "kind": "integer", "db_type": "int8", "nullable": true},
  {"name": "amount", "kind": "decimal", "db_type": "numeric(12,2)", "nullable": true},
  {"name": "tags", "kind": "array", "db_type": "text[]", "nullable": true, "items": "string"}]}
~~~

| Kind | Wire value (JSON) | JSON Schema | For example |
|---|---|---|---|
| `integer` | number | `integer`, `int64` | `int4`, `BIGINT`, MySQL `BOOLEAN` (a `TINYINT`), H2's `BOOLEAN` (JayDeBeApi gives 1 or 0), `UInt64` |
| `decimal` | number, its exact digits | `number` | `NUMERIC(p,s)`, `DECIMAL(p,s)` |
| `float` | number | `number`, `double` | `REAL`, `DOUBLE`, H2's `DECIMAL` (JayDeBeApi gives a float) |
| `boolean` | `true` / `false` | `boolean` | PostgreSQL and DuckDB `BOOLEAN`, ClickHouse `Bool` |
| `string` | text | `string` | `TEXT`, `VARCHAR`, `ENUM`, MySQL `JSON` (the connector gives its text) |
| `uuid` | text | `string`, `uuid` | `UUID` |
| `date` | `2026-12-01` | `string`, `date` | `DATE` |
| `timestamp` | `2026-12-01 10:00:00[.ffffff]` | `string`, a pattern | `TIMESTAMP`, `DATETIME` |
| `timestamptz` | `2026-12-01T10:00:00+05:30` | `string`, `date-time` | `TIMESTAMPTZ`, ClickHouse `DateTime('UTC')` |
| `time` | `10:00:00`, with an offset for `TIMETZ` | `string`, a pattern | `TIME` |
| `interval` | a duration's text | `string` | `INTERVAL`, MySQL `TIME` |
| `binary` | base64 | `string`, `byte` | `BYTEA`, `BLOB`, `VARBINARY` |
| `json` | an object as its JSON text, a scalar as itself | none | PostgreSQL `JSON`/`JSONB`, ClickHouse `Map` and `Tuple`, DuckDB `STRUCT` |
| `array` | the array as its JSON text, `"[1, 2]"` | `string` | `int[]`, `Array(String)`, DuckDB lists - `items` says of what |
| `unknown` | any | none | anything else |

A kind follows what the driver hands over, not the database's name alone: MySQL's `BOOLEAN` is a `TINYINT(1)`, so
`0`/`1`, an `integer`. A timestamp without a zone isn't RFC 3339 (a space, no offset), so it gets a pattern rather than
`date-time`. `NaN` and the infinities, which a `DECIMAL` or `FLOAT` can hold, are written as strings. An integer past
2^53 loses precision in JavaScript - `int64` tells a generator to use a big-integer type. `nullable` is `false` only
where the database says so (ClickHouse's non-`Nullable` types, JDBC's metadata).

**What can't be described.** A statement that writes is never run to describe it, nor is a MongoDB query (it has no
types), nor one with a `{name}` text placeholder that has neither a default nor an example. A describe that fails - the
database is down, the statement errors - never fails the save: `result_columns.error` says why. SQLite reports no
types: its statement becomes a temporary view, in an in-memory database that attaches the file read-only, and the
view's declared types are read - plain columns get theirs, a `CAST` does on newer SQLite (3.45 does, 3.34 doesn't), an
expression stays `unknown`, and SQLite doesn't enforce them unless the table is `STRICT`.

**A query with [steps](#query-steps)** answers with its result step's rows, so that step is what is described, its
dotted values (`:person.id`) bound to `NULL`. One that reads is described as it is. One that writes is never run:
what it gives back is described as the `SELECT` it equals - `INSERT ... RETURNING id, full_name` as
`SELECT id, full_name FROM <the table>`, as are SQL Server's `OUTPUT INSERTED.id` and H2's and DB2's
`SELECT id FROM FINAL TABLE (INSERT ...)`. A result step that writes and gives back nothing has no columns, and one
whose `RETURNING` reads another table (`UPDATE ... FROM`) isn't described. MySQL's `SELECT LAST_INSERT_ID() AS id` is
a read, described as it is.

**`column_types`** in a definition fills what a describe couldn't type - a MongoDB query's columns, an SQLite
expression's: `{"total": "decimal"}`. It may only fill `unknown`: one the database contradicts refuses the save, with
both kinds in the message. It's a promise the server doesn't check at run time.

**Kept fresh.** The types are kept per version, beside it, not in its definition (`query_result_columns`). A version
that has none - saved by configuration as code, which doesn't describe, or before this - is described at its first run,
once. `POST /api/v1/queries/{name}/versions/{n}/describe` (`queries.write`, audited as `describe_query`) describes one
again - after an `ALTER TABLE` behind a `SELECT *`, or a describe that failed; `queryapigate describe [NAME ...]
[--all]` does the same from the command line, the ones not described yet by default. The examples are described as
they load.

**Where they're served**, to each caller as they get them - their masking applied: a dropped column is left out, a
nulled one is always null, a hashed one is 16 hex characters, a masked one stays text if it was, else null.

- `/openapi.json`: each saved query's JSON rows are `#/components/schemas/<operationId>_row`, one property per column,
  every one `required`, each with `x-queryapigate-kind` and `x-queryapigate-db-type`. The row stays open (no
  `additionalProperties: false`), so a result that drifted is never rejected outright.
- MCP: each saved query tool's `outputSchema` types its rows (`"type": ["integer", "null"]`), its column
  descriptions alongside.
- `/catalog`: each query's `columns`, with their kinds.

**What a new version changes.** `POST /api/v1/queries/validate` - the editor's Validate - returns the definition's
`result_columns`, and, for a new version of an existing query, `changes` against its published version: a column
`removed`, its `kind` or `nullable` changed (each `breaking`), one `added`, or their `order` changed (which CSV, TSV
and XLSX read by position) - with the `callers` that ran the published version in the last 7 days when something
breaks. The Console asks before publishing a breaking change that has callers; the API reports and doesn't block. A
save's and a publish's audit entries record a breaking change.

**Exports keep their schema.** A Parquet page, a stream, a scheduled export and `queryapigate export` take each
column's type from the described result - an empty result, or a column of nulls, keeps its schema - for an engine that
enforces types (not SQLite or MongoDB, and not a type people declared). A kind with no fixed Parquet type (an interval,
JSON, an array, binary) and a column masking changed are left to the values, as before. A value that doesn't fit its
column's type fails the export (`result_shape_changed`): the query's result has changed shape since it was described.

## Query plan checks

> **Experimental**: new in 0.56 (a production test's slow queries); which plans are findings, their kinds and
> messages, and the sample values a check binds may change before it graduates.

A query that reads a big table whole is fast on a test database and slow in production. A lookup by a column with no
index, a filter that reads millions of rows, a join whose two sides differ in type, character set or collation (so its
index can't be looked up): each shows in the database's own `EXPLAIN` before anyone calls the query. A **plan check**
asks for that plan and says what in it reads or sorts a big table:

~~~bash
curl -X POST -H "X-API-Key: $KEY" "http://localhost:8000/api/v1/queries/orders_by_customer/versions/3/plan"
~~~

~~~json
{"query": "orders_by_customer", "version": 3, "dialect": "postgres", "checked_at": "2026-12-04 09:25:04",
 "rows": 10000, "values": {"customer": "x"}, "error": null, "plan": [{"Plan": {"Node Type": "Limit", "...": "..."}}],
 "findings": [{"kind": "full_scan", "table": "public.orders", "rows": 9900000,
               "message": "reads public.orders whole (about 9,900,000 rows), keeping rows where (orders.customer = 'x'::text) - an index on what it filters by would let it read only those"}]}
~~~

- **What's explained** is what a call sends: the saved SQL with a call's first page (`LIMIT 11`, or the window the
  query sets itself), each parameter bound to its default, else its example, else its first `enum` value, else a value
  of its type (`1`, `1.0`, `'x'`, `true`; a list gets one item) - never `NULL`, which a planner sees through. The
  values used are in `values`. Give a parameter an `example` close to what callers send for the plan they get.
- **Nothing is run.** `EXPLAIN` plans the statement and returns; it doesn't read the rows. It runs read-only, within
  the server's query timeout and at most 10 seconds.
- **A finding is a warning.** A check never stops a query being saved, published or called. It's the Console's
  **Check plan** under Query plan on a version's SQL tab, this route, or `queryapigate check-plans` for every
  published query at once (`--json` for a script, `--fail-on-findings` to make it a CI gate).
- **Publishing checks it too.** The answer that publishes a version - `POST /api/v1/queries` or `.../versions` with
  `"publish": true`, or `POST .../publish` - carries its check as `plan_check`, the same object, and the server logs a
  warning when it has findings. A collection import (`POST /api/v1/collections/import`, and `queryapigate collection
  import`) checks what it published, for 30 seconds at most: `plan_checks`, and `plan_checks_complete` false when time
  ran out. Nothing is stored, and only a statement that reads on PostgreSQL or MySQL is checked; a draft isn't, and
  neither is configuration as code, which a server applies at start. `QUERYAPIGATE_PLAN_CHECK_ON_PUBLISH=off` turns
  it off.
- **Big** is `rows` (default 10000, `?rows=` to change it): a table the planner thinks has at least that many rows.
  The planner's numbers are estimates from the table's statistics; a table never analyzed counts as big on PostgreSQL.

| `kind` | PostgreSQL | MySQL, MariaDB |
| --- | --- | --- |
| `full_scan` | A `Seq Scan` with a filter, or one a page can't stop early (under a sort, a join or an aggregate) | `type` `ALL` with `Using where`, in a join, or feeding a sort or a temporary table |
| `full_index_scan` | - | `type` `index` (every entry of an index) with a filter or in a join - often a join's two sides differing in type, character set or collation |
| `index_unused` | - | `possible_keys` names an index, and `key` is empty |
| `big_sort` | A `Sort` of at least `rows` rows | `Using filesort` on a big table |
| `temporary_table` | - | `Using temporary` on a big table |

A plain `SELECT * FROM big_table` isn't a finding: a call reads its first page and stops. The other connection types
answer with an `error` (`Plans are checked on PostgreSQL and MySQL connections, not sqlite`); a MongoDB query, one that
writes, or one with no connection is a `400 not_checked`. A plan the database can't make - a table that isn't there, a
syntax error - is the check's `error`, with the database's message, not an error response. The route needs
`queries.write`.

## Generated queries

> **Experimental**: new in 0.56 (a production test's 49 repository methods, written by hand); which queries a table
> gets, their names, and how columns and parameters are typed may change before it graduates.

Most of an application's data access is a table's list and its lookups by a key - a Spring Data repository's
`findAll`, `findById`, `findByOwnerId`. The table already says what they are: its columns, its primary key, its
indexes. **Generating** writes those queries from it, as a [configuration file](#configuration-as-code)'s `queries` -
nothing is saved until you choose:

~~~bash
queryapigate generate-queries shop orders customers --names camel --out generated.yaml
queryapigate config diff generated.yaml
queryapigate config apply generated.yaml
~~~

~~~bash
curl -X POST -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"tables": ["orders"], "names": "camel"}' http://localhost:8000/api/v1/connections/shop/generate-queries
~~~

~~~json
{"queries": [
  {"name": "orders_list", "connection_name": "shop", "description": "Every row of public.orders, a page at a time",
   "sql": "SELECT \"id\", \"customer_id\" AS \"customerId\", \"created_at\" AS \"createdAt\" FROM \"public\".\"orders\"",
   "keyset": ["\"id\""]},
  {"name": "orders_by_customer_id", "connection_name": "shop",
   "description": "The rows of public.orders by customer_id (index orders_customer_id_idx)",
   "sql": "SELECT ... FROM \"public\".\"orders\" WHERE \"customer_id\" = :customerId",
   "parameters": {"customerId": {"type": "int", "description": "public.orders.customer_id (integer)"}},
   "keyset": ["\"id\""]}],
 "notes": ["public.orders: no lookup by meta (index orders_meta_idx) - meta can't be a parameter (jsonb)"]}
~~~

For each table:

- **`<table>_list`** - every column named (never `*`: a column added later doesn't change the API), paged by a cursor
  on the primary key ([`keyset`](#cursor-pagination)), else on a unique index whose columns are never null. A table
  with neither pages by offset, in no fixed order, and a note says so.
- **`<table>_by_<columns>`** - one per index: the primary key, each unique index, then the others, each of the
  index's columns an equality parameter. A unique lookup returns one row; the others page by the primary key too. Only
  indexes make lookups, so each reads its index - a [plan check](#query-plan-checks) finds nothing to say. An index on
  an expression, a partial index, or one on a column that can't be a parameter (JSON, binary, an array) is left out,
  the last with a note.

Each parameter is typed from its column: an integer (`min: 0` when unsigned), a float, a boolean (PostgreSQL's
`boolean`, MySQL's `BIT(1)` and `TINYINT(1)`), text with its length as `max_length`, an enum column's values as
`enum`, and a decimal, date, timestamp or UUID as text with a `pattern` - a bad value is a 400, not a database error -
and an `example` a plan check can bind.

| Field | Default | What it does |
| --- | --- | --- |
| `tables` | - | 1 to 100 table names, on the connection |
| `names` | `column` | `camel`: each column under its camelCase name (`created_at AS "createdAt"`) and each parameter, as a JPA entity's JSON had them |
| `prefix` | - | Before each query's name: `asset_` gives `asset_orders_list` - for two databases with the same table names |
| `collection` | - | The collection the queries go in |
| `schema` | the connection's | The tables' schema (PostgreSQL) or database (MySQL) |

MySQL's `BIT(1)` and `TINYINT(1)` booleans are served as `1` and `0` - MySQL has no boolean type - and each such
column's description says so. PostgreSQL, MySQL, MariaDB and SQLite; another connection type is a `400
unsupported_operation`, a table that isn't there a `404 table_not_found`. The route needs `connections.read` - it
reads the catalogue, as the schema browser does; saving what it made needs `queries.write`. The Console's
**Connections** → **Generate** picks tables, shows the queries and saves the ones chosen as drafts, or downloads them
as a file. [How-to 69](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/69-move-a-spring-data-repository.md)
moves a repository end to end.

## Spring Data repositories, imported

> **Experimental**: new in 0.57 (the rest of a production test's repository methods - the ones a table's keys don't
> make); which methods are imported, the SQL a derived name or a JPQL query becomes, the names and types of its
> parameters, and the report may change before it graduates.

[Generated queries](#generated-queries) start from the table. A repository says more than its table: the `@Query`s
someone wrote, the `findBy...` names Spring Data turns into SQL, their order and their limits. **Importing** reads
those from the Java source - repository interfaces and the entity classes they name, with no Java toolchain and
nothing compiled - and writes each query method as a [configuration file](#configuration-as-code)'s `queries`.
Nothing is saved until you choose:

~~~bash
queryapigate import-spring-repository shop src/main/java/com/acme --names camel --out imported.yaml
queryapigate config diff imported.yaml
queryapigate config apply imported.yaml
~~~

The command line reads `.java` files and folders (every `.java` file under them); the route takes the files' text:

~~~bash
jq -n --rawfile repo AssetRepository.java --rawfile entity Asset.java \
  '{sources: [{name: "AssetRepository.java", text: $repo}, {name: "Asset.java", text: $entity}]}' |
curl -X POST -H "X-API-Key: $KEY" -H "Content-Type: application/json" -d @- \
  http://localhost:8000/api/v1/connections/shop/import-spring-repository
~~~

~~~json
{"queries": [
  {"name": "asset_findByOwnerIdAndStatus", "connection_name": "shop",
   "description": "Assets of one owner, by status. (AssetRepository.findByOwnerIdAndStatus)",
   "sql": "SELECT \"id\", \"asset_code\", ... FROM \"asset\" WHERE \"owner_id\" = :ownerId AND \"status\" = :status",
   "parameters": {"ownerId": {"type": "int", "description": "asset.owner_id (bigint)"},
                  "status": {"type": "str", "enum": ["ACTIVE", "RETIRED"], "max_length": 16,
                             "description": "asset.status (varchar(16))"}},
   "keyset": ["\"id\""]},
  {"name": "asset_codesOf", "connection_name": "shop", "description": "AssetRepository.codesOf",
   "sql": "SELECT a.id, a.asset_code FROM asset a WHERE a.owner_id = :ownerId",
   "parameters": {"ownerId": {"type": "int", "description": "asset.owner_id (bigint)"}}}],
 "methods": [
  {"repository": "AssetRepository", "method": "findByOwnerIdAndStatus",
   "signature": "List<Asset> findByOwnerIdAndStatus(Long ownerId, AssetStatus status)", "kind": "derived",
   "status": "imported", "query": "asset_findByOwnerIdAndStatus", "reason": null, "notes": [], "problems": []},
  {"repository": "AssetRepository", "method": "codesOf", "signature": "List<Object[]> codesOf(Long ownerId)",
   "kind": "native", "status": "imported", "query": "asset_codesOf", "reason": null, "notes": [], "problems": []},
  {"repository": "AssetRepository", "method": "softDelete", "signature": "int softDelete(Long id)", "kind": "jpql",
   "status": "skipped", "query": null, "reason": "it writes (@Modifying, INSERT/UPDATE/DELETE): ...",
   "notes": [], "problems": []}],
 "notes": ["The CRUD methods a repository inherits (findAll, findById, ...) are not imported: ..."]}
~~~

Every method of every repository (an interface extending `Repository`, `CrudRepository`, `JpaRepository` and their
kin, or one with `@RepositoryDefinition`) has an entry in `methods`: `imported` with the query it became, or `skipped`
with the `reason`. Its `kind` is `native`, `jpql`, `derived` or `other`. A query is named `<repository>_<method>` -
`AssetRepository.findByStatus` is `asset_findByStatus` - and its description is the method's Javadoc, if it has one,
and the method.

What is imported:

- **Native `@Query`s** (`nativeQuery = true`, or `@NativeQuery`), as written. `:name` and `?1` become parameters,
  named by `@Param` or the Java parameter, and typed from the Java type. When the query reads one table and compares a
  column with the marker (`owner_id = :ownerId`), the type comes from the column instead. `IN :ids` with a collection
  becomes a list parameter. A query given as a constant (`value = Queries.BY_OWNER`), joined with `+`, or written as a
  text block is read as Java would read it.
- **Derived queries** - `findBy`, `readBy`, `getBy`, `queryBy`, `searchBy`, `streamBy`, `countBy`, `existsBy` - with
  Spring Data JPA's keywords for a column: `Is`/`Equals`, `Not`, `LessThan`, `LessThanEqual`, `GreaterThan`,
  `GreaterThanEqual`, `Before`, `After`, `Between`, `In`, `NotIn`, `IsNull`, `IsNotNull`, `True`, `False`, `Like`,
  `NotLike`, `StartingWith`, `EndingWith`, `Containing`, `NotContaining`, `IgnoreCase` and `AllIgnoreCase`, `And`,
  `Or`, `OrderBy...Asc/Desc`, `First`/`Top<n>` and `Distinct`. As in Spring, the caller's value for `StartingWith`,
  `EndingWith` and `Containing` is text, never a pattern: `50%` finds `50%`, not everything starting with `50`.
- **JPQL `@Query`s** that read one entity's columns: `SELECT a FROM Asset a WHERE a.x = :x AND (a.y > ?2 OR a.z IS
  NULL) ORDER BY a.x DESC`, with `SELECT DISTINCT`, `SELECT COUNT(a)`, `SELECT a.x, a.y`, `LIKE`, `IN`, `BETWEEN`,
  `IS [NOT] NULL` and `TRUE`/`FALSE`.

The entity's table and columns come from its annotations - `@Entity(name)`, `@Table(name, schema)`, `@Column`,
`@Id`, `@EmbeddedId`, `@Embedded` and `@AttributeOverride`, a `@ManyToOne` or `@OneToOne`'s join column (so
`findByOwnerId` compares `owner_id`), `@Enumerated`, and the fields a `@MappedSuperclass` adds. A name with none is
Spring Boot's physical naming (`assetCode` is `asset_code`); `naming: "standard"` keeps names as written, for an
application that sets Hibernate's own strategy. An `@Enumerated(STRING)` parameter takes the enum's constants, an
`ORDINAL` one their numbers.

Rows come back as the entity's columns, named (never `*`), or a projection's: an interface of getters, a record, or a
class with one constructor. A method returning many entities with no order of its own and no `First`/`Top` pages by a
cursor on the `@Id` ([`keyset`](#cursor-pagination)). `countBy` returns one row, `count`; `existsBy` one row,
`exists`. A `Pageable` or `Sort` parameter is dropped: QueryAPIGate pages every call itself, and the order is the
method's - a caller can't choose another.

What is skipped, with its reason - none of it guessed at:

- Writes: `@Modifying`, a native or JPQL `INSERT`, `UPDATE` or `DELETE`, `deleteBy` and `removeBy`, and the CRUD
  writes. A saved query can write
  ([how-to 10](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/10-allow-a-saved-query-to-write-data.md)),
  but the importer makes only reads.
- Joins: a path through an association (`findByOwnerName`), a JPQL `JOIN`, a projection or return type that is
  another entity, `IsEmpty` on a collection.
- What runs as Java: SpEL (`#{...}`), a `default` or `static` method, a custom implementation's method, a dynamic
  projection (`Class<T>`), an open projection (`@Value`), a `@Procedure` call, a named query.
- JPQL beyond the subset: a function, a subquery, `GROUP BY`, `CASE`, `SELECT NEW`.
- What QueryAPIGate reads differently: a bare `?` (number it `?1` or name it `:name`) and `{name}` in a native query.
- The CRUD reads a repository inherits (`findAll`, `findById`): generate-queries makes those from the table's keys,
  and a note says so.

| Field | Default | What it does |
| --- | --- | --- |
| `sources` | - | 1 to 1000 `{"name", "text"}` objects: the repositories' and entities' Java source, each up to 2,000,000 characters |
| `names` | `column` | `camel`: each column under its field's name (`asset_code AS "assetCode"`), as the entity's JSON had it |
| `naming` | `spring` | `standard`: table and column names as written in the Java, not Spring Boot's `snake_case` |
| `prefix` | - | Before each query's name: `legacy_` gives `legacy_asset_findByStatus` |
| `collection` | - | The collection the queries go in |
| `schema` | the connection's, or `@Table(schema)` | The tables' schema (PostgreSQL) or database (MySQL) |
| `check` | `true` | `false`: don't look the tables up - types come from the Java alone |

With `check`, each query's tables and columns are looked up in the connection's catalogue - read as the schema browser
reads it; the imported SQL is never run - and a parameter compared with a column takes the column's type, its length
as `max_length`, and an `ENUM` column's values. A table or column that isn't there is a `problem` on the method; the
query is still made, for you to fix the mapping or the table. A catalogue that can't be read turns the check off with a
note. A parameter is named as in the Java; one whose name QueryAPIGate reserves (`page`, `page_size`, `cursor`, ...) is
renamed with a `Value` suffix, and the method's `notes` say so.

On MySQL and MariaDB, a boolean field is compared with `1` and `0`, and `StartingWith`, `EndingWith` and
`Containing` use `LOCATE` and `INSTR` rather than `LIKE`, so a `%` or `_` in the caller's value is only text.
PostgreSQL, MySQL, MariaDB and SQLite; another connection type is a `400 unsupported_operation`. A file that can't be
read as Java is left out with a note naming the file and line, and the methods that needed its types are skipped. The
route needs `connections.read`, as generate-queries does; saving what it made needs `queries.write`.

## Client SDKs

`/openapi.json` is a complete, valid OpenAPI 3.0 document (checked in CI against the official validator), so a typed
client for Java, TypeScript, Go, or [any of the ~50 languages `openapi-generator` supports](https://openapi-generator.tech/docs/generators)
costs nothing in application code - generate it from the running server's own spec:

~~~bash
npx @openapitools/openapi-generator-cli generate \
  -i http://127.0.0.1:5000/openapi.json -g java -o clients/java
# or: -g typescript-fetch, -g go, -g python, ...
~~~

This is deliberately not something QueryAPIGate ships pre-generated: the spec already includes every saved query
as its own typed `/q/<name>` endpoint (see [Run a saved query](#run-a-saved-query)), so a client generated against
*your* server reflects *your* saved queries, not a generic snapshot. With [typed result columns](#typed-result-columns)
its rows are typed too: one class or interface per query (`run_<name>_row`), a property per column - so a column
renamed in a query fails to compile in the application that reads it, not in production.

## Errors

Every error - from `/api/v1`, the runtime routes (`/q/<name>`, `/execute_sql`, `/catalog`, ...), `queryapigate
events` and MCP tool calls - has the same shape:

~~~json
{"error": "This API key may only query these tables: public.film. ...", "code": "table_not_allowed",
 "request_id": "9f2c41d07a1b"}
~~~

- **`code`** is stable: branch on it. It is part of the compatibility promise - an existing code is never renamed or
  given a different meaning, though new ones may be added (treat an unknown code by its HTTP status).
- **`error`** is for people. Its wording may change in any release.
- **`request_id`** is also the response's `X-Request-Id` and appears on the server's log lines for the request, so
  a support conversation can find them. (`queryapigate events` errors have no `request_id`.)
- Some errors add fields: `errors` (a map of parameter name to problem, for `param_invalid`, `param_required` and
  invalid query definitions), `retry_after` (seconds, for `rate_limited` and the "try again shortly" refusals -
  `too_many_concurrent`, `query_busy`, `pool_exhausted` - also sent as `Retry-After`), `timeout`
  (for `query_timeout`) and `detail`.
- **`detail`** carries the database's own message when a query fails - except for a saved query (`/q/<name>`)
  called with a scoped key, which gets only the generic error, since the database's text
  can reveal schema details to a caller who didn't write the SQL. The full message is always in the server log.
- **MCP:** a tool error is `isError: true` with the message as text, as before, and `{"error", "code"}` (plus
  `retry_after` when rate limited) in `structuredContent`.

**As RFC 9457 problem details.** A client that sends `Accept: application/problem+json` - by name, and preferred at
least as much as `application/json` - gets each error of the main server as `application/problem+json`:

~~~json
{"type": "urn:queryapigate:error:query_not_found", "title": "Not Found", "status": 404,
 "detail": "Saved query 'films' not found", "instance": "/q/films",
 "code": "query_not_found", "request_id": "3f2a9c1d8b7e"}
~~~

`type` is the code as a URN - one per code - `title` the HTTP status's phrase, `detail` the message, `instance` the
request's path. Every other field stays beside them (`code`, `request_id`, `retry_after`, `errors`, ...), except the
database's own text, `detail` above, which is `cause` here: `detail` is RFC 9457's. Without the header, or with
`*/*`, errors are as above. The data plane forwards such a call, so Python answers it.

An error with no more specific code gets the one for its status: `invalid_request` (400), `unauthorized` (401),
`forbidden` (403), `not_found` (404), `method_not_allowed` (405), `conflict` (409), `precondition_failed` (412),
`payload_too_large` (413), `unsupported_media_type` (415), `rate_limited` (429), `internal_error` (500),
`upstream_failed` (502), `unavailable` (503), `query_timeout` (504).

| Code | Status | Meaning |
|------|--------|---------|
| `invalid_body` | 400 | The request body isn't valid JSON, isn't an object, or has a field with a wrong value |
| `invalid_steps` | 400 | A [query's steps](#query-steps) can't be saved: the message names the step and why |
| `unknown_field` | 400 | The body has a field this route doesn't take |
| `invalid_name` | 400 | A query, key, role, collection or connection name with characters it can't have |
| `sql_unreadable` | 400 | The statement can't be read as its database would read it - a string, quoted name or comment left open, or a form that versions of the database read differently - so it can't be checked, and isn't run |
| `invalid_paging` | 400 | `page`/`page_size` not a positive whole number, `page` over 1,000,000,000,000, or `page_size` over `QUERYAPIGATE_MAX_PAGE_SIZE` - or `cursor` and `page` together |
| `invalid_cursor` | 400 | `cursor` isn't one this query gave - from another query, or from before its keyset changed |
| `cursor_unavailable` | 400 | A cursor on a query whose keyset column is masked for the caller - page it with `page` |
| `invalid_idempotency_key` | 400 | `Idempotency-Key` isn't 1 to 255 visible ASCII characters |
| `invalid_version` | 400 | A run's `version` isn't a whole number |
| `invalid_format` | 400 | An unsupported `format` |
| `invalid_timeout` | 400 | `timeout` isn't a positive number of seconds |
| `invalid_stream` | 400 | `stream=true` with a format it can't stream, or with `page`/`page_size` |
| `invalid_filter` | 400 | A bad history/audit filter (`status`, `kind`, `since`, `until`, `limit`, `cursor`) or Mongo filter |
| `invalid_bundle` | 400 | A collection bundle that isn't one, or is malformed |
| `invalid_config` | 400 | A configuration file (ADR 0014) that isn't one, or has problems - each one listed in `problems` |
| `redis_unavailable` | 503 | Forgetting a caller needed Redis - which holds their usage counts - and it couldn't be reached; the store's were deleted, run it again |
| `secret_unavailable` | 503 | A secret provider couldn't give a connection's secret, and no value still within its time was held (ADR 0015) |
| `embedding_unavailable` | 503 | A query has an `embed` parameter but [semantic search](#semantic-search) isn't configured (`QUERYAPIGATE_EMBEDDING_URL`/`_MODEL`) |
| `embedding_failed` | 502 | The embeddings endpoint couldn't be reached or answered in a shape the server couldn't read |
| `config_managed` | 409 | With `QUERYAPIGATE_CONFIG_LOCKED`, a change to something a configuration file manages - change it in the file |
| `sql_required` | 400 | No SQL given |
| `connection_required` | 400 | No connection named, and the saved query has none |
| `connection_fixed` | 400 | A [query with steps](#query-steps) runs on its own connection only - not on another named in the call |
| `steps_unsupported` | 400 | A [query with steps](#query-steps) is on a connection whose database can't run them (PostgreSQL, MySQL, MariaDB, SQLite, DuckDB, H2 and JDBC can) |
| `not_exportable` | 400 | A [query with steps](#query-steps) can't be the query of an export |
| `collection_required` | 400 | No collection named |
| `table_required` | 400 | `/table_ddl` without `table` |
| `multiple_statements` | 400 | More than one SQL statement |
| `param_required` | 400 | A required parameter (or placeholder) has no value; `errors` names each |
| `param_invalid` | 400 | A parameter's value breaks its rules; `errors` says how |
| `param_from_claim` | 400 | The call sent a parameter the query takes from the caller's sign-in token |
| `reason_required` | 400 | Deleting a connection without a `reason` |
| `unsupported_database` | 400 | A database type QueryAPIGate doesn't support |
| `unsupported_operation` | 400 | The operation isn't available for this database type (listing databases, schema, DDL) |
| `wrong_connection_type` | 400 | A Mongo call on a SQL connection |
| `invalid_watermark` | 400 | An export's incremental column isn't in the result, or holds values that can't be compared |
| `not_checked` | 400 | `POST /api/v1/queries/{name}/versions/{version}/plan` (experimental): a MongoDB query, one with no connection, or one that writes - its plan isn't checked |
| `unauthorized` | 401 | Missing or wrong `X-API-Key` or bearer token |
| `insufficient_scope` | 403 | On the MCP server: a valid access token that doesn't carry `QUERYAPIGATE_MCP_SCOPE` |
| `admin_only` | 403 | Only an administrator may do this (manage the server, query or browse another database) |
| `open_access_remote` | 403 | Open-access mode (no API key, administrator, JWT or MCP OAuth configured) answers only local clients, asking for a local address (`localhost`, `127.0.0.1`) and not from another site's page; set `QUERYAPIGATE_API_KEY` to allow other hosts |
| `role_forbidden` | 403 | The administrator's role can't do this; `capability` names what it needed, `role` the caller's role. For a move or merge that would widen access, `gaining` lists the keys and roles |
| `workspace_required` | 403 | An administrator with no role in the workspace the call is for - only in others, which `workspaces` lists ([Workspaces](#workspaces)) |
| `connection_forbidden` | 403 | This key may not use this connection |
| `store_not_allowed` | 403 | A connection was pointed at the server's own metadata store (`queryapigate.db`) |
| `connection_inactive` | 403 | The connection is switched off |
| `read_only` | 403 | A write statement where writes aren't allowed (always, over MCP) |
| `write_op_not_allowed` | 403 | A write this key's `allowed_write_ops` doesn't include |
| `table_not_allowed` | 403 | A table outside this key's `allowed_tables`, or a table function (`read_parquet(...)`) for such a key |
| `exports_unavailable` | 500 | Exports and destination tests need DuckDB (`pip install "queryapigate[duckdb]"`), which isn't installed |
| `format_unavailable` | 500 | `format=parquet` on a server without DuckDB (`pip install "queryapigate[duckdb]"`) |
| `path_not_allowed` | 403 | A DuckDB connection was asked to read a file or URL outside its `allowed_paths` |
| `table_check_unsupported` | 403 | `allowed_tables` can't be enforced on this database type, so the query is refused |
| `table_check_failed` | 403 | The SQL couldn't be analysed to enforce `allowed_tables`, so it is refused |
| `mask_unresolvable` | 403 | The caller has column-masking rules, and a result column couldn't be traced to its source columns - so the query is refused rather than served unmasked; the message says which and why |
| `mongo_operator_forbidden` | 403 | A Mongo operator that runs server-side JavaScript |
| `sign_in_required` | 403 | The query takes values from a sign-in token; call it with one |
| `claim_missing` | 403 | The sign-in token lacks a claim the query needs |
| `claim_binding_required` | 403 | The caller's role has `require_claim_binding`, and the query takes no parameter from the sign-in token |
| `forbidden` | 403 | Any other refusal |
| `query_not_found` | 404 | No such saved query - or none this caller may run |
| `mcp_disabled` | 404 | The saved query exists but isn't exposed as an MCP tool (its `mcp` is off); it still serves over REST |
| `version_not_found` | 404 | No such version - or a draft, to a key that can't see drafts |
| `not_published` | 404 | The query has no published version |
| `connection_not_found` | 404 | No such connection |
| `table_not_found` | 404 | `POST /api/v1/connections/{name}/generate-queries` (experimental): no such table on the connection |
| `cdc_source_not_found` | 404 | `POST /ingest/cdc/<source>` (experimental): no such CDC source, or the request isn't signed with its secret - the two aren't told apart |
| `cdc_source_exists` | 409 | `POST /api/v1/cdc-sources` (experimental): a CDC source has that name here, or `QUERYAPIGATE_CDC_SOURCES` has one it would hide |
| `cdc_source_managed` | 409 | The CDC source comes from `QUERYAPIGATE_CDC_SOURCES`: change it there |
| `cdc_source_rotation_pending` | 409 | The CDC source's secret from before its last rotation still works (`previous_expires_at`) - end it (`DELETE /api/v1/cdc-sources/{name}/previous`) or wait, then rotate again |
| `invalid_change` | 422 | `POST /ingest/cdc/<source>` (experimental): the body isn't a Debezium change event, or it comes from another server than the source's `server_name` |
| `store_unavailable` | 503 | `POST /ingest/cdc/<source>` (experimental): the change couldn't be stored; Debezium retries |
| `key_not_found`, `role_not_found` | 404 | No such API key or role |
| `key_rotation_pending` | 409 | The key's old secret from its last rotation still works (`previous_expires_at`) - end it (`DELETE /api/v1/api-keys/{name}/previous`) or wait, then rotate again |
| `key_secret_taken` | 409 | A configuration file gives a key the `secret_sha256` another key already has - each key needs its own secret |
| `previous_secret_not_found` | 404 | The key has no old secret that still works - nothing to end |
| `admin_not_found`, `token_not_found` | 404 | No such administrator, or no such token of theirs |
| `workspace_not_found`, `member_not_found` | 404 | No such workspace - or none the caller may see - or that administrator isn't a member of it |
| `destination_not_found`, `export_not_found` | 404 | No such destination or export |
| `collection_not_found` | 404 | No such collection (or it is empty) |
| `cache_entry_not_found` | 404 | No such cached response |
| `table_not_found` | 404 | No such table on the connection |
| `database_file_not_found` | 404 | A SQLite/DuckDB connection's file doesn't exist |
| `query_exists`, `connection_exists`, `key_exists`, `role_exists`, `collection_exists` | 409 | The name is taken |
| `admin_exists` | 409 | An administrator by that name exists |
| `workspace_exists` | 409 | A workspace by that name exists |
| `workspace_name_retired` | 409 | A workspace by that name was removed: its history still names it, so the name isn't given again |
| `workspace_not_empty`, `workspace_protected` | 409 | Removing a workspace that still owns something (`contents` counts it), or `default` |
| `destination_exists`, `export_exists` | 409 | A destination or export by that name exists |
| `export_running` | 409 | Another run of the export holds its lease; retry after `retry_after` seconds |
| `destination_in_use` | 409 | An export still writes to the destination |
| `name_taken` | 409 | An administrator and an API key can't share a name |
| `sso_managed` | 409 | Changing the role of an administrator who signs in through SSO - their groups decide it |
| `sso_only` | 409 | A personal token for an administrator who signs in through SSO, with `QUERYAPIGATE_SSO_ONLY` on |
| `email_required` | 409 | Marking an administrator for SSO before they have an email to match |
| `sso_ambiguous` | 409 | Two administrators wait for an SSO sign-in with the same email |
| `sso_no_role` | 403 | An SSO sign-in by someone no group (or default role) gives a role, who isn't an administrator of a workspace either - shown on the Console as `sso_error` |
| `write_request_not_found` | 404 | No agent write request by that id - or not this caller's, for this tool |
| `approval_pending` | 409 | An agent's write isn't approved yet |
| `approval_rejected` | 403 | A person rejected the agent's write; the message gives their reason |
| `approval_expired` | 409 | The agent's write wasn't approved, or run once approved, in time - ask again |
| `approval_mismatch` | 403 | The arguments aren't the ones a person approved - or the query, its connection or what the caller may do has changed since: an approval is for exactly one write |
| `write_request_closed` | 409 | Approving or rejecting a write request that isn't pending |
| `write_running` | 409 | That approved write is running now |
| `own_write` | 403 | Approving or rejecting a write asked for under your own name - another approver must |
| `too_many_pending_writes` | 429 | An agent has 100 writes waiting for approval already |
| `idempotency_conflict` | 409 | An insert's idempotency key was used before with other arguments, or before the query, its connection or the caller's grants changed |
| `idempotency_in_progress` | 409 | A write with this `Idempotency-Key` is still running; retry when it finishes (`Retry-After: 1`) |
| `idempotency_response_not_kept` | 409 | This `Idempotency-Key`'s write already ran, and its answer was too large to keep |
| `query_sunset` | 410 | The saved query's `sunset` has come: it no longer answers. The message names its successor, if it has one |
| `too_many_rows_affected` | 409 | An agent's write, or a [step](#query-steps), would have changed more rows than its `max_affected_rows` - rolled back, nothing changed |
| `step_rows` | 409 | A [step](#query-steps) gave back another number of rows than its `returns` says - rolled back, nothing changed |
| `last_owner` | 409 | The change would leave no active owner while `QUERYAPIGATE_API_KEY` isn't set |
| `examples_conflict` | 409 | Loading the examples would overwrite things that aren't examples |
| `precondition_failed` | 412 | `If-Match` names a version of the resource that is no longer current |
| `idempotency_key_reused` | 422 | This `Idempotency-Key` was used with another request, or before the caller's grants changed - a new write needs a new key |
| `rate_limited` | 429 | Over `QUERYAPIGATE_RATE_LIMIT` or the key's own `rate_limit`; retry after `retry_after` seconds |
| `quota_exceeded` | 429 | The caller's usage quota for this period is used up; `quota` says which (`calls`, `rows`), `resets_at` when it resets |
| `too_many_concurrent` | 429 | The caller already has `max_concurrent` queries running; retry when one finishes (`Retry-After: 1`) |
| `query_rate_limited` | 429 | The saved query's own `rate_limit` is spent, across every caller; retry after `retry_after` seconds |
| `not_described` | - | Never answered: why a version couldn't be described, kept in its `result_columns.error` |
| `result_shape_changed` | 500 | An export's value doesn't fit its column's described type: the query's result has changed shape - describe it again |
| `query_busy` | 429 | The saved query already has its own `max_concurrent` runs in progress, across every caller; retry when one finishes (`Retry-After: 1`) |
| `query_share` | 503 | The saved query is slow right now and already holds its share of this server process's request threads (`QUERYAPIGATE_QUERY_SHARE`); retry when one of its runs finishes (`Retry-After: 1`) |
| `pool_exhausted` | 503 | The connection is at its `max_connections` limit of queries at once (per process); retry when one finishes (`Retry-After: 1`) |
| `jobs_disabled`, `webhooks_disabled` | 404 | [Async jobs](#async-jobs) are off on this server (`QUERYAPIGATE_JOBS`); a webhook's test send while [webhooks](#webhooks) are off (`QUERYAPIGATE_WEBHOOKS`) - they can be set up, and wait |
| `too_many_jobs` | 429 | The caller already has `QUERYAPIGATE_JOB_MAX_QUEUED` jobs queued or running; retry when one ends |
| `job_not_found` | 404 | No such job - or it's another caller's |
| `job_not_succeeded` | 409 | The job has no result: it is still queued or running, failed or was cancelled (`job_status` says which) |
| `job_result_expired` | 410 | The job's result was kept `QUERYAPIGATE_JOB_RETENTION_HOURS` and is gone: run it again |
| `job_finished` | 409 | Cancelling a job that already ended (`job_status` says how) |
| `job_timeout`, `job_interrupted`, `job_result_too_large` | - | Never answered: a failed job's `error.code` - it ran past `QUERYAPIGATE_JOB_TIMEOUT`; its server process stopped while it ran (a write, or a read for the second time); its result was over `QUERYAPIGATE_JOB_RESULT_MAX_BYTES` |
| `webhook_not_found`, `webhook_exists` | 404, 409 | No webhook of that name; one of that name already exists |
| `invalid_url` | 400 | A webhook's URL isn't `https://host/path` (or `http://localhost` with `QUERYAPIGATE_WEBHOOK_ALLOW_HTTP=1`), or holds credentials or a fragment |
| `webhook_target_refused` | 400 | A webhook's host resolves to an address that isn't public, and isn't in `QUERYAPIGATE_WEBHOOK_ALLOWED_HOSTS` |
| `webhook_rotation_pending` | 409 | The webhook's previous secret is still in its grace period: end it (`DELETE .../previous`) before rotating again |
| `query_failed` | 500 | The database rejected the query (`detail` has why, where shown) |
| `driver_missing` | 500 | The database driver isn't installed on the server, or is too old (DuckDB before 1.2) |
| `connection_misconfigured` | 400, 500 | The connection's settings are incomplete (no database file, a missing environment variable, JDBC fields) |
| `secret_key_required`, `password_undecryptable` | 500, 409 | An encrypted connection password can't be decrypted: `QUERYAPIGATE_ENCRYPTION_KEY` is unset, or lists no key it was encrypted with (500). From `POST /api/v1/settings/rekey`: no key is set, or a stored password no listed key decrypts - nothing changed, `values` names them (409) |
| `table_check_unavailable` | 500 | `allowed_tables` needs the `sqlglot` package, which isn't installed |
| `masking_unavailable` | 500 | Column masking needs the `sqlglot` package (`queryapigate[flow]`), which isn't installed |
| `internal_error` | 500 | Anything unexpected; the log has the traceback under `request_id` |
| `connection_failed` | 502 | The database couldn't be reached |
| `destination_unreachable` | 502 | A destination couldn't be written to - its url, credentials or permissions |
| `too_many_streams` | 503 | Every live-event stream slot is taken; retry shortly |
| `query_timeout` | 504 | The query ran past its time limit and was cancelled |
