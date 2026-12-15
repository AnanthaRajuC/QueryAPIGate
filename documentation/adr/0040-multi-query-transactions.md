# ADR 0040: Multi-query transactions: a saved query's steps, run in one transaction

- **Status:** Accepted (2026-12-14), after a spike; see [Spike results](#spike-results-2026-12-14). Proposed
  2026-12-13.
- **Date:** 2026-12-14
- **Backlog:** #113.
- **Builds on:** agent writes in an explicit transaction ([ADR 0008](0008-mcp-write-tools-with-approval.md),
  `runners.WRITE_RUNNERS`), parameter rules and list parameters (`params.py`), `Idempotency-Key` (BACKLOG #107),
  async jobs ([ADR 0035](0035-async-jobs-and-webhooks.md)) and the writable-CTE fix (PR #287).

## Context

A saved query is one SQL statement, and each call to it is its own transaction. That is enough for most writes, but
not for a form that captures a record and the rows that point at it: a person and their contacts, an order and its
lines, a ticket and its first comment. The children need the parent's new id, and either all of it is written or
none of it.

Today that can be done in four ways, each with a catch (see [Reference: ways to insert today](#reference-ways-to-insert-today)):

- **A writable CTE** inserts the parent and hands its id to the children's `INSERT`, in one statement. It is atomic,
  but **PostgreSQL only**, and the SQL is hard to read and review. It needs the fix in PR #287, which stops the runner
  appending a page window to a `WITH` that writes.
- **A stored procedure**, called with `CALL register_person(...)`. It is atomic and works on PostgreSQL, MySQL and
  MariaDB, but the logic lives in the database, outside QueryAPIGate's review, versions, masking and lineage. SQLite
  has no procedures.
- **A trigger**: insert the parent and let the database add the rest, or an `INSTEAD OF` trigger on a view. The logic
  is hidden in the database, and MySQL has no `INSTEAD OF`.
- **Several calls from the client**: the parent first, then the children with the returned id. It works on every
  database, but **it is not atomic**: if a child fails, the parent stays.

So the database decides whether an atomic form submit is possible at all, and the governed path (saved, reviewed,
versioned SQL) is the one that can't do it.

What exists to build on:

- **Agent writes** (ADR 0008) already run one statement in an explicit transaction on PostgreSQL, MySQL/MariaDB,
  SQLite and DuckDB (`definitions.AGENT_WRITE_DIALECTS`), and roll it back when it changed more rows than allowed.
  Running several statements in that transaction is the same machinery, used for longer.
- **List parameters** (`type: list`) carry many values, but only ints, floats or strings, so a child row with several
  fields has to be sent as parallel lists or as one JSON text whose contents nothing checks.
- **`Idempotency-Key`** makes a retried write run once, which a form submitted twice needs.

## Decision

A saved query version can hold **steps** instead of one `sql`: up to 16 statements on its connection, run in order,
in one transaction, committed only if every step succeeds. Callers see one API with one name, as today.

### 1. Steps in a query version

~~~json
{
    "name": "register_person",
    "connection_name": "crm",
    "description": "Register a person and their contacts",
    "steps": [
        {"name": "person",
         "sql": "INSERT INTO person (full_name, email) VALUES (:full_name, :email) RETURNING id",
         "returns": "one"},
        {"name": "contacts",
         "sql": "INSERT INTO person_contact (person_id, kind, value) VALUES (:person.id, :contact.kind, :contact.value)",
         "for_each": "contacts", "as": "contact"}
    ],
    "parameters": {
        "full_name": {"type": "str", "required": true},
        "email": {"type": "str", "required": true, "pattern": "^[^@]+@[^@]+$"},
        "contacts": {"type": "list", "max_items": 20,
                     "items": {"kind": {"type": "str", "enum": ["phone", "address"]},
                               "value": {"type": "str", "max_length": 200}}}
    },
    "result": "person"
}
~~~

- **`steps`** replaces `sql`; a version has one or the other. Each step has a `name` (unique in the version) and one
  statement. A step can read: looking up an id by a code, for the next step, is a step too.
- **`returns`** says how many rows a step must give back: `"one"`, `"many"` (the default) or `"none"`. A step that
  gives back the wrong number rolls the whole call back with `step_rows`. A step whose values a later step uses must
  be `"one"`.
- **`result`** names the step whose rows the call answers with; the default is the last step. The answer has the
  shape of any saved query's: that step's rows.
- **Only one connection.** All steps run on the version's connection, as one database transaction. Steps across two
  connections would need two-phase commit; see [Alternatives considered](#alternatives-considered).
- **At most 16 steps.** A higher cap can come later; a lower one would break saved queries.
- **No `if`.** A step runs every time. An optional child is a list with `max_items: 1`, and `for_each` over an empty
  list runs nothing.
- **The new id on MySQL.** MySQL has no `RETURNING` (MariaDB 10.5+ has), so the id comes from a step of its own, on
  the same connection and in the same transaction:

  ~~~json
  {"name": "insert_person", "sql": "INSERT INTO person (full_name, email) VALUES (:full_name, :email)", "returns": "none"},
  {"name": "person", "sql": "SELECT LAST_INSERT_ID() AS id", "returns": "one"}
  ~~~

  SQLite before 3.35 does the same with `SELECT last_insert_rowid() AS id`.

### 2. Values: parameters, earlier steps, and each item

A step's SQL takes values three ways, and all three are bound by the driver, never written into the SQL text:

- `:full_name`, the call's parameters, as today;
- `:person.id`, a column of an earlier step's row (that step `returns: "one"`);
- `:contact.kind`, a field of the current item when the step has `for_each`.

Dotted names are new to the parameter parser. They are checked when the query is saved: the step must come before
this one and be `returns: "one"`, and the column must be in that step's explicit column list (`RETURNING id`,
`SELECT LAST_INSERT_ID() AS id`), read from the SQL by sqlglot, so nothing is run to learn it. `RETURNING *` can't be
referenced. An item field must be in the list's `items`. A name that resolves to nothing refuses the save, as an
unused parameter does today.

Before binding, each dotted name is rewritten to a reserved flat name (`:person.id` becomes `:qag__person__id`),
found with the same marker pattern as plain parameters, so text in string literals and comments, PostgreSQL's `::`
casts and slices like `arr[1:2]` are left alone. No declared parameter may start with `qag__`. The binder itself
doesn't change.

### 3. Lists of objects

A `list` parameter's `items` can be an object: field names, each with the rules a parameter has today (`type`,
`required`, `enum`, `min`/`max`, `pattern`, `max_length`). Each item is checked before anything runs; a bad one is a
`400` naming the item and the field (`contacts[1].kind`), and nothing is written.

This also closes the gap the JSON-text pattern leaves: the children's fields are checked by QueryAPIGate, not only by
the database. In phase 1 a list of objects is for a step's `for_each` only; a plain saved query refuses one. Taking
it as a JSON value in a plain query can come later. Its `min_items` can be `0`.

### 4. `for_each`: a step per item

A step with `for_each` runs once for each item of that list parameter, in order; an empty list runs it no times.
`max_items` caps it, as for lists today (at most `MAX_LIST_ITEMS`, 1,000).

When the step is a plain `INSERT ... VALUES (...)` with nothing after the row and `returns: "none"`, its items are sent as one multi-row `INSERT ... VALUES (...), (...)`, each row's markers renamed
per item and bound as usual. That is one round trip for all of them, on every database alike, with an exact row
count; large lists go in chunks under the database's limit on bound values. Otherwise each item is one statement. A
batch saves a round trip per item, which counts once the database is across a network (see
[Spike results](#spike-results-2026-12-14)). A batched step that fails names the step but not the item. A step's `max_affected_rows` holds all its items
together, so it is checked once the batch has run.

### 5. Running it

The runner takes a connection from the pool, starts a transaction and runs each step in order. Any error rolls it
all back:

| What failed | Answer |
|---|---|
| a parameter or an item breaks a rule | `400`, before anything runs |
| the database refuses a step (a constraint, a foreign key) | `500 query_failed`, with `step` (and `item`, for a `for_each` step run item by item) |
| a step gave back the wrong number of rows | `409 step_rows`, with `step` |
| a step changed more rows than its `max_affected_rows` | `409 too_many_rows_affected`, with `step` |
| the time ran out | `504`, as today. Each statement is held to the time limit (the server's, or a key's `query_timeout`), and the call stops between steps once the limit has passed since it began |

- **Nothing waits on the client mid-transaction.** All values arrive with the call, so locks are held only for as
  long as the statements take.
- **Isolation** is the database's default (READ COMMITTED on PostgreSQL, REPEATABLE READ on MySQL). A version
  can't choose another: a stricter level needs retries on serialization failures, and a form insert doesn't need it.
- **SQLite checks foreign keys** in a steps transaction (`PRAGMA foreign_keys=ON`). SQLite leaves them off by default,
  and with them off a child pointing at no parent is accepted. Other SQLite writes, agent writes among them, keep
  today's behaviour.
- **First on** PostgreSQL, MySQL/MariaDB, SQLite and DuckDB, the databases `WRITE_RUNNERS` already covers. Saving
  steps on ClickHouse, Trino or MongoDB is refused; H2 and generic JDBC connections came in phase 3.

### 6. What applies, as for any saved query

- **Every step is checked** as a statement is today, when saved and on each call: the server's write ceiling, the
  caller's write permission (a key's `allow_writes`, or a `queries` grant with `"allow_writes": true` for this query),
  `allowed_write_ops` and `allowed_tables`.
- **One call is one run:** one rate-limit count, one `Idempotency-Key` (the whole transaction runs once), one history
  entry that lists its steps (name, rows, milliseconds), one `saved_query_calls_total`, and a trace span per step.
  A steps query runs only on its own connection: `?connection_name=` naming another is refused.
- **Masking** applies to the rows the call answers with.
- **MCP:** the query is one tool, its input schema with arrays of objects. One whose steps all read is a read tool,
  answering with its first page of rows. One that writes is an agent's write (ADR 0008): `agent_writes` set by its
  author, each writing step an `INSERT`, `UPDATE` or `DELETE` and nothing else (an `INSERT` alone in insert mode).
  Approval shows every step's SQL and the values each would run with. Each writing step is held to its own
  `max_affected_rows` - when it has none, to 1 row, or for a `for_each` step to its list's `max_items` - and a
  query-level `max_affected_rows` is refused; `rows_affected` adds up what the writing steps changed.
- **Plan checks** explain each step that reads, as the call runs it. A value from an earlier step or an item is bound
  to `'1'`: its type isn't known before the call, a quoted `'1'` compares with a number or a string column alike, and
  NULL would let the planner see that nothing matches and skip the read it is meant to show. A step that writes isn't
  checked, as one statement that writes isn't.
- **Async jobs** (ADR 0035) can run it as a write job; like any write job, it is never retried after a lapse.
- **Live queries** are told about each step's write.
- **The data plane** doesn't change. Writes are served by Python already, and so are steps.
- **Refused at save** for a steps version, because each assumes one read statement: `cache_ttl`, `keyset`,
  streaming, live queries and scheduled exports, and connections to MongoDB, ClickHouse and Trino.

### 7. Console

New API and New version edit steps as a list (What it runs: One statement or Steps), each with its SQL, `returns`,
`for_each` and ceiling, and the values it uses from earlier steps shown as links. The API Designer stays a place to
run one statement; its Save as API opens New API, where it can become the first step. The SQL tab's Query flow draws
one lane per step, joined where one step's column feeds another's value, and its Query plan lists each step's check.
History shows a run's steps; Approvals shows a write request's.

### 8. Experimental, in phases

Listed in `experimental.py` as `query_steps`. Phases 1 and 2 were built on one branch and ship together, in one
release, so the first release with steps has them over MCP and in the Console too; phase 3 followed on its own
branch.

1. Steps, `returns`, values from earlier steps, lists of objects, `for_each` (batched where it can be); served on
   `/q/` and as async jobs, on PostgreSQL, MySQL/MariaDB, SQLite and DuckDB. Created through the API and `config`;
   the Console shows steps read-only and runs them with a JSON body. Not in a Postman export, whose requests carry
   values in the query string.
2. MCP tools and approval, the Console's steps editor and Query flow, and plan checks per step. `"result": "*"` (every
   step's rows) waits until use shows the need.
3. H2 and generic JDBC connections. Autocommit is off for the call's transaction and on again before the connection
   goes back to the pool. The new id comes from one statement where the database has one - `SELECT ... FROM FINAL
   TABLE (INSERT ...)` on H2 and DB2, `OUTPUT INSERTED.id` on SQL Server, read at save as `RETURNING` is - or from a
   sequence step (Oracle). A column named in capitals (`ID`) is found as `:person.id`. A generic `jdbc` connection's
   items go one by one, since Oracle has no multi-row `VALUES` and batch update counts differ between drivers; its
   statements have no time limit of their own, as today, so the call stops between steps. H2 holds each to the limit.
   Agents still can't write on either (ADR 0008), and plans aren't checked on them. Tested in CI on H2, and on H2
   through its own driver jar as a generic `jdbc` connection; checked on SQL Server 2022 through Microsoft's driver
   (13.6) on 2026-12-14, with `OUTPUT INSERTED.id` (`QUERYAPIGATE_IT_SQLSERVER`, not in CI).

No store schema change: a version keeps its fields as JSON (`saved_query_versions.fields_json`), and `steps` and
`result` are fields like `sql_query`.

## Consequences

- **A form submit is atomic on every database that has transactions**, written as plain `INSERT`s that anyone can
  read, and reviewed, versioned and published like any saved query.
- **Children's fields are checked** by parameter rules before anything runs, not only by the database.
- **Procedures and triggers stay possible**, but they are no longer the only way to get an atomic write.
- **A longer transaction holds locks longer.** Steps are capped at 16 and items at 1,000, and the time limit covers
  the whole call.
- **More to learn:** dotted values, `returns` and `for_each`. The `step_rows` and save-time errors name the step.
- **Every feature that reads a version's SQL** (lineage, typed result columns, plan checks, masking traces, export
  and import, `config promote`) needs to handle steps. That is the main cost.

## Alternatives considered

- **A transaction endpoint over saved queries:** `POST /api/v1/transactions` with a list of `{query, params}` calls.
  It reuses existing queries, but the client composes the write: grants have to cover every query in it, the queries'
  versions can change under it, passing one call's id to the next needs a syntax of its own anyway, and an agent
  could combine writes nobody reviewed together. It may suit some later use; steps come first.
- **Interactive transactions:** `BEGIN` returns a token; calls with the token join it; `COMMIT` ends it. It holds a
  database connection, and its locks, between HTTP calls, for as long as the client takes, and a second instance
  behind the load balancer doesn't have it. Rejected.
- **Steps across connections** (two-phase commit, or a saga with compensating steps). Rare for a form, and hard to
  get right. Rejected for now.
- **Document procedures, triggers and writable CTEs only.** No new surface, but the logic stays outside review and
  versions, and SQLite can't do it at all. This is today's state.
- **A pre-write hook** (an HTTP call to the user's own service before a write, which can allow, refuse or change
  values) answers a different need, business logic in code. It isn't an ADR yet; it could run before the first step.

## Decided questions

The questions this ADR was proposed with, as decided on 2026-12-14:

| Question | Decision |
|---|---|
| A step that runs only when a parameter is given (`"if": "phone"`) | No: `for_each` over an empty list, or a list with `max_items: 1`. `if` can come if use shows the need. |
| Answer with every step's rows | Not in phases 1 and 2: the `result` step's rows. `"result": "*"` may come when use shows the need; it is additive. |
| A stricter isolation level per version | No: the database's default. |
| 16 steps | Kept. |
| Columns of a step that only `RETURNING` gives | Read at save from the SQL's explicit column list. Their types (ADR 0034): the result step is described as the `SELECT` its `RETURNING` equals, never run (built after phase 3). |

## Spike results (2026-12-14)

A throwaway branch ran the shape on real databases before this ADR was accepted.

**Values.** The dotted-name rewrite leaves string literals (MySQL's backslash escapes too), comments, `::` casts and
`arr[1:2]` alone on every dialect, and the binder needed no change.

**One transaction.** A person with two contacts was saved by steps on PostgreSQL 16, MySQL 8, MariaDB 11.4, SQLite
3.45 and DuckDB. A contact refused by a `CHECK` at item 1 left no person and no contact on all five, a step giving the
wrong number of rows was refused with `step_rows`, and a foreign key to a missing person was refused. Three things
the spike found:

- **MySQL ignores `REFERENCES` written in a column's definition.** Only a table-level `FOREIGN KEY` is enforced. The
  guide says so.
- **SQLite doesn't check foreign keys unless asked**, so a steps transaction turns them on (see
  [Running it](#5-running-it)).
- **DuckDB answers a write with a count row.** The runner keeps that for a writing step only, so a reading step keeps
  its rows.

**Speed.** A person and 5 contacts. In-process, through the connection pool; then over HTTP, through gunicorn
(gthread, one worker), with client, server and databases on separate pinned cores, on AC power with the performance
profile. Medians of 15 interleaved rounds; the databases are local containers.

| PostgreSQL 16 | In-process | Over HTTP |
|---|---|---|
| A writable CTE, one statement | 0.56 ms | 1.88 ms |
| Steps, a statement per contact | 1.04 ms | about 2.37 ms (1.26x the CTE) |
| Steps, contacts in one statement | 0.97 ms | about 2.30 ms (1.22x) |
| 6 transactions, or 6 calls | 2.33 ms | 9.98 ms (5.3x) |

| MySQL 8 | In-process |
|---|---|
| Steps, a statement per contact (with the `LAST_INSERT_ID()` step) | 1.91 ms |
| Steps, contacts in one statement | 1.62 ms |
| 6 transactions | 6.99 ms |

The HTTP column for steps adds the in-process difference to the measured CTE call, since the spike didn't route
steps through `/q/`. Steps meet the bar set for the spike: within 1.5x of the CTE, and about 4x faster than 6 calls.

On a local database, a round trip costs about 0.06 ms. Across a network it costs more, say 0.5 ms, and then each
statement counts: a statement per contact puts steps near 2x the CTE, while contacts sent in one round trip keep
them near 1.4x. That is why `for_each` is batched where it can be.

**Measured as built (2026-12-14, after phase 3).** `benchmarks/steps.py` saves a person and N contacts through `/q/`,
on the same pinned setup, p50 in ms
([the benchmark](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/benchmarks/README.md)):

| PostgreSQL 16 | N = 2 | N = 10 | N = 100 |
|---|---|---|---|
| Steps, contacts batched | 1.72 | 1.85 | 3.75 |
| Steps, a statement per contact | 1.67 | 2.22 | 7.87 |
| A writable CTE | 1.61 | 1.86 | 2.27 |
| N + 2 separate calls | 6.28 | 20.81 | 164.63 |

Steps are within 1.1x of the CTE up to 10 contacts and 1.65x at 100, where the CTE parses one JSON value inside the
database and steps bind 300 values; batching halves their cost there. MySQL 8.4 and SQLite have the same shape: one
steps call is 3x to 60x faster than separate calls as N grows.

## Reference: ways to insert today

Kept from the discussion of 2026-12-13 that led to this ADR, for reference while it is decided.

### How a write reaches the database

| Way in | Notes |
|---|---|
| `POST /q/{name}`, a saved query | The main path. Parameter rules, key grants, `allowed_write_ops`, table allow-lists and `Idempotency-Key` apply. |
| Async jobs (ADR 0035) | The same saved query, answered later through SSE or a webhook. A write is never retried after a lapse. |
| MCP saved-query tools | For agents. A tool can require a person's approval first (ADR 0008), with `max_affected_rows`. |
| `/execute_sql`, ad-hoc SQL | REST only, for keys allowed to write. MCP's `execute_sql` is always read-only. |

There is no batch endpoint: each call is its own transaction.

### What the saved query's SQL can do

| Pattern | Use | Databases |
|---|---|---|
| `INSERT ... VALUES (:a, :b)` | One row a call | All |
| `... RETURNING id` | The new id in the response | PostgreSQL, SQLite 3.35+, MariaDB, DuckDB |
| `unnest(ARRAY[:a], ARRAY[:b])` | Many rows from list parameters side by side | PostgreSQL |
| One JSON text parameter | Many rows of objects: `json_to_recordset` (PostgreSQL), `JSON_TABLE` (MySQL 8), `json_each` (SQLite); its contents aren't checked by parameter rules | Most |
| `INSERT ... SELECT` | Rows copied or derived from other tables | All |
| Upsert | `ON CONFLICT` (PostgreSQL, SQLite), `ON DUPLICATE KEY UPDATE` (MySQL), `MERGE` | Most |
| Writable CTE | A parent and its children, one statement, atomic (needs PR #287) | PostgreSQL |
| `CALL procedure(...)` | Any logic, atomic | PostgreSQL, MySQL/MariaDB; SQL Server and Oracle through JDBC |
| Triggers | Insert the parent and let the database add the rest; an `INSTEAD OF` trigger on a view can split one insert into parent and children | PostgreSQL, SQLite; MySQL has no `INSTEAD OF` |
| Several calls from the client | The parent, then the children with its id; not atomic. Send an `Idempotency-Key` with each, so a retry doesn't write twice | All |

### A parent and its children, by database

| Database | Atomic in one call today |
|---|---|
| PostgreSQL | A writable CTE (with PR #287), or `CALL` a procedure |
| MySQL, MariaDB | `CALL` a procedure |
| SQLite | An `INSTEAD OF` trigger on a view; otherwise two calls, not atomic |

### What has been tried through QueryAPIGate

On PostgreSQL 16, on 2026-12-13: `CALL` with an `INOUT` id (works today, atomic); and, with the fix in PR #287, a
writable CTE taking the children as fixed fields (`VALUES`), as two list parameters (`unnest`) and as one JSON text
(`json_to_recordset`), all atomic: a child refused by a `CHECK` left no parent. Plain `INSERT` and `INSERT ...
SELECT` are covered by the test suite. MySQL's `JSON_TABLE`, MySQL procedures and SQLite's `INSTEAD OF` triggers are
the databases' own features and have not been run through QueryAPIGate yet.
