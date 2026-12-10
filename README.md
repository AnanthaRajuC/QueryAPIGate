# QueryAPIGate

[![CI](https://github.com/AnanthaRajuC/QueryAPIGate/actions/workflows/ci.yml/badge.svg)](https://github.com/AnanthaRajuC/QueryAPIGate/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/AnanthaRajuC/QueryAPIGate/branch/main/graph/badge.svg)](https://codecov.io/gh/AnanthaRajuC/QueryAPIGate)
[![PyPI](https://img.shields.io/pypi/v/queryapigate.svg)](https://pypi.org/project/queryapigate/)
[![PyPI downloads](https://img.shields.io/pypi/dm/queryapigate.svg)](https://pypi.org/project/queryapigate/)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/LICENSE)
![Python](https://img.shields.io/badge/python-3.11%2B-blue)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/AnanthaRajuC/QueryAPIGate/badge)](https://scorecard.dev/viewer/?uri=github.com/AnanthaRajuC/QueryAPIGate)
[![SLSA 2](https://slsa.dev/images/gh-badge-level2.svg)](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/SECURITY.md#slsa-level)

### Turn SQL into governed data access: REST APIs for your apps, MCP tools for your AI agents.

[**Full documentation**](https://AnanthaRajuC.github.io/QueryAPIGate/)

<p align="center">
  <a href="https://www.youtube.com/watch?v=WWImFj4m95o">
    <img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/demo-thumbnail.png" alt="Watch the demo: saved SQL queries as REST endpoints, scoped API keys, and the Move preview showing which keys gain or lose access" width="640">
  </a>
  <br>
  <sub>Every feature, one by one: <a href="https://youtu.be/cTkv6smFtWA"><b>the full walkthrough</b></a> (6 minutes, in chapters)</sub>
</p>

<p align="center">
  <a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/queryapigate-architecture.gif">
    <img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/queryapigate-architecture.gif"
         alt="One governed gate between your databases and everything that asks them for data: apps and partners, dashboards, AI agents, people and pipelines come in through five front doors - REST endpoints (with a Rust data plane), live events, the MCP server, the Management API, exports and the CLI - and every call passes the same governed core (identity, policy, execution) before it reaches PostgreSQL, MySQL, SQLite, DuckDB, ClickHouse, MongoDB, the experimental Trino, H2 and JDBC, files through DuckDB, or deliveries to object storage. The core asks an identity provider, a secret provider and shared state for keys, limits and credentials, and reports counts, timings and audit entries to logs, traces, metrics, audit sinks and the run store" width="820">
  </a>
  <br>
  <sub>Every front door runs the same checks, so an AI agent's call is governed exactly like an app's. Write the SQL once; it's a REST endpoint, an MCP tool, a live event stream and a scheduled export.</sub>
</p>

<p align="center">
  <a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/what-happens-to-every-request.gif">
    <img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/what-happens-to-every-request.gif"
         alt="What happens to every request, one partner call followed through eight stages: identify the caller, apply its limits, check the grant, validate parameters, guard the SQL, run it, mask and format, record it - a stage that fails stops the call with a typed error code" width="820">
  </a>
  <br>
  <sub>One path for REST, MCP, events and exports. A stage that fails stops the call with a typed error code - except recording, which never blocks the response.</sub>
</p>

**QueryAPIGate** is a self-hosted gateway between your databases and everything that asks them for data. Save a SQL
query once, and it is both:

- **a REST endpoint** for apps, partners and pipelines: versioned, with typed, injection-safe parameters, returned as
  JSON, NDJSON, XML, YAML, CSV, TSV, Excel or Parquet;
- **an MCP tool** for AI agents: self-describing, with the same parameters, so an agent calls your query instead of
  getting a database connection.

Both go through one governed core: the same keys and grants, column masking, rate limits and audit log. An agent's
call is checked exactly like an app's, and the limits live in the gateway, where no prompt can talk its way around
them. It queries PostgreSQL, MySQL and MariaDB, SQLite, DuckDB, ClickHouse and MongoDB - Trino, H2 and JDBC too,
experimentally - and Parquet, CSV and JSON files on disk, S3, GCS or the web through DuckDB, with no controller,
repository layer, pagination, auth or serialization code to write. An optional Rust data plane serves the hot path.

Write SQL. Configure the query. Apply access controls. Get an API - and an MCP tool.

~~~bash
$ curl 'http://127.0.0.1:5000/q/example_film_search?text=Harbor&page_size=2' -H 'X-API-Key: demo-key'
[{"film_id":48,"title":"Broken Harbor","category":"Action","rating":"PG-13"},{"film_id":44,"title":"Electric Harbor","category":"Documentary","rating":"G"}]

$ curl 'http://127.0.0.1:5000/q/example_top_films?top_n=2&category=Comedy&format=csv' -H 'X-API-Key: demo-key'
title,category,rating,rentals,rank
Electric Signal,Comedy,PG,977,1
Crimson Garden,Comedy,PG-13,631,2
~~~

The same saved query, called by an AI agent over MCP with the official MCP Python SDK
([the whole script](how-to/24-let-an-agent-call-your-queries-via-mcp.md)):

~~~python
async with streamablehttp_client('http://127.0.0.1:5001/mcp', headers={'X-API-Key': 'demo-key'}) as (r, w, _):
    async with ClientSession(r, w) as session:
        await session.initialize()
        result = await session.call_tool('example_film_search', {'text': 'Harbor', 'page_size': 2})
        print(result.structuredContent['rows'])
# [{'film_id': 48, 'title': 'Broken Harbor', 'category': 'Action', 'rating': 'PG-13'}, {'film_id': 44, 'title': 'Electric Harbor', 'category': 'Documentary', 'rating': 'G'}]
~~~

<p align="center">
  <a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/run-sql.png">
    <img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/run-sql.png"
         alt="The QueryAPIGate Console's API Designer: a joined SQL query with a bound :min_rentals parameter running against the example SQLite connection, the schema browser beside it and paginated results below" width="820">
  </a>
  <br>
  <sub>The built-in Console at <code>/console</code>: write SQL with completion and a schema browser, run it, then save it as an API - no separate tool to install.</sub>
</p>

More of the Console - Home, connections, keys and roles, history, the audit log, metrics, alerts, the access
map - screen by screen: [**a tour of the Console**](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/SCREENSHOTS.md).


## Contents

- [Why QueryAPIGate](#why-queryapigate)
- [Features](#features)
- [Install](#install) · [Quick start](#quick-start) · [Saving a query as an endpoint](#saving-a-query-as-an-endpoint) ·
  [Giving it to an AI agent](#giving-it-to-an-ai-agent)
- [Try it with Docker](#try-it-with-docker) · [How it's built](#how-its-built)
- [Documentation](#documentation)
- [Contributing](#contributing) · [Security](#security) · [License](#license) · [Contact](#contact)

---

## Why QueryAPIGate

Two problems, one answer.

**Apps.** Valuable SQL sits in reports, dashboards, ETL jobs and application code, with no way to a REST endpoint
except a backend service written around each query. QueryAPIGate makes the query itself the API: a versioned endpoint
with typed parameters, governed by who may call it, how often and what they may see - and the same query is also a
live event stream and a scheduled export.

**AI agents.** An agent that needs production data usually gets a database connection, and with it every table and
every write the connection allows, limited only by what its prompt tells it. QueryAPIGate gives the agent governed
tools instead: the saved queries its key may call, read-only ad-hoc SQL, and writes that wait for a person's approval.
None of that is the agent's to change - it is enforced in the gateway, not asked of the model.

One governed core, two surfaces: REST for your apps, MCP for your agents.

It doesn't replace an application backend; it removes the boilerplate when the requirement is "expose this query
safely". Use cases, how it compares to PostgREST, Hasura and others, and the thinking behind it:
[why QueryAPIGate](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/WHY.md).

## Features

- **[Saved, versioned queries as endpoints](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#save-a-query)** - `GET /q/<name>`, typed and
  injection-safe parameters (lists for `IN (:ids)` too), drafts and publishing, deprecation and sunset, run history.
- **[What an API in production does](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#cursor-pagination)** - cursor pagination, gzip,
  `Idempotency-Key` on writes, a readiness check, RFC 9457 problem details on request, and
  [response caching](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#response-caching) shared through Redis.
- **[A governed MCP server for AI agents](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/MCP.md)** - saved queries as self-describing tools,
  read-only ad-hoc SQL, masking-aware schema discovery, OAuth sign-in, and write tools that wait for a person's
  approval - the same grants, masking and audit as every other caller.
- **[Scoped API keys, roles and collections](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#authentication-and-permissions)** - per
  connection, per query or per collection; expiry, IP allow-lists, rate limits with bursts, quotas, table allow-lists.
- **[Limits that protect the database](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#a-saved-querys-own-limits)** - a saved query's own
  `max_concurrent` and `rate_limit` across every caller, and every query's share of the connections and threads, so one
  slow query can't stall the rest.
- **[Named administrators and SSO](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#administrators-and-admin-roles)** - admin roles and
  tokens, Console sign-in through your identity provider, signed-in users' JWTs.
- **[Workspaces](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#workspaces)** (experimental) - several teams on one server,
  each running its own connections, queries and keys, and administering nothing of another's.
- **[Column masking](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#column-masking)** - hash, mask or drop what a caller mustn't see, traced
  through the SQL to the source column.
- **[Databases, lakehouses and files](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/DATABASE_CONNECTION_CONFIGURATION.md#support-matrix)** -
  PostgreSQL, MySQL and MariaDB, SQLite, DuckDB, ClickHouse and MongoDB, with YugabyteDB, PgBouncer and FerretDB tested
  as what they stand in for; Trino for Iceberg, Delta and Hive tables, H2 and JDBC (experimental); Parquet, CSV and JSON
  on S3, GCS, R2 or disk.
- **[A Rust data plane](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/DEPLOYMENT.md#a-rust-data-plane-in-front-of-q)** - in the image
  and the Helm chart, in front of `/q/`: serves saved-query reads, cached ones included, at 3-9 times Python's
  calls a second per core, under the same keys, limits and history, and hands Python everything else.
- **[Eight output formats, and streaming](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#streaming-exports)** - JSON, NDJSON, XML, YAML, CSV,
  TSV, Excel and Parquet; whole results streamed from the database cursor.
- **[Exports to object storage](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#exports-to-object-storage)** - scheduled, incremental, to
  S3, GCS, R2 or a folder.
- **[Live events](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#live-events-server-sent-events)** - every run as it happens, per key, with
  resume; and [live queries](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#live-queries) (experimental), a result pushed again when the data
  behind it changes, through QueryAPIGate or reported by Debezium.
- **[A tamper-evident audit log](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#audit-log)** - a signed hash chain, streamed to your SIEM.
- **[Observability](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#observability)** - Prometheus metrics, OpenTelemetry tracing, alerts that
  clear themselves, a Grafana dashboard, a [security posture](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#security-posture) page, and a
  [ClickHouse run store](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/DEPLOYMENT.md#a-clickhouse-run-store) for billions of runs.
- **[Query plan checks](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#query-plan-checks)**,
  **[generated queries](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#generated-queries)** and
  **[Spring Data import](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#spring-data-repositories-imported)** (experimental) - a full scan
  found when a query is published, not under load; a table's list and lookups written from its indexes; a repository's
  `findBy...` methods and `@Query`s read from its Java source - the way to
  [move a Spring Data repository](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/69-move-a-spring-data-repository.md).
- **[Configuration as code](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#configuration-as-code)** and
  **[secrets from files, Vault, OpenBao and AWS](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#secrets-from-files-and-secrets-managers)**.
- **[OpenAPI and Postman](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#interactive-documentation)** - every saved query a typed endpoint in
  `/openapi.json` and `/docs`, its rows typed too ([typed result columns](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#typed-result-columns),
  experimental) - enough to [generate a typed client](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/68-generate-a-typed-client.md).
- **[Docker, Helm and several instances](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/DEPLOYMENT.md)** - one PostgreSQL store, Redis (or Valkey,
  Dragonfly, Garnet) for shared limits and the cache; [signed releases with SLSA provenance](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/SECURITY.md#verify-a-release).

Every feature in detail: [features](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/FEATURES.md). Every setting:
[configuration](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/CONFIGURATION.md).

## Install

~~~bash
pip install "queryapigate[postgres]"         # pick the drivers you need: mysql, postgres, clickhouse, duckdb, mongo, trino, h2
# or every driver:                      pip install "queryapigate[all]"
~~~

What a deployment turns on has an extra of its own: `redis` (shared limits and cache), `mcp` (the MCP server), `otel`
(tracing), `aws` (Secrets Manager and RDS IAM), `server` (gunicorn).

SQLite needs no extra driver. H2 and generic JDBC connections (`queryapigate[h2]`) also need a Java runtime; H2's own
driver jar is bundled, a JDBC connection to another vendor brings its own. DuckDB (`queryapigate[duckdb]`) needs no
external runtime either - it's a native Python extension, same as SQLite. `queryapigate[encryption]` adds
[encryption at rest](documentation/API.md#encryption-at-rest-for-connection-passwords) for connection passwords -
only needed if you set `QUERYAPIGATE_ENCRYPTION_KEY`.
From a clone: `pip install -e ".[dev]"`. Or use Docker - see [below](#try-it-with-docker).

## Quick start

Fastest: `queryapigate examples load && queryapigate serve` installs worked [example APIs](documentation/EXAMPLES.md) -
reporting, dashboard, export and partner, a role spanning two of them, and an example team's own workspace - and
`queryapigate examples unload` removes them again. Loading them creates a real API key per scenario, which also means
the server now requires a key for every request - set `QUERYAPIGATE_API_KEY` yourself first so you have an admin key
on hand for ad-hoc SQL too:

~~~bash
QUERYAPIGATE_API_KEY=demo-key queryapigate examples load    # also prints one scoped key per scenario - store them now
QUERYAPIGATE_API_KEY=demo-key queryapigate serve             # http://127.0.0.1:5000
~~~

The examples come with a small generated `examples` database (films, customers and rentals), so you can also run ad-hoc SQL
straight away:

~~~bash
curl -X POST 'http://127.0.0.1:5000/execute_sql?page_size=3' -H 'X-API-Key: demo-key' -H 'Content-Type: application/json' \
     -d '{"sql": "SELECT film_id, title, rating FROM film WHERE film_id > :min", "params": {"min": 10}, "connection_name": "examples"}'
~~~

Open <http://127.0.0.1:5000/docs> for the interactive API reference, or <http://127.0.0.1:5000/console> for the
admin UI to manage connections and saved queries and run ad-hoc SQL without leaving the browser.

For your own databases, run `queryapigate init` in an empty folder: it creates `queryapigate.db` with an
inactive template connection for every supported database type. Edit them (admin UI, or `PATCH
/api/v1/connections/<name>`), set `"active": true`, and start the server there.

## Saving a query as an endpoint

This uses the `examples` connection that `queryapigate examples load` sets up:

~~~bash
curl -X POST http://127.0.0.1:5000/api/v1/queries -H 'X-API-Key: demo-key' -H 'Content-Type: application/json' -d '{
  "name": "film_by_id",
  "sql": "SELECT * FROM film WHERE film_id = :id",
  "parameters": {"id": {"type": "int", "min": 1, "max": 60, "description": "Film id"}},
  "connection_name": "examples",
  "author": "me", "description": "Look up a film",
  "publish": true
}'

curl 'http://127.0.0.1:5000/q/film_by_id?id=7&format=yaml' -H 'X-API-Key: demo-key'
curl 'http://127.0.0.1:5000/q/film_by_id?id=0' -H 'X-API-Key: demo-key'
# {"error": "Invalid parameters: id must be at least 1", "errors": {"id": "must be at least 1"}}
~~~

Rules: `type` (`int`, `float`, `str`, `bool`, and experimental `list` for `IN (:ids)`), `default`, `required`, `enum`,
`min`/`max`, `min_length`/`max_length`, `pattern` and `description` - see
[the API reference](documentation/API.md#parameter-rules).

`POST /api/v1/queries/film_by_id/versions` adds version 2 - a draft until published (`"publish": true`, or
`POST .../publish`); `DELETE /api/v1/queries/film_by_id/versions/1` removes one version. Publishing a query on
PostgreSQL or MySQL also checks its plan, and the answer says if it reads a big table whole
([query plan checks](documentation/API.md#query-plan-checks), experimental).

Add `"cache_ttl": 60` to cache a response for that many seconds (`X-Cache: HIT`/`MISS`, `ETag`, `Cache-Control`) -
opt-in, and never used for a query that writes. With Redis the cache is shared by every instance, and the Rust data
plane answers its hits itself. See [Response caching](documentation/API.md#response-caching). `"keyset": ["film_id"]`
pages by a cursor instead of an offset ([cursor pagination](documentation/API.md#cursor-pagination)).

## Giving it to an AI agent

The query you just saved is already an MCP tool. Start the MCP server beside the REST one - the same home, keys and
history:

~~~bash
pip install "queryapigate[mcp]"
QUERYAPIGATE_API_KEY=demo-key queryapigate mcp               # http://127.0.0.1:5001/mcp
~~~

Point any MCP client that speaks Streamable HTTP at `http://127.0.0.1:5001/mcp`, with an `X-API-Key` header. Give the
agent a scoped key of its own, not the admin one. It sees `film_by_id` as a tool, plus `list_tables`, `describe_table`
and `execute_sql` if its key may reach the `examples` connection. What it can and can't do:

- ad-hoc SQL over MCP is always read-only, whatever the key may do over REST;
- a query that writes is a tool only if its author allowed agents to write with it, and a person approves each write;
- masking, rate limits, quotas and the audit log apply exactly as they do over REST;
- `"mcp": false` on a saved query keeps it away from agents while it still serves REST;
- hosted AI clients can sign their users in with OAuth instead of holding a key.

Step by step: [let an agent call your saved queries](how-to/24-let-an-agent-call-your-queries-via-mcp.md). Every tool,
setting and limit: [the MCP server](documentation/MCP.md).

## Try it with Docker

Every release is published for `linux/amd64` and `linux/arm64`, signed:

~~~bash
docker run -p 5000:5000 -v queryapigate-data:/data -e QUERYAPIGATE_API_KEY=change-me ghcr.io/anantharajuc/queryapigate:latest
~~~

Or start it in front of a PostgreSQL database seeded with sample films, with
[`docker-compose.yml`](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/docker-compose.yml):

~~~bash
docker compose up --build
curl -H 'X-API-Key: demo-key' 'http://127.0.0.1:5000/q/films_by_rating?rating=PG&max_length=90'
~~~

Open <http://127.0.0.1:5000/docs>, paste `demo-key` into the box at the top, and both saved queries are there as
endpoints; `docker compose down -v` cleans up.

The image also carries the Rust data plane, off unless you start it
([try the Rust data plane](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/64-try-the-rust-data-plane.md)).
The image tags, volumes and a real deployment - TLS, secrets, backups, Prometheus and Grafana, several instances,
Kubernetes: [deployment](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/DEPLOYMENT.md).

## How it's built

Which part of the code does what. Dashed lines lead to what you turn on when you need it: Redis, the ClickHouse run
store, a secret provider, the outputs. The Rust data plane is optional too; without it, callers reach the Python
server directly.

```mermaid
flowchart TB
  subgraph callers["Who asks"]
    direction LR
    apps(["Apps, partners, pipelines"])
    people(["People: Console, CLI"])
    cdc(["Debezium Server"])
    agents(["AI agents"])
  end

  dp["<b>Rust data plane</b> · optional<br/>serves /q/ reads on PostgreSQL<br/>and MySQL; forwards the rest"]

  subgraph doors["Python front doors: one package, three processes"]
    direction LR
    serve["<b>queryapigate serve</b> · app.py<br/>REST /q/, Management API,<br/>Console, CDC ingest, /metrics"]
    mcp["<b>queryapigate mcp</b> · mcp_server.py<br/>saved queries as MCP tools"]
    events["<b>queryapigate events</b><br/>events.py, live.py<br/>SSE streams, live queries"]
  end

  subgraph core["Governed core: the same path for every door"]
    direction LR
    identify["<b>1 Identify</b><br/>apikeys.py<br/>jwtauth.py"]
    limit["<b>2 Limit</b><br/>ratelimit.py<br/>limits.py, quotas.py"]
    check["<b>3 Grant, parameters</b><br/>params.py<br/>sqltools.py"]
    run["<b>4 Run</b><br/>engine.py<br/>runners.py"]
    shape["<b>5 Mask, cache</b><br/>masking.py<br/>cache.py"]
    record["<b>6 Record</b><br/>history.py<br/>auditchain.py"]
    identify --> limit --> check --> run --> shape --> record
  end

  dbs[("<b>Your databases</b><br/>PostgreSQL, MySQL, SQLite,<br/>DuckDB, ClickHouse, MongoDB,<br/>files on disk, S3, GCS;<br/>Trino, H2, JDBC experimental")]
  redis[("<b>Redis</b>, optional<br/>shared rate limits<br/>and response cache")]
  secrets["<b>Secrets</b> · secretrefs.py<br/>env, files, Vault, AWS"]
  meta[("<b>Metadata store</b> · db.py<br/>SQLite or PostgreSQL:<br/>keys, queries, audit log")]
  runs[("<b>Run store</b> · runstore.py<br/>ClickHouse, optional")]
  out["<b>Out</b><br/>exports, webhooks,<br/>SIEM, metrics, traces"]

  apps --> dp
  people --> dp
  cdc --> dp
  agents --> mcp
  dp -- "the rest, forwarded" --> serve
  serve --> core
  mcp --> core
  events --> core
  dp -- "hot /q/ reads" --> dbs
  dp -.- redis
  core -- "queries" --> dbs
  core -.- redis
  core -.- secrets
  core -- "runs, audit" --> meta
  core -.-> runs
  core -.-> out
```

- **One governed core.** The REST server, the MCP server and the events server are separate processes of one Python
  package, and every query any of them runs goes through the same six steps. An agent's tool call is checked exactly
  as an app's request is.
- **The Rust data plane** is optional and sits in front of the Python server. It answers saved-query reads on
  PostgreSQL and MySQL itself, from plans Python publishes: the same key checks and masking, and with Redis the same
  rate-limit buckets. Anything it can't vouch for, it forwards unchanged ([ADR 0028](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/adr/0028-rust-data-plane-prototype.md),
  [ADR 0030](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/adr/0030-shipping-the-data-plane.md)).
- **Its own state** is one metadata store, SQLite or PostgreSQL, holding connections, saved queries, keys, roles and
  the audit log. Redis shares rate limits and the response cache across instances, and both runtimes use it. The run
  store moves run history to ClickHouse for high call rates
  ([ADR 0029](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/adr/0029-clickhouse-run-store.md)).

## Documentation

The [documentation site](https://AnanthaRajuC.github.io/QueryAPIGate/) has all of it; on GitHub:

| | |
|---|---|
| **Start** | [Installation and setup](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/INSTALLATION_AND_SETUP.md) · [Configuration](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/CONFIGURATION.md) · [Example APIs](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/EXAMPLES.md) · [How-to guides](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/how-to.md) |
| **Reference** | [API](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md) · [MCP server](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/MCP.md) · [Database connections](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/DATABASE_CONNECTION_CONFIGURATION.md) · [Query metadata](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/QUERY_METADATA_MANAGEMENT.md) · [Features](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/FEATURES.md) |
| **Run it** | [Deployment](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/DEPLOYMENT.md) · [Performance](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/PERFORMANCE.md) · [Technology stack](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/TECHNOLOGY_STACK.MD) · [A tour of the Console](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/SCREENSHOTS.md) |
| **Security** | [Security policy](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/SECURITY.md) · [Threat model](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/THREAT_MODEL.md) · [Where data goes](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/DATA_PROTECTION.md) |
| **Project** | [Why QueryAPIGate](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/WHY.md) · [Changelog](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/CHANGELOG.md) · [Roadmap](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/BACKLOG.md) · [Architecture decisions](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/adr/README.md) |

## Contributing

Contributions are welcome - database drivers, security, performance, the Console, documentation, tests. Please read
[CONTRIBUTING.md](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/CONTRIBUTING.md) first: the development setup, the tests, and how a change gets in.

## Security

Report a vulnerability privately - see [SECURITY.md](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/SECURITY.md), which also has the hardening checklist for a
deployment and how to verify a release.

## Third-party components

The wheel bundles the [H2 Database](https://h2database.com) JDBC driver (MPL 2.0 / EPL 1.0). The example data is generated
locally by `queryapigate examples load`; no third-party datasets are included.

## License

QueryAPIGate is open source, under the
[Apache License, Version 2.0](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/LICENSE) (`Apache-2.0`)
© Anantha Raju C - see [NOTICE](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/NOTICE). Use it, modify it and
redistribute it, commercially or not, under that license's terms.

Earlier versions: 0.39.0 onward is Apache-2.0; 0.7.0 to 0.38.0 were released under the Functional Source License,
Version 1.1, MIT Future License (`FSL-1.1-MIT`), and versions up to 0.6.1 under MIT. A copy you already obtained keeps
the license it came with.

## Contact

Anantha Raju C - [@anantharajuc](https://twitter.com/anantharajuc) - arcswdev@gmail.com

Project link: <https://github.com/AnanthaRajuC/QueryAPIGate>
