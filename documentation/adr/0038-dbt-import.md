# ADR 0038: Import a dbt project: its analyses become saved queries, its docs become descriptions

- **Status:** Proposed (2026-12-12)
- **Date:** 2026-12-12
- **Backlog:** #111; also closes #86's open "dbt docs import".
- **Builds on:** the Spring Data repository import (`springimport.py`, new in 0.57) for the shape of an importer,
  [ADR 0034](0034-typed-result-columns.md) (typed result columns), configuration as code (#97: `config diff` and
  `config apply`) and descriptions for agents (#86).

## Context

Many data teams already keep their SQL in a dbt project. dbt compiles it, tests it, documents it and builds the
warehouse's tables and views from it. A team that wants that data behind an API today has two options:

- **Save a query over a table dbt built**, such as `SELECT ... FROM analytics.fct_orders WHERE region = :region`. This
  works now with no integration. But the API's SQL lives in QueryAPIGate, away from the dbt project it depends on.
  dbt can't see it, and it can't use `ref()`, so it names schemas by hand. Renaming a model breaks it silently.
- **Copy the docs by hand.** dbt already holds a description for every model and column. QueryAPIGate needs the
  same descriptions for agents (#86), and today they are written a second time in the schema browser, or imported
  from database comments only if dbt's `persist_docs` happened to write them.

dbt has a natural home for an API's SQL: **analyses**. These are SQL files under `analyses/` that dbt compiles
(resolving `ref()`, `source()` and macros) but never runs. A parameter marker such as `:region` is plain text to
Jinja, so it survives compiling unchanged:

```sql
-- analyses/api/orders_by_region.sql
select order_id, customer_id, amount, ordered_at
from {{ ref('fct_orders') }}
where region = :region
order by ordered_at desc
```

After `dbt compile` (dbt Core or dbt Cloud), `target/manifest.json` holds each analysis's compiled SQL, its
description, its `meta` and `tags`, its columns' descriptions, and the models and sources it depends on. The same
file holds every model's and source's descriptions and their relation names (`"analytics"."fct_orders"`). That one
file is enough to import from, with no dbt installation, no warehouse access and no Python package from dbt.

## Decision

### 1. One importer, reading `manifest.json`, writing a configuration file

`queryapigate import-dbt CONNECTION MANIFEST [--out FILE] [--collection NAME] [--prefix TEXT] [--select TAG]
[--no-check]`, and `POST /api/v1/connections/{name}/import-dbt` with the manifest as the body. It writes a
configuration file, as `import-spring-repository` and generate-queries do. **Nothing is saved by the import itself:**
the team reads the file, then runs `queryapigate config diff FILE` and `queryapigate config apply FILE`, which keep the
usual review, versioning, publishing and audit. Its first lines report every analysis that was imported or skipped,
and why.

The importer reads the manifest as JSON with the standard library only. It accepts the manifest schema versions of the
dbt releases still supported when it is built (v10 to v12 today; `metadata.dbt_schema_version`), and refuses others
with a clear error rather than guessing.

### 2. Which analyses become saved queries

An analysis is imported when it has the `queryapigate` tag (`--select` names another tag). The rest of the project is
ignored. Each imported analysis becomes one saved query:

| Saved query field | From the manifest |
|---|---|
| `name` | `meta.queryapigate.name`, else the analysis's name; with `--prefix` before it |
| `sql` | `compiled_code` |
| `description` | the analysis's `description` |
| `parameters` | `meta.queryapigate.parameters`, the same rules a saved query takes (`type`, `required`, `default`, `enum`, `min`, `max`, ...) |
| `columns` | the analysis's columns: name and `data_type` give typed result columns (ADR 0034) |
| `mask` | `meta.queryapigate.mask`, and a column whose `meta` has `pii: true` gets `hash` unless the analysis says otherwise |
| `collection`, `cache_ttl`, `tags`, `keyset` | from `meta.queryapigate`, or `--collection` |

A `:name` in the compiled SQL that `parameters` doesn't type is still a parameter: typed as `str`, with a problem
reported on its line. A parameter in `parameters` that the SQL never uses is a
problem too.

**Skipped, with a reason on its line:** an analysis that wasn't compiled (`dbt parse` writes a manifest without
`compiled_code`; the importer says to run `dbt compile`), one disabled in its config, and one whose compiled SQL
writes (`INSERT`, `UPDATE`, `DELETE`, `MERGE`, DDL), since an imported query only reads.

### 3. The compiled SQL must match the connection

dbt compiles for one target: the database, schemas and SQL dialect of that profile. The importer checks:

- **The dialect.** `metadata.adapter_type` must fit the connection's type: `postgres` and `redshift` for a PostgreSQL
  connection, `mysql` for MySQL or MariaDB, `duckdb`, `clickhouse`, `trino`, `sqlite`. Snowflake, BigQuery,
  Databricks and others need a JDBC connection, which is experimental. A mismatch is an error, not a warning.
- **The tables.** With `check` (the default), every relation the analysis depends on is looked up in the connection's
  catalogue, as the Spring import looks up its tables. A relation that isn't there usually means the manifest was
  compiled for another target, such as a developer's own schema. The import reports it on that query's line. The
  docs say to compile against the production target (`dbt compile --target prod`).

Lineage is used for this check only. Who may call an imported query is decided as for any query: by the keys and
roles granted its collection, and their `allowed_tables`.

### 4. dbt's docs become descriptions

The file's `descriptions` section is filled for the connection from the models and sources the imported analyses
depend on (`--all-docs`: every model and source in the manifest): a table's description and each column's. Relation
names map to the connection's schema and table names. Descriptions already in the store that the manifest doesn't
mention are kept, as `config apply` keeps what a file leaves out. This closes #86's open "dbt docs import". Agents then
see dbt's own wording in `list_tables`, the data dictionary resource and each tool's output schema.

### 5. Updating after a dbt change

A dbt change is imported the same way again, usually in the dbt project's own CI:

```bash
dbt compile --target prod
queryapigate import-dbt warehouse target/manifest.json --out qag/dbt.yaml
queryapigate config diff qag/dbt.yaml
queryapigate config apply qag/dbt.yaml
```

A query whose compiled SQL changed gets a new version, published, as `config apply` publishes every query it changes.
A team that wants a review before an API changes reviews the diff, or applies to a staging server first (`config
promote`). An analysis that was removed or untagged is reported by `config diff` as a query the file no longer holds. It
isn't deleted unless the file is applied with `--prune`, as for every kind.

### 6. Fresh results after `dbt run` (optional)

A query with a `cache_ttl` can serve a result from before the latest `dbt run` until the entry expires. Today the only
way to clear it is the whole workspace's cache (`DELETE /api/v1/cache/entries`). This ADR adds a filter,
`DELETE /api/v1/cache/entries?query=NAME`, repeatable, so a dbt job's last step can clear exactly the queries over the
models it rebuilt. Like the clear it extends, it needs `cache.write` and isn't audited.

### 7. Experimental

The importer is listed in `experimental.py` as `dbt_import`: which manifest versions are read, the `meta.queryapigate`
keys, and how dbt types map to typed result columns may change before it graduates. The saved queries it makes are
ordinary saved queries, under the usual promise.

### 8. To verify before it is accepted

A short spike, against real dbt 1.8, 1.9 and 1.10 projects (jaffle_shop and one with sources, ephemeral models and
macros):

- that `analyses` accept `config.meta` and `config.tags`, and column `data_type`, in every supported version;
- that `:name` markers survive `dbt compile` on each adapter we map, including inside Jinja `{% if %}` blocks;
- that an ephemeral model's CTE is inlined into `compiled_code`, so the imported SQL runs on its own;
- the size of a large project's manifest (often tens of MB), and the API route's body limit for it.

## Consequences

- **A team keeps an API's SQL in its dbt project,** with `ref()`, macros, review, tests and docs, and gets a governed
  REST endpoint and MCP tool from it: keys, roles, masking, rate limits, caching, audit.
- **dbt's descriptions reach agents** with no second copy to maintain.
- **Renaming a model shows up at import time,** as a changed query in `config diff`, not as a broken API in production.
- **A third importer to maintain** beside generate-queries and the Spring import, and a dependency on dbt's manifest
  format, which changes about once a year. The schema-version check makes a new format fail loudly.
- **The biggest dbt warehouses** (Snowflake, BigQuery, Databricks) are only reachable today through the experimental
  JDBC connection type, so the importer is most useful first on PostgreSQL, Redshift, DuckDB, ClickHouse and Trino.

## Alternatives considered

- **Serve dbt models directly, with no saved SQL:** a list and a lookup API per model. That's generate-queries over
  dbt's tables, which works today. It can't express the filters, joins and shape an API needs, which is why analyses
  are the source here. The docs will say to use both.
- **A dbt package of macros** (`{{ qag.param('region', 'str') }}`) to type parameters inline in the SQL. More dbt-native,
  but it makes the project depend on a package of ours, and the types are already expressible in `meta`. It can be
  added later without changing the manifest format we read.
- **Run `dbt compile` from QueryAPIGate.** It would need dbt, the adapter and the warehouse credentials inside the
  gateway. Reading the manifest the team's CI already produces needs none of that.
- **Write each API back into dbt as an `exposure`,** so dbt's lineage graph shows the APIs over each model. Useful, and
  left as an open question: it writes into the team's repository, which an importer otherwise never does.
- **dbt's Semantic Layer (MetricFlow)** serves metrics over an API of its own in dbt Cloud. It answers metric queries,
  not arbitrary SQL with keys, masking and MCP; the two can sit side by side.

## Open questions

- Should `import-dbt` also write a dbt `exposures:` YAML for the imported APIs (above), as a separate output the team
  can commit?
- Should column descriptions on the analysis itself be stored as the saved query's response descriptions, separately
  from the table descriptions, for MCP tools' output schemas?
- dbt Cloud: fetch the manifest of the latest production run through its Administrative API, given an account, job and
  token, so a team without its own CI step can import on a schedule?
