# ADR 0040: Multi-query transactions: a saved query's steps, run in one transaction

- **Status:** Proposed (2026-12-13)
- **Date:** 2026-12-13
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
- **`result`** names the step whose rows the call answers with; the default is the last step.
- **Only one connection.** All steps run on the version's connection, as one database transaction. Steps across two
  connections would need two-phase commit; see [Alternatives considered](#alternatives-considered).

### 2. Values: parameters, earlier steps, and each item

A step's SQL takes values three ways, and all three are bound by the driver, never written into the SQL text:

- `:full_name`, the call's parameters, as today;
- `:person.id`, a column of an earlier step's row (that step `returns: "one"`);
- `:contact.kind`, a field of the current item when the step has `for_each`.

Dotted names are new to the parameter parser. They are checked when the query is saved: the step and column must
exist before this step (columns are known from typed result columns, ADR 0034, or from `RETURNING`), and an item
field must be in the list's `items`. A name that resolves to nothing refuses the save, as an unused parameter does
today.

### 3. Lists of objects

A `list` parameter's `items` can be an object: field names, each with the rules a parameter has today (`type`,
`required`, `enum`, `min`/`max`, `pattern`, `max_length`). Each item is checked before anything runs; a bad one is a
`400` naming the item and the field (`contacts[1].kind`), and nothing is written.

This also closes the gap the JSON-text pattern leaves: the children's fields are checked by QueryAPIGate, not only by
the database. A list of objects is allowed in steps and, as a JSON value, in plain saved queries.

### 4. `for_each`: a step per item

A step with `for_each` runs once for each item of that list parameter, in order; an empty list runs it no times. The
items are sent in one batch where the driver can (`psycopg2.extras.execute_batch`, MySQL's `executemany`, which
rewrites an `INSERT` into one statement), otherwise one statement per item. `max_items` caps it, as for lists today
(at most `MAX_LIST_ITEMS`, 1,000).

### 5. Running it

The runner takes a connection from the pool, starts a transaction and runs each step in order. Any error rolls it
all back:

| What failed | Answer |
|---|---|
| a parameter or an item breaks a rule | `400`, before anything runs |
| the database refuses a step (a constraint, a foreign key) | `500 query_failed`, with `step` (and `item`, for `for_each`) |
| a step gave back the wrong number of rows | `409 step_rows`, with `step` |
| a step changed more rows than its `max_affected_rows` | `409 too_many_rows_affected`, with `step` |
| the time ran out | `504`, as today: the time limit (the server's, or a key's `query_timeout`) is for the whole transaction, not each step |

- **Nothing waits on the client mid-transaction.** All values arrive with the call, so locks are held only for as
  long as the statements take.
- **Isolation** is the database's default (READ COMMITTED on PostgreSQL, REPEATABLE READ on MySQL).
- **First on** PostgreSQL, MySQL/MariaDB, SQLite and DuckDB, the databases `WRITE_RUNNERS` already covers. Saving
  steps on ClickHouse, Trino or MongoDB is refused; JDBC connections come in a later phase.

### 6. What applies, as for any saved query

- **Every step is checked** as a statement is today, when saved and on each call: the server's write ceiling, the
  caller's write permission (a key's `allow_writes`, or a `queries` grant with `"allow_writes": true` for this query),
  `allowed_write_ops` and `allowed_tables`.
- **One call is one run:** one rate-limit count, one `Idempotency-Key` (the whole transaction runs once), one history
  entry that lists its steps (name, rows, milliseconds), one `saved_query_calls_total`, and a trace span per step.
- **Masking** applies to the rows the call answers with.
- **MCP:** the query is one tool, its input schema with arrays of objects. Agent approval (ADR 0008) shows every
  step's SQL and the values each would run with. `max_affected_rows` can be set per step.
- **Async jobs** (ADR 0035) can run it as a write job; like any write job, it is never retried after a lapse.
- **Live queries** are told about each step's write.
- **The data plane** doesn't change. Writes are served by Python already, and so are steps.

### 7. Console

The API Designer edits steps as a list, each with its SQL and `returns`, and the values it uses from earlier steps
shown as links. The SQL tab's Query flow draws one lane per step, joined where one step's column feeds another's
value. History shows a run's steps.

### 8. Experimental, in phases

Listed in `experimental.py` as `query_steps`. Each phase ships, and is used, before the next starts:

1. Steps, `returns`, values from earlier steps, lists of objects, `for_each`; served on `/q/` and as async jobs, on
   PostgreSQL, MySQL/MariaDB, SQLite and DuckDB. Created through the API and `config`.
2. MCP tools and approval, the Console's Designer and Query flow.
3. JDBC connections.

A store schema change adds `steps` and `result` to query versions.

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

## Open questions

- Should a step run only when a parameter was given (`"if": "phone"`), or is `for_each` over an empty list enough?
- Should the call answer with every step's rows (`{"person": [...], "contacts": [...]}`) as an option, not only the
  `result` step's?
- Should a version be allowed to choose a stricter isolation level (`"isolation": "serializable"`), with retries on a
  serialization failure?
- Is 16 steps the right cap?
- How should typed result columns (ADR 0034) describe a step that only `RETURNING` gives columns for, without running
  the write?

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
