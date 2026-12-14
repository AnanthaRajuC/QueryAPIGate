# ADR 0039: Jinja templates in saved queries: rendered when saved, and a fixed set of variants per call

- **Status:** Proposed (2026-12-12)
- **Date:** 2026-12-12
- **Backlog:** #112.
- **Builds on:** [ADR 0038](0038-dbt-import.md) (dbt analyses imported as saved queries), column masking's tracing
  (`masking.py`), query plan checks at publish (`plancheck.py`), the data plane's plans
  ([ADR 0030](0030-shipping-the-data-plane.md), [ADR 0036](0036-dataplane-response-cache-and-pool-shares.md)) and
  configuration as code (#97).

## Context

A saved query is fixed SQL. Every value a caller sends is bound by the driver as a `:name` parameter, never written
into the SQL text. Everything QueryAPIGate governs is worked out once from that fixed text, when the query is saved
or published:

- masking traces each result column to the table columns it comes from (`masking.trace()`);
- plan checks run `EXPLAIN` on it (`plancheck.py`);
- live queries find the tables it reads (`live.tables_read()`);
- the data plane gets a plan to serve it without Python.

Three things people ask for don't fit fixed SQL well:

- **Optional filters.** Today they're written `(:category IS NULL OR category = :category)`, as the example APIs do
  (how-to 39). It works, but one SQL text serves every combination, so the database often can't use an index for the
  filter that was given. With several optional filters, the plan is poor for all of them.
- **A sort order the caller picks.** `ORDER BY` can't take a bound parameter for a column, so a query that sorts two
  ways is two queries.
- **Shared SQL and per-environment names.** A tenant filter or "a valid order" condition is copied into every query
  that needs it. A schema that is `staging` on one server and `analytics` on another is edited by hand after
  `config promote`.

Jinja is the standard answer in the SQL world: dbt, Airflow and Superset all use it, and many data engineers write it
every day. Jinja2 is already installed with Flask, so it adds no dependency.

The danger is just as well known. A template rendered with a caller's value in it (`{{ region }}`) is SQL injection,
and it makes the SQL different on every call, so none of the checks above can run. Superset ships its own Jinja
templating switched off by default for this reason.

## Decision

The rule this ADR keeps: **a template may decide which SQL that its author wrote runs. A caller's value never
becomes SQL text.** Values still go in as `:name` and are bound by the driver.

### 1. A query version can hold a template

A query version gets a new field, `sql_template`. When it is set:

- **`sql_template`** is what the author wrote and edits.
- **`sql`** stays runnable SQL, derived and read-only: the rendered SQL for a template without conditional blocks
  (section 3), or the variant with no optional parameters given (section 4). A client that reads `sql` today keeps
  getting SQL it can run.
- **`sql_variants`** (read-only) lists every rendered variant and the parameter values that select it, for a template
  with conditional blocks.

A version without `sql_template` is exactly what it is today. Nothing about an existing query changes.

### 2. Rendering is sandboxed and checked before anything runs

Templates render in Jinja's `ImmutableSandboxedEnvironment`. Developers and workspace owners write queries, so a
template must not reach Python's internals (`''.__class__.__mro__` is a `SecurityError` there), and the sandbox caps
`range()` at 100,000 items. Beyond the sandbox:

- **No files.** `{% include %}`, `{% import %}` and `{% extends %}` load only the stored macro libraries of section 3,
  never a file on the server.
- **A size cap** on the rendered SQL, and a time limit on rendering.
- **The template is inspected as a syntax tree** (Jinja's `env.parse()`) when it is saved, before it is rendered. A
  parameter name may appear only in an `{% if %}` or `{% elif %}` test, in the forms section 4 lists. A parameter in
  `{{ ... }}`, in a `{% set %}`, in a macro call or in a loop is refused with `400 invalid_template`, naming the line
  and saying to write `:name` instead.

### 3. Level 1: rendered when saved (variables and macros)

A template without conditional blocks on parameters is rendered once, when the version is saved. The stored `sql` is
plain SQL, so masking, plan checks, live queries and the data plane work on it as they do today.

What such a template can use:

- **Variables:** `{{ var('schema') }}`, from a new per-workspace kind, `sql_variables`: a name and a value, managed by
  roles that can change connections. A variable is an environment's own, like a connection: `config promote` does not
  copy them unless `--kinds` names them, so `analytics` in production and `staging` on staging each come from their
  own server. `var('name', 'default')` gives a default, and an unknown variable without one is an error at save.
- **Macros:** named libraries in a new per-workspace kind, `sql_macros`, used as
  `{% import 'tenancy' as t %} ... {{ t.valid_orders('o') }}`. A macro's arguments are literals or column names the
  author writes, never parameters (section 2). Macros are shared logic, so `config promote` copies them with the
  queries, by default.

**When a variable or a macro changes,** the queries rendered from it don't change by themselves: a version is
immutable, and what it ran is what the audit log says it ran. The Console and `GET /api/v1/queries` mark such a
query "out of date with its template". Re-rendering it makes a new version, published or reviewed as any other.
`config apply` and `config promote` carry `sql_template`, so the target server renders each query with its own
variables.

### 4. Level 2: conditional blocks, as a fixed set of variants

A template may test parameters in `{% if %}` blocks. The forms allowed in a test are: `p` and `not p`;
`p is none` and `p is not none`; `p == 'literal'` and `p != 'literal'`; `p in ['a', 'b']`; combined with `and`, `or`
and parentheses. A parameter tested this way must be declared, and is one of:

- **any type:** the test sees only whether it was given (not missing or null), never its value;
- **an `enum`:** the test may compare it with the enum's values;
- **a `bool`:** the test sees `true`, `false` or not given.

So the SQL a call runs depends only on which optional parameters were given and on enum and bool values. That is a
finite set, and every member is known when the query is published:

```sql
SELECT order_id, customer_id, amount, ordered_at
FROM orders
WHERE 1 = 1
{% if region %} AND region = :region {% endif %}
{% if since %} AND ordered_at >= :since {% endif %}
{% if sort == 'newest' %} ORDER BY ordered_at DESC {% else %} ORDER BY order_id {% endif %}
```

Here `region` and `since` are optional, and `sort` is an enum of `newest` and `id`. Publishing renders every
combination, removes duplicate texts and keeps at most **16 variants**; a template with more is refused with
`400 too_many_variants`. **Each variant is checked as a saved query is today:**

- its `:name` parameters are found, and each must be declared;
- masking traces it, and the version is refused (`mask_unresolvable`) if any variant can't be traced;
- plan checks run on each, where they are on;
- every variant must return the same columns, compared with sqlglot (so Level 2 needs the `flow` extra, as masking
  does);
- live queries listen to the tables any variant reads.

**At call time** the parameters pick the variant: which were given, and the enum and bool values. Only that variant's
`:name` parameters are bound. The response cache keys already include the parameters, so nothing changes there.
MCP tools and OpenAPI describe the parameters as today; an enum parameter used for sorting shows its values.

### 5. The data plane

**Phase 1:** a query with variants is forwarded to Python, with a new kept reason, `template`, shown in the
query's data plane status. **Phase 2:** the plan carries every variant and the rule that picks one, so the data plane
can serve them. Its plan format changes, so phase 2 waits until phase 1 has been used.

### 6. Ad-hoc SQL and the API Designer

The API Designer edits the template, with a **Rendered** view beside it and, for Level 2, a picker that shows each
variant. Running in the Designer renders with the values typed in its Parameters row, under the same rules: a
parameter outside an `{% if %}` test is refused there too. `POST /execute_sql` takes an optional `template`
flag, so an ad-hoc run renders the same way.

### 7. Experimental, in phases

Listed in `experimental.py` as `sql_templates`. Each phase ships, and is used, before the next starts:

1. Level 1: variables, macros, `sql_template`, the out-of-date mark, `config` support, the Designer's Rendered view.
2. Level 2: conditional blocks and variants, checked at publish and served by Python.
3. Variants on the data plane.

A store schema change adds `sql_template` and `sql_variants` to query versions, and the two new tables.

## Consequences

- **Optional filters get their own SQL each,** so the database can use an index for the filter that was given. The
  `IS NULL OR` pattern keeps working.
- **A sort order picked by the caller** is one query, not several, and safe, because the author wrote every
  `ORDER BY`.
- **Shared SQL is written once,** and per-environment names come from each server, so `config promote` needs no edits.
- **dbt users** can paste SQL that uses `var()` and macros, and ADR 0038's imports gain a way to keep conditional SQL.
- **The rule has to be learned:** values go in as `:name`, never `{{ }}`. The `invalid_template` error says so, on the
  line where it happens.
- **More to check at publish:** up to 16 variants instead of one. Plan checks and masking scale with that.
- **The data plane forwards** templated queries with variants until phase 3.

## Alternatives considered

- **Keep `(:p IS NULL OR col = :p)` and document it.** No new surface, but it keeps the poor query plans and gives no
  sort order or shared SQL.
- **A structured `filters` field** (`[{"param": "region", "sql": "region = :region"}]`) instead of a template. Safer
  to parse, but it's a format of ours to learn, and it can't express sorting or shared SQL. Jinja is the standard the
  people writing these queries already know.
- **Render per call with escaping** (`{{ region | sqlquote }}`). Escaping rules differ per database and per driver
  setting, and it still makes every call's SQL different, so masking, plan checks and the data plane can't check it
  ahead. Rejected.
- **Rewrite the SQL with sqlglot per call** to drop unused filters. Clever, but the SQL that runs isn't text anyone
  wrote or reviewed, and it depends on sqlglot parsing every dialect correctly. Rejected.

## Open questions

- Should `ref()` and `source()` be defined, mapping dbt names to relations through `sql_variables`, so more dbt SQL
  pastes as is (ADR 0038)?
- Is 16 variants the right cap, and should a server setting raise it?
- Should a macro or variable change offer to re-render every out-of-date query in one step, as a reviewed batch?
