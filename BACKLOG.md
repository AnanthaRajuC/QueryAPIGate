# Backlog

Work that has been discussed but not built, in priority order (highest first). This is a planning
document, not a promise - items move, merge, or drop as the project's needs become clearer. See
[CHANGELOG.md](CHANGELOG.md) for what has already shipped.

Each item has an **Impact** (why it matters for a production-grade, multi-user deployment) and, where the
sizing isn't obvious, a **Notes** line on approach and what it can reuse from the existing code.

## Milestone: 1.0

1.0 is a promise, not a feature count. It freezes the surfaces CHANGELOG.md's "Versioning and compatibility"
section already lists: REST endpoints and response shapes, CLI commands and flags, environment variables, the
on-disk storage format, API-key/role grant fields, the saved-query definition format, and the MCP tool
contract. After 1.0, breaking any of them needs 2.0. The aim is to make the breaking changes that are cheap now
*before* the freeze, and to give anything still moving an explicit "experimental" status so it isn't frozen
by accident.

**Ship before the freeze** (breaking changes or contract decisions, cheap now, expensive after):

| Item | Why before 1.0 |
|---|---|
| ~~#61 One governed core for every front door~~ (shipped) | Applying rate limits to MCP calls, and accepting JWT there, changes MCP behaviour |
| ~~#62 Ad-hoc SQL runs in history and events~~ (shipped) | Touches the history schema and `GET /history` response shapes |
| ~~#59 Dedicated event log (*storage decision only*)~~ (decided: [ADR 0002](documentation/adr/0002-event-ids.md)) | Decides where event ids come from; the full event log can ship later |
| ~~#69 Consistent error format~~ (shipped) | `detail` just changed in 0.12.0; settle the error shape once |
| ~~#70 Decide 1.0's deployment shape~~ (decided: several instances supported, #55-#58 shipped) | Single instance + PostgreSQL store, or multi-instance (#55-#57); don't promise it implicitly |
| ~~#74 Respect a saved query's own `LIMIT`~~ (shipped) | A behaviour change to `/q` and `/execute_sql` results; better made before results are a frozen contract |
| ~~#72 Management API v1 (`/api/v1`)~~ (shipped; legacy routes removed) | Otherwise 1.x has to carry `/list_files`, `/save_sql_to_file` and the other legacy management routes as its contract |

**Needed for 1.0 to be a credible promise:**

| Item | What |
|---|---|
| ~~#64 Experimental features label~~ (shipped) | A documented way to ship outside the freeze; live events are the first candidate |
| ~~#65 Upgrade guarantee and upgrade CI~~ (shipped) | Every 0.x store upgrades automatically or refuses with a clear message |
| ~~#66 Database support matrix~~ (shipped) | Tier 1 vs experimental database types |
| ~~#67 Deprecation policy~~ (shipped) | How long a 1.x deprecation lives before 2.0 removes it |
| ~~#68 Supported Python versions~~ (shipped: 3.11+) | Raise the floor from 3.9 (end of life since October 2025) |
| ~~#71 PostgreSQL-store backup and restore~~ (shipped) | Documented and tested; DEPLOYMENT.md §5 covers only the SQLite volume |
| ~~#84 Admin identity, Phase 1~~ (shipped) | Named administrators, admin roles and audit by person change the management API's permission model and the audit record - cheap now, breaking after |

**Additive, can land after 1.0:** #63 column masking (new grant fields), #60 CDC, webhook delivery from #59's log, #100 a Helm chart
(plain manifests are in `deploy/kubernetes/`), OIDC discovery beyond the current JWKS support.

**More sources, after 1.0** (each starts experimental, #64): #75 files and data lakes through DuckDB (shipped),
#76 Trino (shipped), #77 cloud warehouses, #78 MongoDB aggregation pipelines, #79 Elasticsearch and Cypher, #80 stored
procedures. **More from DuckDB:** #81 Parquet and Arrow output, #82 snapshots of slow queries, #83 Iceberg and Delta
tables (federation considered and deferred, see #83).

**Partners and pipelines, after 1.0:** #89 exports to object storage, incremental - the clock stays with cron,
systemd or Kubernetes.

**AI agents:** #85 OAuth 2.1 for the MCP server (first - it opens hosted AI clients), #63 column masking, #86
descriptions for agents, #87 per-agent usage, #88 write tools with confirmation.

**Enterprise operations:** #90 rotating the encryption key and #91 reissuing API keys (first - both add to the store
format and the API, cheaper before the freeze), #92 tracing, #93 security headers, #94 per-key limits, #95 quotas, #96 a
tamper-evident audit stream, #97 configuration as code, #98 secrets managers; #100 a Helm chart and #101 compliance
documentation. #99 workspaces only if asked for.

**Suggested sequence:**
1. **0.13:** #61, #62, #69, #65, plus the #59 storage decision. (Released as 0.13.0 on 2026-10-04.)
2. **0.14:** #64, #66, #67, #68, #71 and the how-to guides. (Released as 0.14.0 on 2026-10-04.)
3. **0.15:** #70 decided - several instances supported - and delivered by #55-#58; #75 files through DuckDB; what
   0.14 deprecated, removed. (Released as 0.15.0 on 2026-10-04.)
4. **0.16: #84 Phase 1**, admin identity - the last contract change before the freeze; with #81 Parquet output and
   automatic views over files. (Released as 0.16.0 on 2026-10-06.)
5. **0.17: #89 exports to object storage and #63 column masking**, both experimental - delivering data to partners
   and pipelines. (Released as 0.17.0 on 2026-10-11.)
6. **0.18: #85 OAuth for the MCP server, #86 descriptions for agents and #87 per-agent usage**, all experimental -
   letting AI agents near your data, governed ([ADR 0006](documentation/adr/0006-ai-agents.md)). (Released as 0.18.0
   on 2026-10-11.)
7. **0.19: #84 Phase 2**, Console sign-in through the organisation's identity provider, experimental
   ([ADR 0007](documentation/adr/0007-console-sign-in-through-sso.md)). (Released as 0.19.0 on 2026-10-11; 0.19.1 fixed
   the DuckDB minimum.)
8. **0.20: consolidation** - alerts, remote files, exports and column masking graduate, on terms written into the
   versioning policy (`experimental.GRADUATION`); CI against real S3, Keycloak and the oldest dependencies allowed.
   (Released as 0.20.0 on 2026-10-11; 0.20.1 refused writes over MCP called by name.)
9. **0.21: #88 write tools over MCP, each write approved by a person**, experimental
   ([ADR 0008](documentation/adr/0008-mcp-write-tools-with-approval.md)). (Released as 0.21.0 on 2026-10-11.)
10. **0.22: #90 rotating the encryption key and #91 reissuing an API key's secret**
    ([ADR 0009](documentation/adr/0009-key-rotation.md)). (Released as 0.22.0 on 2026-10-11.)
11. **0.23: #92 OpenTelemetry tracing and #93 security headers**
    ([ADR 0010](documentation/adr/0010-tracing-and-security-headers.md)). (Released as 0.23.0 on 2026-10-11; 0.22.1
    before it made cached responses private.)
12. **0.24: #94 per-key limits on simultaneous queries, time and rows, then #95 quotas**
    ([ADR 0011](documentation/adr/0011-per-key-limits-and-quotas.md)). (Released as 0.24.0 on 2026-10-11.)
13. **0.25: #96 a tamper-evident audit log, streamed to a SIEM**
    ([ADR 0012](documentation/adr/0012-tamper-evident-audit-log-and-siem.md)). (Released as 0.25.0 on 2026-10-12.)
14. **0.26: #100 a Helm chart** ([ADR 0013](documentation/adr/0013-helm-chart.md)). (Released as 0.26.0 on 2026-10-12.)
15. **0.27: #97 configuration as code** ([ADR 0014](documentation/adr/0014-configuration-as-code.md)). (Released as
    0.27.0 on 2026-10-12.)
16. **0.28: #98 secrets managers and short-lived credentials**
    ([ADR 0015](documentation/adr/0015-secrets-managers-and-short-lived-credentials.md)). (Released as 0.28.0 on
    2026-10-12.)
17. **0.29: #101 where data goes, and FIPS** ([ADR 0016](documentation/adr/0016-data-flows-and-fips.md)). (Released as
    0.29.0 on 2026-10-12.)
18. **0.30: eight features graduate**, after a security review each
    ([ADR 0017](documentation/adr/0017-what-graduates-for-1-0-0-rc1.md)). (0.30.0, 2026-10-13.)
19. **0.31: signed releases**, and what they're built from pinned
    ([ADR 0018](documentation/adr/0018-signed-releases.md)). (0.31.0, 2026-10-13.)
20. **0.32: the SIEM stream against real receivers**, and stable
    ([ADR 0019](documentation/adr/0019-the-siem-stream-against-real-receivers.md)). (0.32.0, 2026-10-13.)
21. **0.33: #59 the event log**, live events' own table, retention, filters and payload
    ([ADR 0020](documentation/adr/0020-the-event-log.md)). (0.33.0, 2026-10-13.)
22. **0.34: live events, and secrets from files and Vault, graduate**, after a security review each
    ([ADR 0021](documentation/adr/0021-live-events-and-secrets-graduate.md)). AWS's stay experimental.
    (0.34.0, 2026-10-13.) 0.34.1 and 0.34.2 fixed three MongoDB holes the review of what's left found.
23. **0.35: MongoDB against a real server in CI**, and at `pymongo`'s floor; forgetting a person waits for a usage
    write in flight. (0.35.0, 2026-10-14.) 0.35.1 closed an `allowed_tables` bypass through a CTE and a one-request
    ReDoS, found by review, CodeQL and fuzzing, and brought Scorecard to 7.8. (0.35.1, 2026-10-15.)
24. **0.36: `require_claim_binding`**, a role for customer-facing APIs - its signed-in users run only queries that
    bind their token, never a connection; the H2 driver from Maven Central or a mirror. (0.36.0, 2026-10-16.)
25. **0.37: MongoDB graduates**, with streaming exports - the one essential tier-1 feature it lacked (ADR 0022).
    (0.37.0, 2026-10-16.)
26. **0.38: #99 workspaces** (experimental; stable since 0.59), delegated administration for teams on one server
    ([ADR 0023](documentation/adr/0023-workspaces.md)) - and a sign-in page for the Console. Not a rolling upgrade.
    (0.38.0, 2026-10-16.)
27. **0.39: Apache-2.0** - open source, from FSL-1.1-MIT; the code unchanged. (0.39.0, 2026-10-17.)
28. **0.40: MCP for agents** - a dedicated MCP Console screen; per-query MCP exposure and query-level masking;
    self-describing tool parameters, a `describe_table` tool, capped-result guidance, and semantic search
    (experimental, `embed` + pgvector, [ADR 0025](documentation/adr/0025-semantic-retrieval.md)). (0.40.0, 2026-10-18.)
29. **0.41: Trino, and Console access insights** - Trino as a native connection type (experimental,
    [ADR 0026](documentation/adr/0026-trino-connections.md)); plus a per-key details screen and 30-day activity
    sparklines across the access screens (API keys, connections, cached queries, MCP tools, roles). (0.41.0, 2026-10-20.)
30. **0.42: Performance** - masked and table-restricted calls as fast as plain ones, fewer store reads per call, an
    opt-in metadata cache (`QUERYAPIGATE_METADATA_CACHE_TTL`), a pool sized to the threads; measured in
    [Performance, v3](documentation/PERFORMANCE_V3.md) with a published benchmark harness. (0.42.0, 2026-10-24.)
31. **0.43: Governance fixes, fewer round trips** - schema-qualified `allowed_tables`, unverifiable statements refused
    for table-restricted keys, masking and allow-list fixes; PostgreSQL in one round trip per query, MySQL in two
    without the GIL-holding ping ([ADR 0027](documentation/adr/0027-fewer-round-trips-per-query.md)); masking's schema
    refreshed in the background; sqlglot 30; `QUERYAPIGATE_THREADS`. Measured in
    [Performance, v4](documentation/PERFORMANCE_V4.md). (0.43.0, 2026-10-27.)
32. **0.44: A Rust data plane for `/q/`** (#102, experimental) - a prototype in front of the Python server that serves
    saved-query reads from Python's plans and forwards everything else, gated by a differential test against Python
    and decided go: 3.2-9.4x the calls a second per gateway core on lookups, about 8x on the same 8 cores
    ([ADR 0028](documentation/adr/0028-rust-data-plane-prototype.md), [Performance, v5](documentation/PERFORMANCE_V5.md)).
    Built from the repository, not yet in the image or the chart; run history writes only the rows it keeps.
    (0.44.0, 2026-10-28.)
33. **0.45: An optional ClickHouse run store** (#103, experimental) - run history, the event log and usage rollups in
    ClickHouse, the data plane writing its own runs: every run recorded at 20,000 a second and at the 64-caller peak,
    where 0.44's store kept about half, in about 13 bytes a run and with 11% fewer gateway cores; usage reports exact
    ([ADR 0029](documentation/adr/0029-clickhouse-run-store.md)). (0.45.0, 2026-10-28.)
34. **0.46: The run store's security review** (ADR 0029) - event frames that a stored row can't split, a data plane
    that writes only to the run store Python names, ad-hoc statements kept as hashes within the retention settings,
    `forget` reaching runs still in flight; schema version 2, migrated at the first start; a replay of the whole log
    twice as fast at 250 million runs. (0.46.0, 2026-10-29.)
35. **0.47: The data plane ships** in the image and the Helm chart (experimental,
    [ADR 0030](documentation/adr/0030-shipping-the-data-plane.md)) - one image with both, a second container sharing
    the pod's network, behind trusted proxies, paired within a release; the image's data plane measured as fast as the
    from-source one. And the MCP server refuses remote clients in open-access mode, as REST does. (0.47.0, 2026-10-30.)
36. **0.48: The data plane serves limited keys** (experimental) - with Redis, rate-limited keys and
    `QUERYAPIGATE_RATE_LIMIT`, counted in Python's own buckets, 4.4x Python's calls a second per core
    ([ADR 0032](documentation/adr/0032-dataplane-rate-limits.md)); and a key's own `query_timeout` and `max_rows`. The
    image's Python is python-build-standalone's 3.13, with no `pip`: 6-9% more calls a second where Python serves them
    ([ADR 0031](documentation/adr/0031-the-image-s-python.md)). (0.48.0, 2026-11-01.)
37. **0.49: The run store graduates** ([ADR 0029](documentation/adr/0029-clickhouse-run-store.md)) - stable, with
    upgrade fixtures from 0.45.0 to 0.48.0, a rolling upgrade with it on and its limits written down; and masking's
    `hash` on PostgreSQL `bytea` hashes the value, not a memory address. (0.49.0, 2026-11-04.)
38. **0.50: Tracing graduates, and Trino reaches the image** ([ADR 0010](documentation/adr/0010-tracing-and-security-headers.md))
    - tracing stable, its database spans named as OpenTelemetry's conventions say; the `trino` client in the Docker
    image and a lakehouse example (#76); and a workspace's owner no longer opens files on the server through a
    connection. (0.50.0, 2026-11-06.) 0.50.1 (2026-11-09) reads files over TLS again with DuckDB 2.0 - `https://`
    files and real S3, GCS and R2 buckets.
39. **0.51: Live queries** (experimental, [ADR 0033](documentation/adr/0033-live-queries.md), #60) - a saved query's
    result pushed again when its data changes, signalled by QueryAPIGate's own writes or by Debezium Server; the
    response cache kept fresh by the same signals; CDC sources in the Console and the API. Everything ADR 0033 §7 asked
    before graduating is done - security review, rate limits, Debezium in CI, a guide, measured under load - and they
    ship experimental for a release first. (0.51.0, 2026-11-17.)
40. **0.52: The workspace boundary, reviewed again** - a query's `database` switches only a server database, never
    opening a file past the store guard; the data plane's own endpoints answer only its own calls; MCP agents act in
    their token's workspace; a secret the server reaches for is a server-wide role's to point anywhere; deleted
    workspace names retired; and `queryapigate mcp` and `events` write their last runs when stopped with SIGTERM.
    (0.52.0, 2026-11-21.)
41. **0.53: What rc1 will freeze, shipped first** - the eighteen defaults and shapes the freeze review decided, rc1's
    names (`QUERYAPIGATE_ENCRYPTION_KEY`, `rekey --dry-run`) and documented surface, the raised dependency floors, the
    bugs the review found; MariaDB, Valkey and Dragonfly supported, five more stand-ins tested in CI; and the Console
    redesigned screen by screen - Home, Settings, the API Repository with a query's Flow and the API Catalog, the MCP
    server's Overview, Administrators. Workspaces' graduation, the one decision left, holds rc1. (0.53.0, 2026-11-30.)
42. **0.54: What an API in production is expected to do** - compressed responses, `/ready`, cursor pagination (served
    by the data plane too), `Idempotency-Key` on writes, deprecating and sunsetting a saved query, RFC 9457 problem
    details and `config promote` between environments (#107); rate-limit bursts, a saved query's own limits and a
    security posture page, from the comparison with Apigee; a cap on request bodies; and typed result columns,
    experimental (ADR 0034). Async jobs and webhooks are ADR 0035, proposed (#108). (0.54.0, 2026-12-02.)
43. **0.55: Figures that count every run, and the Console's own ways in** - every saved-query run counted by the hour
    (schema 22), so the API Repository's figures and Flow's last 24 hours no longer stop at history's 50 runs; Home's
    tiles live, counting API calls and server-side errors; collection import over the API and in the API Repository,
    previewed first; a run's parameter values in History, per query and off by default; New API key as a screen of
    its own. Mobile sync's gaps listed as #109. (0.55.0, 2026-12-02.)
44. **0.56: What a production copy found** - the data plane serves Spring Boot schemas (`BIT` columns, `pattern`
    parameters), a query's own limits through Redis, `${VAR}` passwords and TLS connections, and says why when it
    doesn't; list parameters for `IN (:ids)`, query plan checks and generated queries, experimental; how-to 69 moves a
    Spring Data repository. (0.56.0, 2026-12-04.)
45. **0.57: The data plane, ready to graduate; async jobs and webhooks** - the data plane answers cached queries and
    its security review is closed; a query's share of the pool and of the threads; async jobs, webhooks (ADR 0035) and
    a Spring Data repository importer, experimental; MySQL keeps every `%` in a query's SQL. (0.57.0, 2026-12-06.)
46. **0.58: The data plane graduates** - the Rust data plane in front of `/q/` is stable, under the compatibility
    promise, with its limits written down (ADR 0030). (0.58.0, 2026-12-06.)
47. **0.59: Workspaces graduate** - workspaces are stable, under the compatibility promise, after a third boundary
    review, their limits written down and a staged two-team run (ADR 0023); a live Home, per-API metrics, Integrations,
    and the API Designer's Save as API in the Console. (0.59.0, 2026-12-12.)
48. **0.60: Query steps and API templates** - a saved query's statements in one transaction, over REST, MCP and async
    jobs, experimental (ADR 0040); seventeen API templates and a query builder in the Console, and its MCP server,
    Agents, Approvals and Audit log screens rebuilt. (0.60.0, 2026-12-15.)
49. **0.61: An audit of the whole project** - each database's statements read by its own rules and held to them by the
    server; approvals, cached answers and streams tied to the query, database and grants they were for; the data plane,
    Helm chart and Console made steadier; reports in Apache Superset. (0.61.0, 2026-12-16.)
50. **1.0.0-rc1:** freeze; invite external users to upgrade real stores and report back. AWS against AWS graduates
    `aws_secrets` whenever an account to test it in exists - it doesn't hold up the freeze.
51. **1.0.0.**

## 1. Per-key API permissions

**Status: shipped** (first version - connections + write access; see below for what's still open).
`QUERYAPIGATE_API_KEY` stays a full-access admin key, unchanged. Scoped keys (`POST /api_keys`, admin only) are
each limited to a list of connection names (or every connection) and can be denied write access even when
the server otherwise allows it (`allow_writes` per key narrows `QUERYAPIGATE_ALLOW_WRITES`, never widens it).
Only the admin key manages connections, saved queries or other API keys - a scoped key can only run
queries. A key's secret is never stored, only its SHA-256 hash; the server generates and shows it once.
Verified: connection scoping, the write-access ceiling in both directions, admin-only management, the
open-server bootstrap path (and its startup warning when it would lock configuration out), key
update/revoke, and that the stored file never contains a plaintext secret.
Managing keys from `/ui` (create/edit/revoke, with the one-time secret reveal) shipped too - see #7.
**Per-saved-query access also shipped**: a key's `queries` grant (a list of saved-query names, or `"*"`) is
independent of and additive with `connections` - it needed to be additive, not a narrower filter inside
`connections`, once the actual use case turned out to be external clients with *no* connection access at
all, just a curated handful of named queries (`monthly_revenue` and similar), never ad-hoc SQL. Also closed
a pre-existing gap this surfaced: `/openapi.json`/`/docs` previously showed every saved query's name,
description and parameters to any authenticated key regardless of its own scope - the catalogue now
reflects what a key can actually reach. See [Per-saved-query access](documentation/API.md#per-saved-query-access-external-clients).
Further permission-granularity ideas that build on this - per-query write curation, per-key rate limits,
key expiry, IP allowlisting, per-key usage visibility - are their own items, #14-#18 below.

## 2. Observability: structured logs, request IDs, slow-query log, `/metrics`

**Status: shipped.** Every response carries `X-Request-Id`; log lines from handling that request carry the
same ID and the calling key's name (`admin`, a scoped key's own name, or `-`). `QUERYAPIGATE_JSON_LOGS=1`
switches to structured (one JSON object per line) logs. Queries at or past `QUERYAPIGATE_SLOW_QUERY_THRESHOLD`
(default 1s) are logged as warnings. `GET /metrics` serves Prometheus text-format request/query counts
(also by the calling key) and latency histograms (by endpoint/status and by connection/dialect, not by key,
so the number of keys never multiplies the bucketed output), idle pool occupancy, and rate-limit rejections
- in-process counters, correct for the single-worker image this project ships, documented as not carrying
over to a multi-process deployment.

## 3. Streaming exports

**Status: shipped.** `?stream=true` on `POST /execute_sql` and `GET`/`POST /q/<name>` (csv/tsv/ndjson),
always read-only. Went further than "stream from the cursor" alone: MySQL (unbuffered cursor), PostgreSQL
(named/server-side cursor) and ClickHouse (`execute_iter`) get real constant-memory streaming from the
database itself, not just a cap removed - verified against real servers with 1M rows and the actual server
process's memory sampled throughout the download (flat, not growing). SQLite/H2/generic `jdbc`/DuckDB still
bound *this project's* memory per batch even though their own engine/driver may hold more internally
(documented per-dialect from what was actually measured, not assumed - see `runners.py`). The "care around
query-timeout and connection-pooling" this item called out for was real: a PostgreSQL named cursor's
`execute()` turns out to be a `DECLARE CURSOR` that doesn't run the query at all, so column info and
`statement_timeout` cancellation are only available after the first fetch (the reverse of every other
driver); and the pool already holds a connection for a request's full duration, which for a streamed export
can now be a long time - documented as an operational consideration, not a new mechanism, since the
existing checkout/release design already handles it correctly once a generator's lifetime is tied to it.
See [Streaming exports](documentation/API.md#streaming-exports).

## 4. Generalise database support via JDBC

**Status: shipped.** `db: "jdbc"` reaches any JDBC-compliant database - Oracle, SQL Server, DB2, Snowflake
and others - by generalising `_H2`'s embedded-JVM pattern: `jar`, `driver_class` and `jdbc_url` replace
`host`/`port`/`database`, and pooling, the SQL guard, parameter binding and formats are unchanged. Two
things turned out not to be quite "only connect() differs", both handled and documented rather than
papered over: pagination (`LIMIT`/`OFFSET` is not portable SQL - a generic jdbc connection now paginates
client-side instead, correct for any vendor, just not server-side-optimal) and the JVM's classpath, which
is fixed at first startup - every jar from every currently-configured H2/jdbc connection is loaded on
whichever one connects first, so only adding a *new* jdbc connection to an already-running server needs a
restart. Two further limits are inherent to one JVM per process and documented, not fixed: no native
query-timeout cancellation, and no schema introspection (`GET /connections/<name>/schema` answers 400 for
this type). Verified end-to-end against a real H2 server reached through the *generic* driver (not the
dedicated `h2` one) - proving the driver itself, not just the idea of it, works against a real JDBC
database - plus unit tests for the classpath-union logic with distinct fake vendor jars.

## 5. Schema browser endpoint

**Status: shipped.** `GET /connections/<name>/schema` lists a connection's tables and views with their
columns (name, type, nullability, position), for every supported database. Verified against real MySQL,
PostgreSQL, ClickHouse, SQLite and H2 servers, including views and an empty (table-free) database.

## 6. Response caching

**Status: shipped.** Opt-in `cache_ttl` (seconds) per saved query; a hit answers with `X-Cache: HIT`, the
identical body, `ETag` and `Cache-Control: max-age=<cache_ttl>`, and honours `If-None-Match` with a bodyless
`304`. Interacts safely with both open questions from the original note: never used for a query whose SQL
is a write, no matter `cache_ttl` (would otherwise silently skip that write on every call after the first -
verified against a real MySQL server), and a cache hit is not recorded in `execution_history`, since
nothing ran. State lives in one process's memory (`app.extensions['queryapigate_cache']`, one per Flask app, like
the rate limiter) - a multi-process deployment would need a shared backing store instead.

## 7. Admin UI

**Status: shipped**, including every follow-up originally listed here - connections CRUD (with a proper
password-mask round trip), saved-query CRUD, per-version delete, an execution-history view per version, a
hand-rolled (no-dependency) syntax-highlighted SQL editor, an ad-hoc SQL runner with page-size presets and
Next/Previous, an API Keys tab (create/edit/revoke scoped keys, with the one-time secret reveal), and a
Schema panel next to both SQL editors (list tables, expand for columns, click to insert into the editor,
backed by #5's endpoint) - all as a thin client of the existing JSON API with no new backend logic. Verified
with real-browser (Playwright) tests: 39 assertions covering connections/queries/runner plus an XSS-payload
check (unauthenticated and with an API key set); a pass covering the API Keys tab end-to-end (create, secret
reveal, edit, revoke, the admin-only empty state a scoped key sees); and a pass covering the schema panel in
both mount points (expand/collapse, click-to-insert for tables and columns, connection-switch reactivity,
the unsupported-dialect message shown inline, the refresh button) - zero uncaught JS errors across all
three.

## 8. Client SDKs generated from the OpenAPI spec

**Status: shipped**, as documentation rather than a new pipeline - no generated code is committed, since
`/openapi.json` is already enough. README's "Client SDKs" section documents running it through
`openapi-generator-cli`, verified by actually generating Java (okhttp-gson) and TypeScript (fetch) clients
against a live server. Specifically **no duplication of the SQL guard**: the actual SQL execution still
happens in this one service.

## 9. Type checking and CI hardening

**Status: shipped.** `mypy` runs in CI in gradual-typing mode (catches real static errors without demanding
annotations across an until-now-untyped codebase) - it found and fixed two genuine, if low-impact, issues:
an untyped base-class attribute that made every dialect subclass a type error, and unannotated module-level
counters in `metrics.py`. It also surfaced a real cross-version mypy quirk on the first actual CI run: mypy
2.x can't run on Python 3.9 at all, so that job resolves an old 1.x release, which - unlike 2.x - doesn't
treat `ignore_missing_imports` as covering a stub-less-but-installed module (PyYAML); fixed with an explicit
`disable_error_code`, verified against both mypy generations. Coverage is measured and uploaded to Codecov
(badge in the README), currently 93% from the unit suite alone. Python 3.14 added to the CI matrix.
Still open (needs the next real CI run to confirm): whether every C-extension dependency
(`psycopg2-binary`, `JPype1`, etc.) already has 3.14 wheels, and whether Codecov's tokenless upload works
for this public repo on the first real run - if not, add a `CODECOV_TOKEN` repository secret from
codecov.io.

## 10. Docs site (MkDocs on GitHub Pages)

**Status: shipped and live** at <https://AnanthaRajuC.github.io/QueryAPIGate/>. `mkdocs.yml` (Material theme) and
`.github/workflows/docs.yml` build and deploy the site on every push to `main` that touches a doc file.
`docs/` holds no real content - every file there is a one-line `pymdownx.snippets` include of the actual
document (this README, `documentation/*.md`, `CONTRIBUTING.md`, etc.), mirroring their repo-relative paths
so the links between them keep working unchanged on the built site; there is exactly one place to edit each
document, same as before this existed.

## 11. DuckDB: query flat files directly, and as a general embedded database

**Status: shipped.** `db: "duckdb"` - own `_Driver` subclass in `runners.py`, opt-in `queryapigate[duckdb]` extra,
schema introspection, and a `database: <path>` shape matching SQLite's, resolved the open question below in
favour of a persistent `.db` file with no new connection fields for the file-querying case (`SELECT * FROM
read_csv(:path)` from a saved query's own SQL). Two things only found by testing against a real DuckDB
database, not guessable from the docs:

- DuckDB refuses a second connection to the same file with a different read-only setting than one already
  open on it in-process - fatal for this project's pool, which keys read-only and read-write connections to
  the same details separately. Every pooled connection is opened read-write regardless of the caller's
  read-only flag, and the guarantee rests on `validate_sql()` alone, same as `h2`/`jdbc`.
- Unlike `h2`/`jdbc`, DuckDB's Python client *does* support cancelling a running statement
  (`Connection.interrupt()`), so - unlike those two - the query time limit is genuinely enforced here, via a
  background timer.

Also worth remembering: a relative path inside `read_csv()`/`read_parquet()` resolves against the *server
process's* working directory, not `QUERYAPIGATE_HOME` (unlike the connection's own `database` field) - see
[DuckDB connections](documentation/DATABASE_CONNECTION_CONFIGURATION.md#duckdb-connections). And the same
mypy/Python-3.9 cross-version gap documented under item #9 recurred here too: `duckdb` only gained
`sleep_ms()` in its 1.5 release, and CI's Python 3.9 job resolves the newest 3.9-compatible one, 1.4.5 - the
integration test's "slow query" fixture uses a CPU-bound recursive CTE instead, verified interruptible on
both 1.4.5 and 1.5.5. Verified end-to-end: a real DuckDB integration test class (`tests/test_integration.py`,
runs unconditionally - no service container needed, unlike the network databases), and a real server/curl
session for the flat-file path (aggregation, filtering, and the file path itself passed as a bound
parameter).

## 12. Basic data visualization in the admin UI

**Status: shipped.** A "Chart" toggle button next to "Copy as TSV" (Run SQL and saved-query Run tabs,
`ui.py`'s shared `renderResponse()`/`buildChartPanel()`) appears whenever a JSON result has at least one
numeric column, off by default so it never competes with the table/raw view. Resolved the module's stated
risk directly: the panel's own toolbar carries a visible "Chart of this page only (N rows) - not the full
result" note (dynamic row count, and "N of M" when the page itself was further truncated to the chart's own
50-bar cap) rather than implying a full-dataset view the API was never asked to compute. Label and value
columns are pickable from dropdowns - value defaults to the first column that's numeric-or-null in every
row, label to the first column that isn't - and repaint live on change. Rendered as hand-rolled inline SVG
(`barChartSvg()`, raw `document.createElementNS`, since the existing `h()` DOM builder is HTML-only) with
no charting library, matching the SQL editor's own no-dependency syntax highlighting; handles negative
values correctly (a zero baseline, bars extending up or down from it). Scoped to a bar chart only for this
first version, not line/scatter too, to keep a single hand-rolled renderer rather than three. No backend
changes - purely a `/ui` addition. Verified with a real server and real headless Chrome: the button appears
only when a numeric column exists (and is absent for an all-text result), the panel is hidden by default
and toggles correctly, the row count and truncation note are accurate, the label/value dropdowns default
correctly and repaint on change, and negative values render below the zero line.

## 13. Admin UI quick wins, lowest effort first

**Impact:** ten small, UI-only additions (no backend changes for any of them) gathered from a few different
tools - a SQL IDE (DataGrip/DBeaver), an API client (Postman), a BI tool (Superset), and everyday UX
conventions (password managers, JSON viewers, spreadsheets). Each reuses infrastructure this project already
shipped (the schema browser, the run/execute path, response data already in scope) rather than adding a new
endpoint. Listed lowest effort first, so it doubles as a pick-up-in-order list, not just an idea dump.

1. **"Import into Postman" tip. Shipped.** `/openapi.json` already exists, and Postman/Insomnia can import an
   OpenAPI spec directly by URL - a one-line documentation callout in
   [API.md](documentation/API.md#interactive-documentation), no code at all.
2. **Status + timing badge for successful responses, not just errors. Shipped.** The Run SQL tab's stat bar
   now leads with the HTTP status code and status text (Postman's "200 OK · 1 row · json · 8 ms"),
   accent-colored to read as success at a glance. Verified with a real headless-Chrome test: the badge
   appears first, is visually distinct from the plain stat numbers, and the error path (its own `.eb-code`
   badge) is unaffected.
3. **Show/hide toggle on the connection form's password field. Shipped.** A "Show"/"Hide" button next to
   the field, working in both create and edit mode without disturbing the existing password-mask
   round-trip. Verified with a real headless-Chrome test.
4. **"Explain" button. Shipped.** `EXPLAIN` is already an allowed read-only statement - the guard accepts it
   today. A button next to Run runs `EXPLAIN <current query>` through the existing execute path and shows
   the plan (DataGrip/DBeaver-style). Verified with a real headless-Chrome test against a live server.
5. **Response headers panel. Shipped.** A collapsible "Headers" section under the results, listing
   everything the response actually carries - `X-Page`, `X-Request-Id`, etc. - using data `renderResponse()`
   already has in `res.headers` (Postman-style). Verified with a real headless-Chrome test that the panel
   starts hidden and lists real response headers once toggled open.
6. **"Copy as curl." Shipped.** A button next to Run that gives the exact `curl` command for the request
   just made, built from data already on hand (sql, connection, params, format). Deliberately scoped to the
   Run SQL tab's ad-hoc queries, not saved-query runs. The API key, if any, is written as a `YOUR_KEY_HERE`
   placeholder rather than the real value, since this text is meant to be copied out of the browser and the
   key typed into the page shouldn't ride along by default. Verified with a real headless-Chrome test
   (including reading the actual clipboard contents).
7. **"Copy as TSV." Shipped.** Paste-ready for Excel/Sheets, from the rows already sitting in memory from
   the last query - a pure client-side transform, no extra round-trip. Verified with a real headless-Chrome
   test that the clipboard contains a correct header row and data rows.
8. **Client-side ad-hoc query history. Shipped.** A `sessionStorage`-backed "last N queries" list under the
   Run SQL tab (click to restore into the editor), the same pattern already used for the API key and the
   last-active tab (Superset SQL Lab-style). Verified with a real headless-Chrome test, including that
   history survives a page reload within the same tab.
9. **Table preview from the schema browser. Shipped.** A small "preview" affordance next to a table builds
   `SELECT * FROM <table>` and runs it through the existing execute path, from both the Run SQL tab's own
   schema panel and the query drawer's (which also closes the drawer and switches to the Run SQL tab).
   Verified with real headless-Chrome tests covering both entry points.
10. **Collapsible JSON tree for non-tabular responses, instead of today's flat `<pre>` dump. Shipped.** What
    browser devtools or `jq` give for free - an expand/collapse tree for any non-array JSON response (for
    example the `{"message": "No results returned"}` shape). Verified with a real headless-Chrome test that
    the tree renders and the toggle collapses/expands it.

Explicitly **not** worth doing here: per-table row counts in the schema browser (needs an extra `COUNT(*)`
per table - not actually cheap), a SQL auto-formatter (needs a real formatter), a "collections" concept
(saved queries already group and tag queries), and pre/post-request scripting (real scope creep for an
admin UI).

## 14. Per-query write curation for API keys

**Status: shipped.** `allow_writes` used to be a blanket flag on the whole key - if a key could write at
all, it could write through *any* connection or saved query it was scoped to, not just a specific one. Now
a `queries` entry can be `{"name": "submit_order", "allow_writes": true}` instead of a plain name, adding
write access to that one query specifically, on top of (never instead of) the key's blanket `allow_writes` -
the shape the external-client `queries` grant (#1) was originally built for but couldn't quite express: a
key with `connections: []` and `allow_writes: false` can still write through one curated endpoint and
nothing else. Resolved the open question in favour of the safer option: `_normalize_queries()` never lets
`"*"` carry a write grant, structurally - "*" is a plain string, never a list, so there is no way to attach
a per-entry write flag to it at all; wanting write access to a specific query means enumerating the whole
`queries` list explicitly, the same explicit opt-in shape `allow_writes` already has everywhere else.
`Permission.queries` changed from a `frozenset` of names to a `{name: allow_writes}` dict for a scoped key
(a plain-string entry reads back as `allow_writes=False`, so an existing key's stored file needs no
migration) - dict membership behaves identically to the frozenset it replaces for the existing
`can_use_query()` check, so that and `describe_saved_queries()`'s catalogue filtering needed no changes at
all; only `run_saved()` gained a new `apikeys.can_write_query()` OR'd with the key's blanket `allow_writes`
before calling `engine.execute_sql()`. Still subject to the existing ceiling (never wider than server-wide
`QUERYAPIGATE_ALLOW_WRITES`) and the normal SQL guard, including a key's own `allowed_write_ops` (#21) if it has
one - both restrictions apply together, independently. Admin UI's saved-query checkbox grid gained a
per-query "write" checkbox, disabled and cleared automatically when its own query checkbox is unchecked.
Verified: write through a curated query with zero other access of any kind, a plain-string entry granting
no write access, write curation not leaking to a different query, ad-hoc SQL still fully blocked, the
server-wide ceiling still capping a query-curated grant, the wildcard never carrying write access, a
blanket-write key unaffected, add/remove via `PATCH`, duplicate-name and malformed-entry rejection, the
admin key unaffected, and a real headless-Chrome UI test (per-query write checkbox, disabled state tracking
its own read checkbox, edit-form prefill for both plain and write-curated entries, table display
distinguishing `name` from `name (write)`).

## 15. Per-key rate limiting

**Status: shipped.** An optional `rate_limit` (e.g. `"100/minute"`, `config.parse_rate_limit`'s grammar
reused via a new `label` parameter so a malformed value's error message correctly names `rate_limit`, not
`QUERYAPIGATE_RATE_LIMIT`) on a key's stored permissions. Open question resolved in favour of "applies in
addition to" the IP-based limit, not instead of it - the more defensible option, and the one that actually
needed the extra work the question called out. Checked after `g.permission` is resolved (the IP-based check
stays exactly where it was, still ahead of authentication, so "guessing keys is throttled too" is
unaffected), via a distinct `check_key_rate_limit()` and its own `X-RateLimit-Key-*` headers and
`"...for this API key"` error text, so the two limits are never conflated in a response. Needed a real
architectural piece, not just a new field: `RateLimiter` only supports one spec per instance (wipes every
bucket when a different one arrives - by design, for `QUERYAPIGATE_RATE_LIMIT` itself), so two keys with
different limits can't share one; `ratelimit.KeyRateLimiters` routes each distinct spec to its own
`RateLimiter`, lazily created, with keys sharing a spec correctly sharing an instance (and still getting
independent buckets within it). Verified: over-limit rejection with the right error/headers, a key with no
`rate_limit` never throttled by this mechanism, two keys with the same limit having independent budgets,
both limits genuinely required together (tight per-key limit bites while a generous server-wide one stays
comfortable), the admin key exempt, health/metrics exempt, malformed input rejected with the correct field
name, explicit-null clearing, and a real headless-Chrome UI test - plus a low-level unit test of
`KeyRateLimiters` proving different specs don't clobber each other's state (the actual bug this design
avoids, not just an assumption). See [Per-key rate limiting](documentation/API.md#per-key-rate-limiting).

## 16. API key expiry (TTL)

**Status: shipped.** An optional `expires_at` (`YYYY-MM-DD`, day granularity - not a full timestamp, since
the use case only ever needs day precision and a bare date is what a plain HTML date input gives you with
no timezone-conversion surprises). Checked live in `apikeys.authenticate()` alongside `active`, valid
through the *end* of the given date (23:59:59), not its start - "expires today" still works today. No
background sweep, exactly as scoped: an expired key just stops matching, the same way flipping `active` to
`false` already does. Both open questions resolved: an expired key still lists (the admin UI shows it
visually distinguished, "(expired)" in red, same row style as a revoked one, not hidden), and an expiry can
be extended or cleared without rotating the secret - `PATCH /api_keys/<name>` needed a real presence check
(`'expires_at' in body`, not `.get()`) to distinguish an explicit `{"expires_at": null}` (clear it) from
the field simply being absent (leave it alone), since both look identical through `.get()`. Verified: an
expired key rejected (401), a not-yet-expired one still works, a key expiring today still works, malformed
dates rejected, listing/table display, explicit-null clearing re-enabling a key, and that an unrelated
`PATCH` leaves an existing expiry untouched - via real unit tests and a real headless-Chrome UI test.
See [Key expiry](documentation/API.md#key-expiry).

## 17. IP allowlisting per API key

**Status: shipped.** An optional `allowed_ips` field (a list of IP addresses or CIDR ranges, IPv4 or IPv6,
mixed freely) alongside `connections`/`queries` on a key's stored permissions, checked in
`apikeys.authenticate()` (a new `_ip_allowed()` helper) against `request.remote_addr` passed in from
`app.resolve_permission()` - the same address `QUERYAPIGATE_TRUST_PROXY`/`ProxyFix` already establish as
trustworthy for rate limiting, reused rather than re-derived. Uses the stdlib `ipaddress` module for parsing
and CIDR containment, exactly as scoped - no new dependency. A request from outside the list fails the same
way a wrong key does (`401`), not a distinct error, consistent with how an expired or inactive key already
behaves; the admin key (an env var, not a stored entry) is never restricted by it. `PATCH /api_keys/<name>`
needed the same real presence check as `expires_at`/`rate_limit` (`'allowed_ips' in body`, not `.get()`) so
an explicit `{"allowed_ips": null}` (clear the restriction) is distinguishable from the field being absent
(leave it alone). Admin UI gained a comma-separated "Allowed IPs" form field and a compact "IPs" table
column (a count with the full list in a tooltip, to avoid widening an already nine-column table). Verified:
exact-address and CIDR-range matching for both IPv4 and IPv6, a non-matching address rejected, an unset key
working from any address, malformed input rejected, listing display, explicit-null clearing, an unrelated
`PATCH` leaving an existing restriction untouched, and that the admin key is exempt - via real unit tests
and a real headless-Chrome UI test (create with an allowlist, table shows the count and correct tooltip,
edit form is pre-filled, clearing it in the form restores "any"). See
[IP allowlisting](documentation/API.md#ip-allowlisting).

**Explicitly flagged, not dismissed:** real operational friction comes with this one - dynamic IPs, NAT,
cloud provider IP churn, and a client behind a CDN or corporate proxy can all make "the expected IP" a
moving target that generates support burden more often than it stops an attacker. Worth having as an
opt-in for the callers who actually have stable infrastructure (most external B2B integrations do), not
something to default new keys into.

## 18. Per-key usage visibility (last used, recent activity)

**Status: shipped.** `last_used_at` recorded on a key's stored entry in `api_keys.json`, on every
`authenticate()` match, throttled to once per 60 seconds per key (`apikeys._record_use()`,
`_USE_RECORD_INTERVAL`) - resolving the open question in favour of the "once-per-minute-ish" end of the
range, since that already answers "is this key alive" without meaningfully misleading anyone. Re-reads the
stored entry fresh under `store.lock` immediately before writing, rather than reusing the copy
`authenticate()` already had in hand, so a concurrent admin change (revoke, connections update) is never
clobbered with stale data - same discipline `update_key()`/`delete_key()` already use. `GET /api_keys`
surfaces it automatically (the existing `list_keys()` already passes through every stored field except the
hash, so no separate change was needed there), and the admin UI's table gained a "Last used" column,
showing "never" for a key that hasn't been. The admin key (`QUERYAPIGATE_API_KEY`) has no stored entry to
record use against - it's an env var, not a row in `api_keys.json` - so `authenticate()`'s admin-key branch
never calls this at all, unaffected. Verified: first use recorded, rapid re-use throttled to exactly one
disk write (`_write` call-count asserted directly, not just "the timestamp looks similar" - coarse
timestamp resolution alone wouldn't have proven the throttle actually fired), a write happens again once
the throttle window passes, two different keys don't throttle each other, and a real headless-Chrome UI
test end to end.

## 19. Structured per-query observability fields (query correlation, SQL hash, serialization time)

**Status: shipped.** Observability used to be split across three places that didn't line up with each
other - structured JSON logs (`logging_setup.py`), Prometheus counters/histograms (`metrics.py`), and a
saved query's `execution_history` (`store.py`) - and none of the three carried all of the fields an
operator actually wants when tracing one specific slow or failed call. Landed in two slices:
- **Query correlation.** `execution_history` now carries `request_id` and `key_name` (captured in
  `app.run_saved()`, and for a streamed saved query in `app.stream_sql_response()` specifically - not
  inside the lazily-run `_record_stream_history()` generator itself, whose body only executes once the
  response is actually streaming out, by which point the request/app context that produces `g` and
  `caller_key_name()` is already gone; no `flask.stream_with_context()` is used here. Getting this wrong
  was caught immediately by the test suite as `RuntimeError: Working outside of application context` the
  moment a streamed request was exercised). JSON logs are no longer only partially structured either:
  `_JsonFormatter` now promotes any attribute passed via a call's `extra={...}` to its own top-level JSON
  key, computed generically (diffed against a vanilla `LogRecord`'s own attributes, no fixed field list to
  maintain) - wired up at the per-query line (`connection`, `dialect`, `limit`, `offset`, `timeout`), the
  streaming-start line (`connection`, `dialect`), the slow-query warning (`connection`, `dialect`,
  `duration_ms`), and the per-request access log line (`method`, `path`, `status`, `duration_ms`).
- **SQL hash and serialization time.** The per-query and streaming-start log lines now also carry a full
  SHA-256 `sql_hash` (`engine._sql_hash()`, same full-length-hex convention `pool.py`/`cache.py` already
  use) alongside the existing full SQL text, not instead of it. Response serialization (JSON/CSV/TSV/XML/
  YAML/XLSX encoding) is now timed inside `app.render()` itself and surfaced three ways: a new
  `queryapigate_serialization_duration_seconds` metric by output format, a `serialization_ms` field on the
  access log line (only present when a paged response actually went through `render()`), and a
  `serialization_ms` field on a saved query's `execution_history` entries alongside the existing
  `duration_ms` (query time) - required moving `store.record_execution()` to *after* `render()` in
  `run_saved()` so both timings land in the same entry rather than two. Deliberately never measured for
  streaming responses, which format row by row interleaved with network I/O - there's no single
  "serialization happened here" span to measure the way there is for a page built in memory up front.
  `database_time` vs. `execution_time` stays a non-gap, as originally assessed: one measurement is genuinely
  enough absent a concrete need to split pool-checkout time from driver time specifically.
Verified: a direct unit test of `_JsonFormatter` (extra fields appear, no stray fields when none are
passed, no collision with `request_id`/`key`), an integration test per log call site asserting real field
values (including that `sql_hash` is the actual SHA-256 of the actual SQL and differs between different
queries) in real JSON output, `execution_history` correlation for both paged and streamed saved queries,
the serialization metric appearing for a paged response and *not* moving for a streamed one, and a
low-level histogram-bucketing test for the new metric.

## 20. Two missing `/metrics` series: rows returned and in-flight queries

**Status: shipped.** Two new series, plain module-level state in `metrics.py` matching every other
counter/gauge there - no change to the existing "in-memory, single gunicorn worker" limitation documented
at the top of that file. `queryapigate_rows_returned_total{connection,dialect,key}` sums rows actually returned:
`engine.execute_sql()` records the trimmed page's length (the same `rows[:limit]` already computed for
`has_more`, so the exact figure sent to the caller, not the possibly-larger raw fetch used to detect
another page); `engine._drain()` counts streamed rows as they pass through (an explicit loop replacing the
old `yield from rows`, mirroring the technique `app._record_stream_history()` already used for
`execution_history`) and records the count on every exit path - success, a mid-stream error, or a client
disconnect (`GeneratorExit`) - since a partial count is still data that left the server, not nothing.
`queryapigate_active_queries` is an unlabeled gauge, incremented before a query starts and decremented once it's
done. For a paged query that's a single `engine.execute_sql()` call; for a streaming export the connection
stays checked out for as long as the client keeps reading, so the increment happens in `stream_sql()` but
the decrement is deferred to wherever the query actually stops being active - `stream_sql()`'s own
`finally` if it never got to `_drain()` (a connection/driver error before draining ever starts), or
`_drain()` itself on every one of its exit paths otherwise. A related question - whether errors deserve
their own counter name rather than living as a `status="error"` label on `queryapigate_queries_total` - turned
out to already be a reasonable, common Prometheus convention as-is, not a gap; left unchanged. Verified:
row counts for both a paged query and a full streaming export (via real HTTP requests through the test
client, asserting the delta against the live `/metrics` output, not a mocked count), a low-level test that
`_drain()` settles the active-query gauge back to its prior value after a client disconnect
(`GeneratorExit`) specifically - not just the happy path - and a real concurrency check outside the test
suite (a slow query run on a background thread while polling `/metrics` from the main one, confirming the
gauge reads 1 mid-flight and returns to 0 once the request completes). See
[Observability](documentation/API.md#observability).

## 21. Finer-grained query governance: table allow-lists, operation-type granularity, a real streaming ceiling

**Status: shipped, three of three gaps**, table allow-listing (the long-deferred remainder) now included -
for `mysql`/`postgres`/`clickhouse`/`sqlite`/`duckdb` connections; `h2`/`jdbc`/`mongo` remain a deliberately
deferred, explicitly-scoped-out remainder of *this* gap (see below), not silently unsupported. `timeout`,
`cache_ttl` and `rate_limit` were already solid, and `allowed_users` was already covered (a key's
`connections`/`queries` grants, just modeled the other way round - not a gap).
**Shipped:**
- **`allowed_write_ops`.** A key with `allow_writes` on can now be narrowed to specific write keywords
  (`["insert", "update"]`, say) rather than every write keyword being equally permitted once writes are on
  at all. New `apikeys._validate_allowed_write_ops()` (no fixed enum - the write-keyword space is
  open-ended, so a name is accepted as given), a seventh `Permission` field, and a new `elif` branch in
  `sqltools.validate_sql()` right next to the existing read-only check - never restricts a read-only
  statement, only narrows which *write* ones a key may perform, checked against the statement's own leading
  keyword via the already-existing `first_keyword()`. No parser needed, exactly as scoped. Admin UI gained
  an "Allowed write operations" field and a write-op count on the existing Access column (no new table
  column, to keep the table's width unchanged).
- **`QUERYAPIGATE_STREAM_MAX_ROWS`.** A `?stream=true` export was completely unbounded regardless of
  `QUERYAPIGATE_MAX_PAGE_SIZE`; this caps it, validated at startup like `QUERYAPIGATE_RATE_LIMIT` (a typo shouldn't
  silently leave a requested safety cap unbounded, unlike `QUERYAPIGATE_MAX_PAGE_SIZE`'s own lenient fallback).
  Enforced in `engine._drain()`, which already counted rows as they passed through: past the cap, it stops
  yielding and calls `rows.close()` on the still-open inner generator to release the connection immediately
  (the same `GeneratorExit`-based cleanup a client disconnecting mid-stream already triggers -
  `runners._make_stream_runner`'s `finally: session.close()`) rather than waiting on garbage collection. A
  `break` inside the `for` loop still reaches the wrapping `try`'s own `else:` normally (only a `for`'s
  *own* `else` is skipped by `break`, not an enclosing `try`'s), so the usual success bookkeeping still
  runs. `queryapigate_stream_exports_total` counts a truncated export under a new `status="truncated"`, distinct
  from `"success"`; a saved query's `execution_history` still records `"success"` with the truncated row
  count, since it did succeed, just not to completion. Scoped server-wide only, not per-key, to keep this
  slice cheap - a per-key override would need its own `Permission` field and create/update-key API surface,
  deferred as a possible future refinement rather than blocking this.
Verified: a permitted write allowed, a non-permitted one rejected naming the allowed set, read-only never
restricted, unset meaning any write, the restriction never widening `allow_writes`, keyword
case-normalisation, malformed input rejected, listing/clearing/leave-unchanged for `allowed_write_ops`, the
admin key exempt from both restrictions, a stream truncated at exactly the cap (not the cap minus or plus
one), an under-cap result unaffected, startup rejection of a malformed cap, `execution_history` reflecting
the truncated count, the new `"truncated"` metric status, and a real headless-Chrome UI test (write-op
count and tooltip, edit-form prefill, table width unchanged at 1238px).
- **`allowed_tables`.** Scoped with the user up front to `mysql`/`postgres`/`clickhouse`/`sqlite`/`duckdb`
  only - the same five dialects `sqlflow.py` (#40) already parses for the Access tab's "Query flow" diagram;
  `h2`/`jdbc`/`mongo` have no `sqlglot` dialect to parse against and are deliberately deferred, not silently
  unsupported (see the fail-closed behavior below). Real SQL parsing was needed, not `sqltools.py`'s
  lightweight regex guard - `sqlglot` (already an optional dependency via the `flow` extra) turned out to
  have exactly the right tool, verified directly rather than assumed: a naive `find_all(exp.Table)` walk
  (what `sqlflow.extract_flow()` already does for its visualization) wrongly treats a CTE's own name as a
  real table; `sqlglot.optimizer.scope.build_scope()`, the "correct" CTE-aware tool, was tested and found to
  return `None` entirely for `DELETE`/`UPDATE`/`INSERT` - it's optimizer machinery built for `SELECT`-shaped
  queries only, and would have silently missed every write statement's own target table, a real hole for a
  key that also restricts writes via `allowed_write_ops`. The actual fix, verified against CTEs, subqueries,
  self-joins, `UNION`, and bare or CTE'd `DELETE`/`UPDATE`/`INSERT`: `find_all(exp.Table)` minus the names of
  any `exp.CTE` in the same parse tree - simpler than the scope-builder, and unlike it, correct for every
  statement type this guard needs to check. New `queryapigate/tableguard.py` (deliberately not folded into
  `sqlflow.py`, whose own docstring commits to "never raises" for its visualization-only job - a security
  check needs the opposite contract: an unverifiable query must be rejected, never quietly skipped).
  `sqltools.validate_sql()` gained one more parameter, threaded through `engine.execute_sql()`/`stream_sql()`
  to the same `app.py` call sites `allowed_write_ops` already reaches; `apikeys.py` got the same
  create/update-key/role sweep `allowed_write_ops` already went through (`_validate_allowed_tables()`, a
  ninth `Permission` field, role-copy-onto-key support). Unlike `allowed_write_ops`, this restricts *every*
  statement, read or write, since a forbidden table is forbidden regardless of what's being done to it. A
  table-restricted key used against an `h2`/`jdbc`/`mongo` connection is refused on *every* query with a
  clear `403` naming the unsupported dialect - a deliberate, visible failure mode, not a silent bypass; an
  admin who also grants such a connection to a table-restricted key will find it unusable until the
  restriction is narrowed or this dialect gap is separately picked up. Admin UI gained an "Allowed tables"
  field on both the API Keys and Roles forms, and a `"N tables"` badge on the Access column, alongside (not
  replacing) the existing write-ops badge, matching #21's own established "no new table column" precedent.
  Known, accepted limitations (verified, not guessed): a table name is extracted bare
  (`information_schema.tables` -> `tables`), not schema-qualified, matching `allowed_write_ops`'s own
  bare-keyword-list style but unable to disambiguate two identically-named tables in different schemas; a
  table-valued function (e.g. ClickHouse's `numbers(10)`) touches no real table, so this can't meaningfully
  restrict one.

Verified (this shipment): every `tableguard.extract_tables()` case above codified as a permanent unit test,
`sqltools.validate_sql()`'s own `allowed_tables` enforcement unit-tested directly (unset means unrestricted,
a forbidden table rejected, a join pulling in one forbidden table rejected even with an allowed one present,
an unsupported dialect always rejected, an existing `allowed_write_ops` violation still reported first), a
full `AllowedTablesTests` integration class mirroring `AllowedWriteOpsTests` one-for-one (permitted/forbidden
queries, restricting writes too, case-normalisation, malformed input, listing, clear-via-null,
leave-unchanged, the admin key exempt, the h2 fail-closed case, a role correctly copying the restriction onto
a key created from it), and a real headless-Chrome check (the "Allowed tables" field on both forms, the
table-count badge with its tooltip, and real enforcement proven via direct `curl` calls against a key created
entirely through the UI - a permitted table's query returning `200`, a forbidden one `403`).

## 22. Named permission roles/templates (reusable RBAC on top of per-key ACLs)

**Status: shipped**, as a **template**, resolving the open question below in favor of the simpler of the two
designs. `apikeys.create_role()`/`update_role()`/`delete_role()`/`list_roles()` manage roles in their own
`roles.json`, reusing every one of `apikeys.py`'s existing field validators
(`_normalize_connections`/`_normalize_queries`/`_validate_rate_limit`/`_validate_allowed_ips`/
`_validate_allowed_write_ops`) so there is exactly one definition of each field's validity, never duplicated
for roles. `POST /api_keys` with `"role": "<name>"` copies that role's `connections`, `allow_writes`,
`queries`, `rate_limit`, `allowed_ips` and `allowed_write_ops` onto the new key **once, at creation** -
`authenticate()` only ever reads the key's own stored entry afterward, never the role, so editing or
deleting a role has **zero effect** on a key already created from it: no accidental blast radius, and
nothing to keep in sync. A key records which role it came from in `created_from_role` - purely informational
metadata, never consulted by any permission check. `role` is rejected (`400`, naming the conflicting fields)
if combined with an explicit grant field in the same request - create the key from the role, then `PATCH` it
afterward to customize; `expires_at` is the one field that can still be set alongside `role`, since it's
inherently per-key rather than part of a shared template. All four role-management routes are admin-only and
audited (`create_role`/`update_role`/`delete_role`, see #23). Admin UI gained a Roles tab (create/edit/delete,
plus a "New key from this" shortcut) and a "Create from" picker in the New API key form that dims the grant
fields below it while a role is selected. Verified: role CRUD (including duplicate-name and malformed-field
rejection), `create_key(role=...)` field resolution, the conflict-rejection `400`, an unknown-role `404`, the
core template guarantee (editing/deleting a role after key creation never changes that key, confirmed both
in `tests/test_roles.py` and via a live request against a running server), `created_from_role` in `GET
/api_keys`, audit-log entries for all three role actions, and a real headless-Chrome run through the Roles
tab and the New API key form's role picker end to end. See
[Permission roles](documentation/API.md#permission-roles-templates).

*Original open question, for context:* a **template** (copied into a key at creation time, then independent
- no accidental blast radius when the template later changes, matching how a `PATCH` to one key today never
affects another) is materially simpler than a **live-linked role** (a key stores `role: "reporting"` and its
effective permissions are resolved from the role at `authenticate()` time, so editing the role instantly
changes every key referencing it - fewer places to update, but now a role edit is itself a sensitive,
blast-radius action). The template was chosen as the shipped design.

## 23. Audit logging for administrative actions

**Status: shipped.** A durable, append-only record (`store.record_audit()`/`read_audit_log()`, plain JSON
in `audit_log.json`, `store.lock`-serialised, capped at `config.AUDIT_LOG_LIMIT` (500) the same way
`execution_history` is capped per query version) of every create/update/delete across API keys,
connections and saved queries: `{timestamp, actor, action, target, changes}`. An update (`update_key`,
`update_connection`) records a diff of only the fields that actually changed (`app._dict_diff()`); a create
or delete records a full snapshot instead, since there's no prior or remaining state to diff against.
Resolved the module's one real design risk before shipping: a connection's `password` is never a value in
either form - `app._connection_audit_changes()` reports it only as the literal string `"changed"` in a
diff, and snapshots (create/delete) go through the existing `store.mask_passwords()` - so the audit log
never becomes a second place a real password leaks from, and an API key's entry never includes its secret
or hash (`apikeys.list_keys()` already strips it). Exposed as `GET /audit_log` (admin only, newest first)
and an "Audit Log" tab in `/ui`. Deliberately not a replacement for `QUERYAPIGATE_JSON_LOGS` + an external log
aggregator, which remains the right tool for full request-level traffic analysis - this is specifically for
the smaller, higher-stakes set of configuration-changing actions, durable inside `QUERYAPIGATE_HOME` itself
rather than depending on external log retention being configured correctly. Verified: every action type
records the expected entry shape, a no-op update records nothing new, a connection's password never
appears anywhere in a recorded entry (as a value) whether created, changed or deleted, an API key's secret
never appears, non-admin callers get 403, ordering and the cap, that a write failure never breaks the
action it's recording, and a real headless-Chrome UI test confirming the tab renders diffs and snapshots
correctly with no leaked secret in the DOM. See [Audit log](documentation/API.md#audit-log).

## 24. Credential encryption at rest and secret-manager integration

**Status: shipped.** A password given as a literal string (rather than a `${VAR}` reference) in
`db_connections.json` used to be stored **in plaintext on disk** - `mask_passwords()` only hid it in API
*responses* (`GET /connections`), never encrypted the stored file itself. Landed in two slices:
- **Startup warning (the cheap first slice).** `store.plaintext_password_connections()` names every
  connection whose password is a non-empty literal with no protection at all, in one warning line at
  `app.create_app()` - a nudge, not an enforcement.
- **Encryption at rest (the real fix).** `QUERYAPIGATE_SECRET_KEY` (a Fernet key, validated at startup) turns
  every literal password into ciphertext before `write_json_atomic()` writes it - existing connections
  immediately, via a new `store.encrypt_plaintext_passwords_in_place()` run once at startup rather than
  waiting for a manual migration or a connection's next `PATCH`; new ones the moment they're saved, in
  `update_connections()`. Decrypted only in `get_connection()`, at the exact moment a connection is opened -
  never held decrypted anywhere else. Stored with an `enc:` prefix so a literal, a `${VAR}` reference and an
  encrypted value are always distinguishable at a glance, and so `mask_passwords()` and the startup warning
  above could be taught the difference: an encrypted value now masks the same as a literal in API responses
  and the audit log (neither is ever a value a client should see), but no longer trips the "literal
  password" warning once it's actually protected. `cryptography` is a new dependency, but an *optional* one
  (`queryapigate[encryption]`, bundled in `[all]`) imported lazily only when `QUERYAPIGATE_SECRET_KEY` is actually set -
  a deployment that never opts in installs nothing extra, matching how the DB driver extras already work; a
  clear startup error names the missing package rather than a raw `ImportError` if the key is set without it.
  Both open questions resolved as scoped: a missing or rotated key fails a request clearly (`500`, naming the
  problem - "fail closed, say why", the same precedent `expires_at`/`rate_limit` already set) rather than
  passing ciphertext to the driver or silently falling back to plaintext, and a startup warning fires if
  encrypted passwords exist on disk with no key configured to read them at all (a rotated-out or removed key,
  most likely). Third-party secret-manager integration (Vault, AWS/GCP Secrets Manager) stays explicitly out
  of scope, per the original assessment - `${VAR}` already covers pulling a secret from any of them via an
  operator's own startup tooling.
Verified: startup migration encrypting a literal password (and leaving a `${VAR}` reference or an
already-encrypted value untouched, and an empty password alone), a query working end-to-end through an
encrypted password, `GET /connections` masking it, echoing the mask back keeping the stored ciphertext
unchanged (never re-encrypted), no encryption at all without a configured key (today's behaviour, unaffected),
a missing key both warning at startup and failing clearly on use, a rotated key failing clearly with its own
distinct message, a malformed key rejected at startup, a missing `cryptography` package rejected at startup
with an actionable message, neither the plaintext nor the ciphertext ever appearing in the audit log, and a
real headless-Chrome UI check confirming the connection edit form shows the mask (never the ciphertext) and a
query against an encrypted connection still runs successfully end to end through the UI.

## 25. Benchmark coverage gaps: general API latency, connection pooling, cache performance

**Status: shipped**, as three new scripts (`benchmarks/latency.py`, `pooling.py`, `caching.py`) alongside the
existing `run.py`, sharing a new `benchmarks/common.py` (the `Server`/`Sampler`/native-connect plumbing
`run.py` used to own alone). Real runs committed for MySQL and ClickHouse (disposable Docker containers,
matching CI's own images/credentials, torn down after) - see `benchmarks/README.md` for the full results and
methodology per script. One real finding worth flagging here since it changed the pooling benchmark's own
design partway through: `pool.py` only bounds *idle* connections kept around, not concurrent ones, so
"wait time when the pool is exhausted" - the framing this entry originally used below - does not apply to
this codebase's pool at all. `pooling.py` measures what's actually real instead: throughput/latency and the
idle-pool hit rate (`queryapigate_pool_idle_connections`, sampled during the run) as concurrency increases
relative to `QUERYAPIGATE_POOL_SIZE`. Postgres/SQLite/H2/DuckDB runs are left as a follow-up - the harness
handles every dialect `run.py` already does, just not yet run and committed for the other four.

**Impact (as originally scoped):** `benchmarks/` (see [benchmarks/README.md](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/benchmarks/README.md))
used to answer exactly one
question - buffered vs. streamed memory and latency for one large flat `SELECT`, per dialect - and answered
it well. It did not answer three other questions a production-grade deployment would reasonably want
evidence for:
- **General API latency.** The existing suite only measures latency at the 1M-row large-export scale; there
  is no benchmark for the common case - a typical small `/execute_sql` or `GET /q/<name>` call - so there's
  no p50/p95/p99 figure for "how much overhead does QueryAPIGate itself add" independent of query execution time
  (parameter binding, the SQL guard, rate-limit/permission checks, response serialization).
- **Connection pooling under concurrency.** `queryapigate_pool_idle_connections` exists as a live gauge
  (`GET /metrics`), but nothing exercises it under load - no benchmark shows pool hit rate, wait time for a
  connection when the pool is exhausted, or throughput as concurrent callers increase relative to
  `QUERYAPIGATE_POOL_SIZE`.
- **Cache performance.** Opt-in saved-query response caching (`cache_ttl`, see [Response
  caching](documentation/API.md#response-caching)) has no benchmark showing the actual hit-vs-miss latency
  delta or effectiveness under a realistic repeated-call pattern - only correctness is tested today
  (`tests/test_queryapigate.py`), not the performance claim caching exists to deliver.

**Notes:** same manual-not-CI methodology as the existing suite applies here too (a timing/memory benchmark
on a shared CI runner is inherently flaky, and none of these need checking on every push) - real subprocess
over real HTTP, not the Flask test client, sampled the same way `benchmarks/run.py` already does. Connection
pooling and cache benchmarks both need a *concurrent* client (multiple in-flight requests), which
`benchmarks/run.py`'s current single-request-at-a-time harness doesn't yet support and would need extending
for (e.g. a thread pool of clients hitting the same server, varying concurrency level as the independent
variable rather than row count/width). General API latency could reuse the existing harness almost as-is,
just against a small, fixed-size dataset instead of the current 1M-row one.

## 26. An API catalogue: one place showing what's exposed, and under what terms

**Status: shipped**, as an endpoint rather than an admin-UI tab - see the note below on why. `GET /catalog`
(`app.py`) joins, per saved query the caller can reach, exactly the governance facts OpenAPI has no field
for: `cache_ttl`, and `can_write` - whether *this specific caller* can write through this query
(`apikeys.can_write_query()`; per-query write curation means this can differ query to query even for the
same key). Alongside the query list, a `caller` object surfaces the calling key's own terms: `allow_writes`,
`allowed_write_ops`, its own `rate_limit`, and the server-wide `server_rate_limit` - both rendered back into
human form (`"100/minute"`) by a new `config.format_rate_limit()`, the inverse of the existing
`parse_rate_limit()`. `queries` is scoped by the exact same reachability rule `describe_saved_queries()`
already applies for `/openapi.json` (kept as its own loop rather than shared - the two describe different
things to different consumers, and OpenAPI's shape is a stable contract other tooling parses, not something
to risk changing by threading new fields through it). Unlike `/openapi.json`, `/catalog` is never public -
it requires a resolved caller like any other functional endpoint, since "what can *I* use" is meaningless
without one. Verified: reachability scoping (a query-scoped key sees only its queries, a connection-scoped
key sees every query on its connections), `cache_ttl` reporting `null` when unset rather than `0` or being
omitted, per-query write curation reflected correctly per query for the same key, the `caller` object's
fields (including that the admin key and a key with no rate limit of its own both report `rate_limit: null`
correctly), and that unauthenticated access is rejected the same way any other functional endpoint rejects
it. See [The API catalogue](documentation/API.md#the-api-catalogue).

**Why an endpoint, not an admin-UI tab:** the admin UI already lets an *admin* piece this same information
together today, query by query on the Saved Queries tab and key by key on the API Keys tab - there's no gap
for that audience. The actual gap `/catalog` closes is for a *scoped* key's own caller, who cannot reach
either of those admin-only tabs at all (see "the same 'only the admin key' message" noted under Admin UI) -
for them, the endpoint itself, consumable directly via `curl` or a script, *is* the catalogue. A UI tab
would only have helped the audience that already had this information.

## 27. Real-world example APIs under `examples/`

**Status: shipped**, in a different shape than sketched below - see the note at the end.

**Impact:** `examples/` currently ships two general-purpose sample databases (sakila, chinook) and two
generic saved queries (`actor_by_id`, `films_by_rating`) - enough to prove the mechanics work, but not
enough to show *why* someone would reach for this project over hand-rolling a controller. A newcomer
evaluating QueryAPIGate benefits more from seeing a named, complete scenario ("here's a reporting API," "here's
what a partner-integration key looks like") than from a single actor-lookup query.
**Notes:** add a handful of fully worked scenarios reusing the existing sakila/chinook data, each pairing a
saved query with the API-key shape that would realistically front it - e.g. a **reporting API** (a
read-only, rate-limited key scoped to a small set of aggregate queries, mirroring the `reporting` role
example already in [documentation/API.md](documentation/API.md#permission-roles-templates)), a **dashboard
data API** (several small saved queries meant to be polled), a **data export API** (a `?stream=true` query
against a large table, tying into [Streaming exports](documentation/API.md#streaming-exports)), and a
**partner/integration API** (a `queries`-scoped external-client key with an expiry, per [Per-saved-query
access](documentation/API.md#per-saved-query-access-external-clients)). Each should be a short, runnable
walkthrough (seed data already exists; add the saved-query JSON and the exact `curl`/admin-UI steps to wire
up its key) rather than a new dataset - the goal is showing intent, not multiplying fixtures.

**What shipped, and how it differs from the sketch above:** the four scenarios (reporting, dashboard, export,
partner) are real and runnable, but they are *loadable into any home* rather than files under the repo's `examples/`
folder - `queryapigate examples load | unload | status`, `QUERYAPIGATE_LOAD_EXAMPLES=yes` for containers,
`GET/POST/DELETE /examples` and a control in the admin UI (the model is Superset's: opt-in load, an environment
variable for containers, easy removal). That needed them to work from a `pip install`, which the repo's Sakila and
Chinook files cannot: those are not in the wheel and their licences were never resolved for redistribution. So the
examples run against a small SQLite database *generated locally* (~2 MB, 60 films / 200 customers / 20,000 rentals,
dated relative to the day it is generated) - a new fixture, which the sketch wanted to avoid, in exchange for nothing
third-party being shipped. The repo's `examples/` folder is unchanged and still the manual route. Each scenario is a
collection plus a role shaped like the key that fronts it (built from the collections work in #35); the walkthrough is
`documentation/EXAMPLES.md`.

**Strengthened afterward:** a fifth role, `example-executive` (`EXTRA_ROLES` in `examples.py`, deliberately
separate from the four `SCENARIOS` - nothing iterates it 1:1 with a collection), read-only and granted both
`examples-reporting` and `examples-dashboard` at once - the one access-model capability the four scenarios
never demonstrated on their own (a role/key spanning more than one collection).

The example database also grew from 3 tables to 8, at explicit follow-up request: `category`, `store`,
`staff`, `address` and `payment` (each with a real foreign key, except `category` - a deliberate plain
lookup table, joined into nothing, a contrast case), added purely additively so `film`/`customer`/`rental`'s
own rows and the `rng` sequence that produces them are byte-for-byte unchanged. `example_all_rentals` (the
export scenario) now joins six tables - `rental`, `film`, `customer`, `payment`, `staff`, `store` -
`payment` is exactly 1:1 with `rental` by construction, so its row count is still exactly `RENTAL_COUNT`,
unchanged. Still deliberately left out: a Mongo scenario (needs a real running server, unlike the generated
SQLite database, so it can't be a `load()`-and-it-just-works fixture the way the rest is); a second version
of an existing query (would need to change `load()`'s name-only idempotency tracking, real risk to a
load-bearing invariant `tests/test_examples.py` heavily exercises, for a cosmetic History-tab demo).
`documentation/EXAMPLES.md` points at the newer schema/parsing features using this real data: PK/FK badges
throughout the new tables, the Access tab's Query flow diagram on the new 6-table join, table-scoped
autocomplete, and real SQL pretty-printing.

**Safety properties, each guarded by a test that was confirmed to fail when broken:** everything installed is marked
`example` and removal deletes exactly that (never a query of yours that shares a name); loading refuses, changing
nothing, if something unmarked holds an example's name (a query, role, key, connection *or* the database file);
loading is idempotent (no extra versions, no extra history, no new keys on re-run) and completes an interrupted
load, reporting `partial` meanwhile. A startup problem under `QUERYAPIGATE_LOAD_EXAMPLES` is a logged warning,
never a startup failure, and a malformed value is rejected.

**Reversed afterward, deliberately: real example API keys and seeded request history, at explicit follow-up
request.** `load()` now creates one real API key per role (`role=<name>`, the same "create key from role" path
the admin UI uses) - this is a deliberate reversal of the "no key is created" property above, confirmed with the
user up front rather than an oversight: the moment these keys exist, `apikeys.auth_required()` flips true and
every request needs a key, everywhere, not just the example endpoints. Weighed and accepted: a demo an admin can
actually call immediately, with real per-scenario keys to copy into a client, was judged worth losing the
"stays open" default. Each key's secret is shown exactly once - printed by `queryapigate examples load`,
returned in `POST /examples`'s response, or logged once at server startup for `QUERYAPIGATE_LOAD_EXAMPLES`
(the only channel available there, with no interactive terminal watching) - and is genuinely unrecoverable after
that, the same rule every API key already has; a second `load()` creates no new keys and returns no new secrets.
A real security bug caught and fixed *before* it shipped, not after: the first draft passed `load()`'s full
return value (including the plaintext secrets) straight into `store.record_audit()`, which would have persisted
every secret into the audit log forever, visible on the Audit Log tab to anyone who can view it - fixed with a
`redact_for_audit()` helper that replaces the secrets with just the sorted key names before anything is
persisted, mirroring how a connection's password is already masked before an audit entry is ever written.

`load()` also seeds each freshly-created query's `execution_history` with 8-20 realistic-looking synthetic runs,
spread over the last 7 days, through `store.record_execution()` - the exact function a real request already
uses - so the admin UI's History tab, Home tab and per-query requests-per-day chart show something immediately
instead of staying empty until someone actually calls a query; a second `load()` never adds more, since only
queries created *this* call are ever seeded. Deliberately *not* extended to the in-memory `/metrics` counters or
the API Keys/Connections "Usage" columns - confirmed with the user up front - since those are documented,
genuinely live-traffic counters that reset on every restart; synthesizing them would only last until the next
one while quietly changing what they honestly mean. Verified directly, not assumed: a fresh restart immediately
after loading shows `/metrics` and every key's usage at zero, while the seeded `execution_history` (real SQLite
rows, unaffected by a restart) is still there in full - proving the two are genuinely independent, not a partial
leak in either direction.

**Deliberately not done:** hiding examples while keeping them installed (a filter across every listing surface is
exactly the kind of thing that drifts; removal is one explicit, exact operation instead), refreshing examples in place
when a newer release changes them (`unload` then `load`), and setting `QUERYAPIGATE_LOAD_EXAMPLES=no` to *remove* them
(a startup setting that deletes data would be a surprise).

*Follow-up:* the repo's own `examples/` folder (the Sakila and Chinook files, two saved queries) has since been removed
in favour of `queryapigate examples load`, so the repository carries no third-party data (0.7.0).

## 28. Package metadata improvements for PyPI discoverability

**Status: shipped.** `[project.urls]` gained `Documentation` (the MkDocs site) and `Repository` - PyPI's
project-page sidebar recognizes both as well-known keys and renders them as clickable links; previously only
`Homepage`, `Issues` and `Changelog` were set, so a visitor had no direct link to the docs site or a second
link to the source without going through the homepage first. Classifiers gained `Environment :: Web
Environment`, `Operating System :: OS Independent`, and per-version `Programming Language :: Python :: 3.9`
through `3.14` matching the CI test matrix exactly (PyPI's "Programming Language" filter facet uses these).
Verified with `python -m build` and `twine check dist/*` (both pass) and by inspecting the built wheel's own
`METADATA` file directly for the expected `Project-URL`/`Classifier` lines. Building the package surfaced an
unrelated deprecation warning (the `License :: OSI Approved :: MIT License` classifier), fixed alongside this
by moving to a PEP 639 SPDX `license = "MIT"` expression in place of the old `license = { text = "MIT" }`
table form and the now-redundant classifier - the build now emits `License-Expression: MIT` and bundles
`LICENSE` under the wheel's standard `licenses/` directory automatically.

**Deliberately left out:** a `Typing :: Typed` classifier (or a `py.typed` marker, PEP 561's mechanism for
actually shipping it). The project's own `[tool.mypy]` config says why this doesn't apply yet - "the
codebase has no type hints yet" and mypy's job here is catching structural errors like a subclass assigning
the wrong type to a base class's annotated attribute, not full annotation coverage. `Typing :: Typed` is a
promise to *consumers* that they get useful inline types when they import this package and run their own
type checker against it - not true today, so the classifier would be actively misleading rather than merely
optimistic. Worth revisiting once the codebase is more thoroughly annotated, not before.

## 29. A pre-built Grafana dashboard for `/metrics`, and a live in-app Metrics tab

**Status: shipped**, in a broader shape than originally framed - see the correction below. Two independent
pieces:
- **`documentation/grafana-dashboard.json`** - a ready-to-import Grafana dashboard against a Prometheus
  scrape of `/metrics`: request/query rate and latency (p50/p95/p99), error rate, rows returned, active
  queries, pool occupancy and rate-limit rejections. For deployments that already run Prometheus/Grafana,
  closing the gap between "the data exists" and "someone can actually see it" without every deployment
  building the same panels from scratch.
- **A "Metrics" tab in the admin UI** (`ui.py`) - stat tiles, two bar charts (requests by status, queries by
  connection) and a per-connection latency/error table, built by parsing `/metrics`' own Prometheus text
  client-side (`parseMetricsText()` and a handful of small aggregation helpers) - no new backend endpoint,
  no new state. For a deployment with no Prometheus/Grafana stack at all, this is the only visibility it has
  by default; needs no API key, since `/metrics` is already public.

**Correction to this item's original framing:** it said "deliberately *not* an in-app dashboard" and ruled
one out for duplicating Grafana and lacking the persistence a real dashboard needs. That reasoning holds for
a *historical* dashboard - trends over time, per-consumer breakdowns as their own analytics product - which
still correctly belongs to Grafana alone, not this project (see the "not recommended" entry on in-app
usage-analytics dashboards). A *live snapshot* - today's totals, no time axis, refreshed on demand - is a
different, smaller thing, already legitimized by #32's Usage columns: reading the same live, in-memory,
current-process numbers `/metrics` already has and formatting them for a human, once per tab load, is not
the same category of risk as building a second time-series dashboard. The tab's own subtitle says this
explicitly - "Live totals since this process started - no history, no trends" - so nobody mistakes it for a
replacement for the Grafana dashboard above, which remains the right answer for real observability.

## 30. Configurable, exportable long-term audit history

**Status: shipped.** `config.audit_log_limit()` (`QUERYAPIGATE_AUDIT_LOG_LIMIT`, default 500) replaces the
hardcoded `AUDIT_LOG_LIMIT` constant `store.record_audit()` used directly before - validated at startup
(`check_settings()`), the same pattern `QUERYAPIGATE_STREAM_MAX_ROWS` already uses, but always a positive count,
never "unbounded" the way the streaming cap can be: `audit_log.json` is read and rewritten in full on every
single audit event, so letting it grow without bound would make every administrative action progressively
slower, not just use more disk. `config.audit_log_export_file()` (`QUERYAPIGATE_AUDIT_LOG_EXPORT_FILE`), when
set, also appends every entry to a separate, append-only file - one JSON object per line, never capped or
rewritten - for retention a rolling cap can never satisfy regardless of how it's sized. The two writes in
`record_audit()` are independently wrapped (each still "never raises," the same trade-off it already made
for the primary write), so a problem with one - the export path's directory missing, say - never blocks the
other. A webhook-delivery option (also proposed in this item's original framing) was left out: it needs
network calls, retries and failure handling inside what has to stay a fire-and-forget, never-raising
function - a materially bigger feature than "write another line to a file," not the "both cheap" this item
was scoped as. Verified: the cap using the env var default and an explicit override, malformed values
rejected at startup, the export file accumulating every entry uncapped even while the primary log is capped
tightly, and each write's failure (a broken export path, a primary-write disk error) confirmed independent
of the other.

## 31. A CLI helper for cron-driven exports to a local file

**Status: shipped.** `queryapigate export <query> --format csv|tsv|ndjson --connection <name> --out
/path/{name}_{date}.csv` (`queryapigate/cli.py`). Runs entirely in-process against `QUERYAPIGATE_HOME` - no server
needs to be running, no HTTP round trip, no API key, since this is a trusted local operator with the same
reach the admin key already has. `{date}`/`{name}` placeholders in `--out` are resolved (and a typo'd
placeholder is rejected with a clear message rather than silently writing a literal `{bogus}` into the
filename); `--param name=value` (repeatable) supplies a required parameter, resolved through the exact same
`params.resolve()` validation a real request gets. Calls `engine.stream_sql()` directly - the same function
`stream_sql_response()` already calls internally for `?stream=true` - rather than shelling out to `curl`
against a running server, via a newly-factored-out `formats.iter_stream_chunks()` shared by both the HTTP
response path and this one. Writes to a `.part` temp file in the target directory and renames into place
only once the write completes, so a failed run - a missing query, a bad connection, a missing required
parameter, a malformed startup setting - never leaves a partial or stale file at the final path; exits `1`
for a data/query error and `2` for a startup-configuration error (matching `queryapigate serve`'s existing use of
that code), so cron's own failure handling (mail, whatever alerting the operator already has) works
unmodified. Local filesystem only, no new credential storage, no new dependency, no new daemon - exactly the
scope this item was framed for; see the "not recommended" entry on a full multi-destination scheduler for
why the fuller version doesn't fit this project. Verified: CSV/TSV/NDJSON output, placeholder resolution,
`--connection` overriding the saved query's own default, `--param` supplying a required value, and every
failure path (unknown query, bad connection, missing required parameter, malformed `--out` placeholder,
malformed server setting) confirmed to leave no partial or final file behind.

## 32. Surface each API key's and connection's own live usage in the admin UI

**Status: shipped.** Prompted by a screen-by-screen comparison against Langfuse's admin UI - its
Users/Sessions tables pair every identity with usage stats right next to their config, where QueryAPIGate's API
Keys and Connections screens were config/inventory-only (a key's row showed grants and, at best, a single
`last_used_at` timestamp). `metrics.summary_for_key(name)`/`metrics.summary_for_connection(name)`
(`metrics.py`) aggregate the same in-process counters `/metrics` already renders - queries run, of those how
many failed, and rows returned, plus an average query latency for a connection - and `GET /api_keys`/
`GET /connections` (`app.py`) now attach that as a `usage` object on each entry. The admin UI's Connections
and API Keys tables both gained a "Usage" column rendering it (`usageCell()` in `ui.py`), reading "No
activity yet" when a row has no activity since this process started rather than showing zeros. Deliberately
not a new dashboard or historical view (see the "not recommended" entries on in-app analytics dashboards) -
these are the same live, in-memory, current-process numbers `/metrics` already has, just read once per
admin-UI table load instead of via a separate Prometheus scrape; no new persistence, no time series, no
charting.

Two scope reductions from how this was originally framed, both driven by what `metrics.py`'s existing data
shape actually supports rather than invented afterward: a key's `usage` has no average latency, because the
request/query duration histograms are deliberately not split by key (to keep `/metrics`' bucketed output
from growing with the number of keys - see `observe_request()`'s docstring); a connection's `usage` has no
pool-occupancy figure, because `pool.py`'s idle-connection tracking is keyed by a fingerprint of connection
*details*, not by connection *name*, so today's `idle_count()` is necessarily pool-wide, not
per-connection - breaking that out would be a real `pool.py` change, not just an aggregation function, and
was left out of this pass. Verified: seven new tests (`tests/test_observability.py`) covering both
aggregation functions directly (multi-key/multi-connection isolation, zero-activity defaults, latency
averaging) and both list endpoints end-to-end through the Flask test client; a live headless-Chrome check
against a running server with real query traffic confirmed the rendered "N queries · N failed · Nms avg"
text matches actual activity and "No activity yet" shows correctly for untouched rows.

## 33. Close the gaps in the saved-query History tab: missing columns, no filtering, no drill-down

**Status: shipped**, in a narrower shape than originally framed - see the correction below. `renderHistoryTab()`
(`ui.py`) now shows "Caller" (`key_name`) and "Request ID" columns - `execution_history` already recorded
both (added for the log-correlation work closing #19), but the admin UI never rendered either, so that
traceability was invisible unless someone read the underlying JSON file directly. A status filter
(all/success/failed) and a search box (matching connection, caller, request ID and error text) sit above the
table, filtering client-side over the run history the page already has - no backend change, consistent with
`config.HISTORY_LIMIT` capping this at 50 entries per version to begin with.

**Correction to this item's original framing:** it claimed a failed run's error was only "truncated" to fit
a table cell, and that a drill-down would surface it in full "along with the bound parameters that produced
it." Neither survived contact with the actual code. The error message was never truncated - `x.error` was
already rendered as complete text in the DOM, just prone to forcing horizontal scroll on a long message
(fixed here with proper word-wrapping, not a new drill-down). The bound parameters, meanwhile, were never
captured *at all*: `run_saved()` computes them locally but never includes them in the dict passed to
`store.record_execution()`. Adding that was deliberately left out of this pass rather than done quietly - a
saved query's parameters can carry arbitrary caller-supplied values (a customer ID, an email address, ...),
and there is no existing precedent in this codebase for deciding which of those are safe to persist into a
capped-but-still-durable history file versus needing the same masking treatment `store.mask_passwords()`
gives connection passwords. That is a real design question, not a rendering gap, and belongs in its own
backlog item if it's wanted - not folded silently into a UI-only change.

## 34. Make the audit log scannable at volume: filtering and compact rows

**Status: shipped**, in a narrower shape than originally framed - see the correction below.
`renderAuditLog()`/`renderAuditChanges()` (`ui.py`) gained: an action-type filter (`<select>`, its options
built from whatever actions actually appear in the loaded entries, not a hardcoded list) and a search box
matching actor, target or timestamp, both filtering client-side over the entries the tab already fetched -
no backend change, `GET /audit_log` already returns everything needed. A create/delete snapshot's `changes`
now omits fields whose value is unset (`null`/`""`/`[]`) rather than always listing every field on the
entity - `create_key`'s audit entry, for example, no longer lists `allowed_ips: none`,
`allowed_write_ops: none`, `connections: none` and `created_from_role: none` when a key was created with
none of those set. An update's diff is unaffected, since `_dict_diff()` only ever includes a field that
actually changed - there was nothing to thin out there to begin with.

**Correction to this item's original framing:** its Impact example listed `allow_writes: false` alongside
genuinely-unset fields as something worth hiding. It isn't hidden, deliberately - `false` is a real,
meaningful value (confirming write access is off), not an absence of one, and the thinning rule implemented
here only ever drops a field that is actually empty/unset. The other proposed shape, a one-line "N fields
changed" summary that expands to the full diff on click, was left out in favor of the simpler
unset-field-omission alone: after hiding empty fields, a snapshot entry is already short enough (typically
3-5 lines) that a separate expand/collapse interaction wasn't adding much. The "date range" half of the
originally proposed filter bar was also folded into the plain search box (it already matches against each
entry's timestamp substring, e.g. typing "2026-09-25" narrows to that day) rather than building a dedicated
date-range picker for what is, even before #30's higher cap, a capped-at-500-entries list.

## 35. Collections: group saved queries, grant access to a whole group, move and share them as a unit

**Status: shipped.**
**Impact:** a key's `queries` grant is a literal list of names, so giving a partner access to 40 queries means
maintaining 40 names by hand and editing the key every time a query is added; the Saved Queries list is flat, so
finding and managing queries gets harder as their number grows; and there is no unit to move or share. A
**collection** is one deliberately named group a query belongs to (at most one - unlike tags, which are
multi-valued and cross-cutting), and the unit for grants, bulk changes and export/import.

**Design decisions - each chosen so two sources of truth can never disagree:**
- **Stored on the query file itself** (a top-level `"collection"` next to the version numbers), not in a separate
  registry: deleting the query deletes its membership, a move is one atomic file write, and there is no orphaned
  or out-of-sync mapping to reconcile. A collection exists exactly while at least one query is in it. A move does
  **not** create a new version (a collection belongs to the query, not to a version).
- **One canonical name form**, lowercase `[a-z0-9._-]`, *rejected* rather than silently case-folded - so
  `Reporting` and `reporting` can never both exist.
- **A key's `collections` grant is additive and read-only**, like `queries`: it reaches every query currently in
  those collections and never ad-hoc SQL, and there is deliberately **no** `"*"` wildcard and no write access via a
  collection (a write grant must stay spelled out per query). Names are validated against existing collections
  when granted, so a typo is an error, not a silent grant of nothing.
- **Reachability is one function** (`apikeys.can_run_saved()`), used by the run path, `/openapi.json` and
  `/catalog` - previously the same rule was written out three times, which is exactly how a new grant type drifts
  out of one of them. A test asserts all three surfaces agree across every grant type.
- **Grants are live** (unlike roles, which are copied once): that is the point of the feature, so its cost is
  made visible instead - moving a query in or out is audited with the keys that gain or lose access, and
  `GET /collections` lists which keys and roles reach each collection.
- **Rename is resumable, never destructive**: grants are widened first (old and new), queries moved, old removed;
  an interrupted rename loses no access and re-running it completes it.
- **Export/import** (`queryapigate collection export|import`) validates through the same code as saving a query
  and preflights the whole bundle before writing anything; a bundle carries definitions only - never execution
  history, keys or connection credentials.

**Verified:** membership/grant behaviour end to end (live grants, no wildcard, no writes, no ad-hoc SQL, typo
rejection, role copy semantics, keys stored before the field existed); the run path, `/openapi.json` and
`/catalog` agreeing for every grant type; every route being in the OpenAPI spec; rename interrupted before and
during the move loses no access and completes on re-run; import atomicity and each conflict policy. The tests
that guard against drift were confirmed to fail when the property they protect is deliberately broken.

**A pre-existing hole found while building this, fixed here:** a key granted a saved query by name could add
`?connection_name=` and run that query's SQL against *any* active connection, with no connection access at all -
the `queries` grant was checked, the connection it ran on was not. The new collection grant would have inherited
it, so both now authorise the query only on its own connection (see the CHANGELOG `Fixed` entry).

**Postman export and "New collection" (added after the first cut):** `GET /collections/<name>/postman`, the CLI's
`--format postman` and a UI button generate a Postman Collection v2.1 file. Its examples are checked against the
server's own parameter validation - a first version of that test passed vacuously (it handed `resolve()`
already-normalised definitions, which silently disable every rule) and was only caught by deliberately breaking
the generator and seeing the test *not* fail; it now asserts values come back typed and a companion test proves
the check can reject. Not verified inside Postman itself. **New collection** in the UI takes a name plus the first
queries to file, since an empty collection cannot exist by design.

**Deliberately not done:** hierarchical (nested) collections, a collection registry with its own lifecycle,
write access via a collection, an HTTP export/import (the CLI is in-process like `queryapigate export`), and
exporting more than each query's latest version. Each is a larger change than the problem needed.

## Not recommended without a specific hard requirement

### Parameter-value-level restrictions per API key

Something like "this key may call `customer_lookup`, but only with `customer_id=42`" - row/value-level
security scoped to a specific key. A fundamentally different, much bigger problem than #1/#14-#18 (which
all restrict *which* connections/queries/writes a key can reach, never *which rows or values* within an
allowed one) - it needs per-parameter, per-key rule evaluation on every call, a rule language or UI to
define it, and gets complicated fast once a query has several parameters or the restriction needs to be
"any of these values" or "less than N" rather than one fixed value. Out of scope unless a concrete need
for it shows up; the existing per-query and per-connection granularity already covers the common real
case ("this client should only ever see their own data") by simply saving a query that hard-codes the
tenant/customer identifier server-side rather than accepting it as a caller-supplied parameter at all.

### A native JVM server port

Rewriting the whole service (connection handling, pooling, rate limiting, OpenAPI generation, and -
hardest of all - the SQL guard) as a second, independent implementation on the JVM. Only worth it for a
concrete constraint like "must run with zero Python in the environment" - nothing on this list is
currently that constraint.

If this is ever pursued, **do not re-derive the SQL guard from scratch.** The dialect-aware backslash vs.
doubling-only string-literal parsing in `queryapigate/sqltools.py` took real access to live MySQL/ClickHouse
servers to get right (see the "Fixed" entry under Unreleased in [CHANGELOG.md](CHANGELOG.md)) - a second,
independently-written parser is exactly the kind of thing likely to quietly reintroduce that class of bug.
Export the cases in `tests/test_sql_guard_fuzz.py` (including the real-server-verified regression) as a
language-agnostic `{sql, dialect, expected}` conformance file, and require any new implementation to pass
it before it's trusted - the same technique used for things like Unicode normalization tables or TLS test
vectors.

### In-app *historical* usage-analytics dashboards (trends over time, per-consumer breakdowns as their own product)

`/metrics` labels request/query counts and latencies by calling key, so per-consumer trends are a Prometheus query
and a Grafana panel (#29 ships the dashboard) - see [Observability](documentation/API.md#observability). Run history
is durable now (the store, `GET /api/v1/history`), but it is bounded by design (`QUERYAPIGATE_HISTORY_LIMIT`, or a
retention period) and kept for debugging and audit, not as a time-series database; `/metrics` stays per process.
Building trend lines and per-consumer analytics as a product inside QueryAPIGate would duplicate Grafana rather than
complement it. A narrow, live view is different and fine - #29's snapshot, and #87's per-agent usage summary over
run history.

### Cost/usage reporting

There is no generic way to attribute a dollar cost to a query: this is a database-agnostic gateway, and
"cost" depends entirely on what's behind a given connection - a free local SQLite file, an on-prem MySQL
box, or a cloud warehouse billed by credits or IOPS. Any cost model built in here would be wrong for most
deployments and right for none in particular. Belongs in the surrounding cloud/database billing tooling,
which already has the pricing data this project has no way to know.

### Alerting with notification channels

**Partly shipped, deliberately narrow:** the Alerts screen and `GET /api/v1/alerts` (`alerts.py`) list live
conditions worked out from the store - expiring keys, failing connections, slow or failing queries, rate limits being
hit, instances not sharing state, the break-glass key used - with nothing stored and nothing to configure. **Not
recommended** beyond that: thresholds per metric, notification channels (email, Slack, webhooks), silencing and
escalation are what Prometheus Alertmanager and Grafana alerting already do, from `/metrics` - or from polling
`/api/v1/alerts`. Building them in would be a second alerting product, orthogonal to what QueryAPIGate is for.

### Anomaly detection

Run history is durable and shared across instances now, so the old objection (in-memory, single-process metrics) no
longer applies - but the real one does: a statistical baseline of "normal" that is wrong costs more than it saves
(false positives train people to ignore alerts; false negatives miss what mattered), and dedicated APM tooling
specializes in it. The narrow, explainable version is in scope where it earns its place: #87's alert for an agent
suddenly reading far more than usual, a plain comparison with its own recent runs.

### A general job scheduler (cron and time-zone configuration in the app, SFTP/FTP/WebDAV delivery, a scheduling UI)

**Superseded in part by #89.** The old objections were about this project's runtime - JSON-file stores,
`--workers 1` for an in-process lock, in-memory state, Parquet needing `pyarrow` - and none of them hold any more:
the store is SQLite or a shared PostgreSQL database, several instances are supported, and Parquet is written by
DuckDB. What remains is the product argument: *when* to run something, retrying it and alerting on failure is what
cron, systemd timers, Kubernetes CronJobs and Airflow already do well. So the export itself belongs here - to object
storage, incremental, from the CLI or the API (#89) - and the clock stays with those tools. Still not recommended:
an in-app scheduler with its own cron syntax and time zones, and delivery protocols beyond object storage (SFTP, FTP,
WebDAV), each a new credential type and failure mode.

## 36. Broader database backend support

**Status: MongoDB shipped as a find-only slice; MSSQL/Oracle/Redis not started.** Snowflake and BigQuery moved to
#77 (with Redshift and Databricks), Mongo aggregation pipelines to #78, and more sources to #75, #76 and #79. Raised
as "support MySQL Workbench, DBeaver, etc." - worth being precise about what that actually means: those are
GUI *clients*, not protocols, and they already work today, because they talk to a real MySQL/PostgreSQL/etc.
server over that database's own wire protocol - the same server a QueryAPIGate connection of that type points
at. QueryAPIGate is never in that path at all: it is the thing being queried *through* (a REST API in front
of a database), not a database a desktop client opens a session with. So there is nothing to add for those
tools by name; the real, useful version of this request is **more of the already-supported dialects'
cousins**: `SUPPORTED_DB_TYPES` today is `mysql, postgres, clickhouse, sqlite, h2, jdbc, duckdb, mongo`
(`queryapigate/config.py`) - MariaDB rides in under `mysql` and any JDBC-reachable database already rides in
under `jdbc`, but there is no native driver (its own runner in `queryapigate/runners.py`, its own
`schema.py` catalogue query, its own connection-form fields) for **MSSQL/SQL Server, Oracle, Redis,
Snowflake or BigQuery** - each a real, commonly-requested backend on its own merits.

**Impact:** the project's pitch is "expose *your* database as a governed REST API" - every dialect it can't
speak is a team it can't help at all, not a team that gets a worse experience.

**MongoDB (shipped, find-only):** a `mongo` connection type, ad-hoc and saved `find()` queries (`POST
/execute_mongo`, saved queries with `query_type: 'mongo'`), collection listing in the Schema tab (as
`{'type': 'collection', 'columns': []}` - no field-level introspection, since collections are schemaless),
and database listing/switching (native to Mongo, unlike the SQL dialects' catalogue-query approach). See
`queryapigate/mongotools.py` (JSON-document placeholder substitution and the `$where`/`$function`/
`$accumulator` guard - the non-SQL sibling of `sqltools.py`) and `engine.execute_mongo()`. Deliberately not
included, each its own separately-scoped follow-up: aggregation pipelines, insert/update/delete (there is no
write path at all yet, not even behind `QUERYAPIGATE_ALLOW_WRITES` - see `engine.execute_mongo()`'s
docstring), per-field schema sampling, `cache_ttl` for a saved Mongo query, streaming (`?stream=true` 400s
for one), a dedicated query-builder UI (Run SQL and the saved-query form currently use one JSON textarea -
`{"collection", "filter", "projection", "sort"}` - rather than separate form fields), and Postman export
(a saved Mongo query is silently excluded from `queryapigate/postman.py`'s output, same as it always was for
anything without a `sql_query`).

**Notes (remaining dialects):** each is a real, separately-scoped unit of work, not one ticket - a new
`_Driver` subclass in `runners.py` (`connect`/`query`/`stream`, its own parameter style and literal-quoting
rules for `sqltools.py`'s guard), a schema-introspection query in `schema.py` (MSSQL/Oracle have a normal
`information_schema`-shaped or close-enough catalogue, same shape MongoDB's `fetch_schema()` branch proves
out for a non-relational one; Redis has no schema concept at all - "list tables/columns" would need to be a
no-op or something else entirely), a new admin-UI form field set if the dialect needs something the current
form doesn't ask for, and a new optional dependency group in `pyproject.toml` (mirroring how
`mysql-connector-python`, `psycopg2`, `pymongo` etc. are already optional extras, so installing QueryAPIGate
never pulls in every driver for a dialect nobody uses). MSSQL and Oracle are the most natural next two (both
relational); Redis (non-relational, no query language to speak of) and Snowflake/BigQuery (cloud warehouses
with their own auth models - key pairs, service accounts) are each a bigger, more different-shaped addition
and worth scoping separately rather than bundled into "add a driver."

## 37. Primary/foreign key markers in the schema browser's Columns tab

**Status: shipped for `mysql`/`postgres`/`sqlite`/`duckdb`.** The Columns tab (`schema.py`'s `fetch_schema()`,
rendered by `ui.py`'s `schemaBrowser()`) now shows a "PK" badge and a "FK → table.column" badge next to a
column's type - exactly the two facts that matter most when deciding how to `JOIN` against a table you're
seeing for the first time.

A new `_KEY_QUERIES` per dialect (`schema.py`), run as a second, additive query and merged onto the columns
the base `_QUERIES` already built - wrapped in a `try/except` so a permissions error or an unexpected
catalogue shape degrades to "no badges" for that connection, never breaks schema browsing that already
worked (the same discipline `sqlflow.py` established). SQLite folds straight into its *existing* query
instead (`pragma_table_info()` already returns a `pk` flag, `pragma_foreign_key_list()` joins cleanly) -
verified for real against `sqlite3`. DuckDB is also verified for real, against an actual `duckdb` file
through this project's own `engine.execute_sql` pipeline - worth noting since a first attempt exposed a real
gotcha: `duckdb_constraints()`'s `LIST`-typed columns get stringified by this project's pipeline rather than
passed through as Python lists, so the query indexes the first array element in SQL itself
(`constraint_column_names[1]`) rather than post-processing a string. MySQL and Postgres use standard,
well-documented `information_schema` patterns but are **not independently verified against a live server in
this environment** (no embedded/pure-Python path the way SQLite/DuckDB have) - worth a real smoke test
before leaning on them hard.

**Deferred, explicit gaps, not bugs:** **H2** is left out entirely - its `information_schema` constraint
shape isn't verifiable here (no JVM/JDBC access), and a guessed query risks a silently-wrong badge, a worse
failure than no badge. **ClickHouse** still reports neither - no real foreign-key concept, and its primary
key is an informational `ORDER BY`-style table clause, not a per-column constraint the others report the
same way. **Composite (multi-column) keys** report only their first column (Postgres's `constraint_column_usage`
join and DuckDB's `constraint_column_names[1]` both have this limitation) - a composite key still gets a
badge, just not a fully accurate multi-column one.

## 38. A "show CREATE TABLE" icon in the schema browser

**Status: shipped for `mysql`/`sqlite`/`clickhouse`**, exactly the split this entry originally scoped -
Postgres/H2/DuckDB/Mongo remain the documented, deliberate remainder below. A new ⌸ icon next to the
existing copy-starter-query (⧉) and preview (👁) icons in Run SQL's schema browser shows a table's real
`CREATE TABLE` text (`GET /connections/{name}/table_ddl`, `schema.fetch_table_ddl()`).

SQLite is free - `sqlite_master.sql` already *is* the original DDL text, fetched with this project's own
`:name` bound-parameter convention (`table_name` is a genuine bound value, never interpolated). MySQL and
ClickHouse each have a single `SHOW CREATE TABLE` statement, verified as real syntax but **not
independently tested against a live server in this environment** (no embedded path for either, the same
honesty note #37's MySQL/Postgres key-query work already carries). Since no driver supports parameter-
binding for an identifier the way it does for a value, the real safety mechanism is an existence check:
`table_name` (arriving on the request) must already be a table `fetch_schema()` itself reported before any
DDL query is ever built - a plain identifier-character regex runs as defense-in-depth after that, not
instead of it. Verified directly: a real SQLite table's DDL comes back correctly, a nonexistent table name
and a SQL-injection attempt both get rejected as 404 before reaching a SQL string (confirmed the target
table is untouched afterward), and an unsupported dialect gets a clear 400, not a crash.

Only wired into Run SQL's own schema browser, not the saved-query form's embedded one - that one already
lives inside the shared drawer this feature also needs, and opening it there would clobber the very form
it's shown inside.

**Deferred, not a gap:** PostgreSQL has no built-in single-statement equivalent - real DDL needs
reconstruction from `pg_catalog`/`information_schema` (columns, defaults, indexes, constraints each their
own query), the well-known reason third-party tools like `pg_get_tabledef` exist - a real follow-up, not
this slice. H2/DuckDB are left out the same way they were for #37 - unverified completeness in this
environment. Mongo has no DDL at all (schemaless) - the icon is already hidden for it, along with every
other unsupported dialect.

## 39. Autocomplete columns while typing in the SQL editor

**Status: shipped as its table-scoped slice only.** Typing `alias.` or `table.` (a table already named in a
`FROM`/`JOIN`) in either SQL editor (`$('run-sql')` in Run SQL, `$('q-sql')` in the saved-query form) now
pops up that table's columns, filtered as more letters are typed, accepted via Enter/Tab/click, dismissed
via Escape/click-away. `extractTableAliases()`/`attachColumnAutocomplete()` (`ui.py`) resolve the alias with
a lightweight `FROM`/`JOIN` regex - not `sqlflow.py`'s real parser, which is scoped to finished, saved SQL
and would fail constantly against text that's routinely mid-keystroke - filtered against `SQL_KW` so a bare
`FROM t WHERE` doesn't misread `WHERE` as an alias. Columns come from the existing `schemaCache` (no new
backend work); caret placement uses the classic hidden-mirror-div technique; the popup's keydown handler
runs in the capture phase so it can `stopImmediatePropagation()` and safely pre-empt `bindEditor()`'s
existing Tab-inserts-two-spaces behaviour while it's open. No popup at all for a Mongo connection's JSON
editor, and no popup when the alias doesn't resolve (never falls back to an unscoped "every column" dump).

**Deferred:** the "dumb" flat suggestion (every column across every table, suggested anywhere while typing,
not just after `alias.`) - still a distinct, separately-scoped trigger design, and still blocked for Mongo
specifically on the same schema-sampling gap BACKLOG #36 already notes (v1's Mongo schema is collection
names only).

## 40. Real SQL parsing for the Access tab's "Query flow" panel

**Status: shipped as a table/join-extraction v1 only.** Until now the only "which tables does this query
touch" signal anywhere in the app was `computeTableMatches()` (`ui.py`), a client-side word-boundary text
search over the raw SQL - explicitly documented in its own comment as "not real parsing," with known false-
positive/negative risk from aliases, comments and string literals. The user wanted a detailed per-query
visualization on the saved-query detail view's Access tab (shipped in 0.9.0); that need was the forcing
function for finally adding a real parser rather than building more UI on top of the heuristic.

New `queryapigate/sqlflow.py` parses a saved query's SQL with `sqlglot` (new `flow` extra) and extracts its
tables and joins; `GET /query_flow` serves it. Never touches `sqltools.validate_sql` or any execution path -
a parse failure just shows an explanatory line, never blocks or raises.

The Access tab's Query flow panel shows this as a real node-link diagram - tables (with join edges between
them) flowing into the query, flowing out to the keys/roles that can call it (`queryReach()`, already shared
with `accessBox()`/the API Keys/Roles tabs, so this can never disagree with them) - the detailed per-query
visualization originally asked for. Still no new charting/graph-rendering dependency, per the user's explicit
choice: `renderFlowDiagram()` (`ui.py`) renders the node boxes as ordinary HTML (reusing `.tag`/`accessPill()`
exactly, so styling matches everywhere else) with a single thin SVG layer just for the connecting lines,
positioned from each node's real `getBoundingClientRect()` after layout rather than hand-rolled position math
- matches this project's stance of bar rows over charts elsewhere. Capped at 10 nodes per column with a
"+N more" hint pointing at the full lists already on this same tab, rather than an unbounded diagram.

The Access map screen's own "which queries reference this table" filter now also uses real parsing where
the connection's dialect supports it (the same `PARSEABLE_DIALECTS` list, client-side in `ui.py`):
`computeTableMatches()` calls `GET /query_flow` per candidate query and matches against its real `tables`
list, falling back to the original text-search heuristic per-query when parsing isn't available for the
dialect or fails on that query's SQL - so h2/jdbc/mongo connections, and any unparseable query, keep working
exactly as before. Shares `queryFlowCache` with the Access tab's own panel, so the two can never disagree.

`formatSql()` (the SQL tab and the Access map's query info popup, used whenever a saved query's stored SQL
has no line breaks of its own) now also prefers a real `sqlglot` pretty-print, via the same `GET
/query_flow`'s new `formatted` field, when the dialect supports it and the query has no legacy `{name}`
brace placeholder (`sqlglot` has no notion of that convention and misparses it) - `formatSql()`'s original
token-based reflow remains the fallback for everything else. `sqlglot` parses this project's `:name` bound
parameters natively, so they round-trip unchanged in the pretty-printed output.

**Deferred, each its own separately-scoped unit of work:** column-level lineage; real write-target detection
(the #21 table-allow-list note above still applies - this is read-only best-effort, not a security guard).
(Table-scoped autocomplete, once flagged here as a possible use of this parser, shipped instead via a
lightweight regex - see #39 - not this module; `sqlflow.py` stays scoped to finished, saved SQL.) **H2/JDBC
connections are permanently out of scope for real parsing**, not a gap to fill later - those can point at
any vendor's SQL over a generic bridge, and there is no "generic JDBC" sqlglot dialect to guess at; both
keep using the text-search fallback everywhere it applies.

## 41. A Home tab for the admin UI

**Status: shipped.** Opening the admin UI dropped straight onto the Connections table (or wherever a
returning session last was, via `sessionStorage`) with no at-a-glance sense of what's on the server or what
happened recently. A new first tab, "Home" - stat tiles (connections active/total, saved queries, API keys,
roles, requests, error rate), the 5 most recent audit log entries (click one to jump to its likely tab, via
a plain substring match on the action name - `homeActivityTarget()`), and quick actions (Run SQL, New saved
query, New connection, Help).

No new backend endpoint: `refreshAll()` already loads connections, saved queries, API keys, roles, the
audit log and metrics on every page load regardless of active tab, so `renderHome()` (`ui.py`) is purely a
new view over caches those loaders already populate, plus one small addition - `loadMetrics()` now keeps
its parsed series in a module-level `metricsSeries` rather than handing it straight to `renderMetrics()`
and discarding it, so Home's requests/error-rate tiles cost no second fetch. `renderHome()` is called from
the tail of each of the six loaders it depends on (the same cross-cutting-refresh pattern `loadAuditLog()`
already used to keep the Connections screen's Deleted tab in sync), so it can never show stale numbers
regardless of which loader finishes first. Becomes the default landing tab for a fresh session; a returning
user's remembered last tab still takes over exactly as before.

**Strengthened afterward:** a "Recent API requests" panel, auto-refreshing every 5 seconds while Home is
the visible tab (`pollRecentRequests()`, a lightweight `GET /list_files` poll - not the full `loadQueries()`
pipeline, which also drives the Saved Queries screen's own state/DOM). Built entirely from
`execution_history`, already returned in full by `GET /list_files` (`store.list_saved()`) and already used
by the per-query History tab - `aggregateRecentExecutions()` just flattens it across every saved query and
version. There is no true in-flight-request tracking anywhere in this app (metrics only exposes an
aggregate *count*, `queryapigate_active_queries`, not per-request identity), so this is deliberately a
recent-**completed**-requests tail, not a live in-flight view - and only saved-query runs through
`/q/<name>` are recorded this way, not ad-hoc `/execute_sql` calls from Run SQL, which have no saved query
to attach a history entry to.

## 42. An MCP server exposing saved queries as tools

**Status: shipped, for read-only saved queries only** - `queryapigate mcp` (needs
`pip install "queryapigate[mcp]"`, and Python >= 3.10, the `mcp` package's own floor, higher than this
project's own `>=3.9`) starts an MCP server, on its own port (`QUERYAPIGATE_MCP_PORT`, default 5001),
separate from `queryapigate serve` - MCP's Streamable HTTP transport is ASGI-native, this app is WSGI (Flask
on gunicorn, `--worker-class gthread` per #43), and bridging the two into one process would have meant
either an ASGI-capable worker for the *whole* app or a WSGI/ASGI bridge with its own streaming edge cases;
a separate process is the same shape "run gunicorn for the API" already is, not a change to how the REST
API is served. What actually matters for correctness - reusing `apikeys.py`/`store.py`/`app.run_saved()` by
direct Python import, not an HTTP round-trip back to the REST API - holds regardless of the process split.

Built exactly as this entry's own notes scoped it: `tools/list` (`mcp_server.list_tools_for()`) reuses the
exact same `apikeys.can_run_saved()` scoping `GET /catalog` already enforces, computed fresh on every call
(never cached - two different API keys reach different queries, proven by a test asserting `tools/list` and
`/catalog` always agree, not by hand-duplicating an expected set); `inputSchema` reuses `params.json_schema()`
verbatim, the same translation `/openapi.json` already uses. `tools/call` (`mcp_server.call_tool_for()`) runs
a query through `app.run_saved()` itself - the exact function `GET /q/<name>` uses - via a synthetic Flask
`test_request_context()` rather than a parallel execution path, so the connection-grant check, param
resolution, `cache_ttl` caching, `execution_history` recording and #43's live Home-tab broadcast all fire
exactly as they do over REST (verified: a `cache_ttl`-carrying query's second identical call is provably
served from cache - `execution_history` gains exactly one entry across both calls, not two - and a query run
via MCP shows up in the REST server's own History tab immediately, checked against two servers actually
running side by side against the same `QUERYAPIGATE_HOME`).

**Only read-only saved queries become tools** (`sqltools.first_keyword() in READ_ONLY_STATEMENTS`, plus any
Mongo `find()`, always read-only) - a write-capable query stays reachable over REST as before, per the scope
decision made with the user up front: exposing a write over MCP needs a `destructiveHint` classification this
codebase has no existing constant for (see the notes below, unchanged) and a considered decision on
confirming an LLM-initiated write before it executes - real, separately-scoped follow-up work, not bundled
into this first slice. A tool call's result is capped at `QUERYAPIGATE_MCP_MAX_ROWS` (default 200 rows),
independent of the REST API's own `QUERYAPIGATE_MAX_PAGE_SIZE` default, since an LLM's context can't hold a
large result the way a human paging through the admin UI can; a caller-supplied smaller `page_size` is still
honored. A failed call is reported as a normal MCP result with `isError: true` (translating `ApiError` at
the one MCP boundary, per this entry's own "structured tool errors" note below), not a transport-level error.

Verified against the full test suite (840 tests, including a real end-to-end test with the actual `mcp` SDK's
own client talking to a real running server - not just `tools/list`/`tools/call` shapes checked in isolation),
ruff/mypy, and a real CLI run with `queryapigate mcp` and `queryapigate serve` running side by side against
one `QUERYAPIGATE_HOME`, called from a real MCP client.

**Two ad-hoc tools shipped as a follow-up**: `list_tables` (schema discovery) and `execute_sql` (read-only
ad-hoc SQL), not tied to any saved query - the gap between "an agent can call queries a human already
saved" and "an agent can work with a connection directly." Both gated by the same `connections` grant
REST's `/connections/<name>/schema` and `/execute_sql` already check, reusing those exact permission checks
and execution functions (`schema.fetch_schema()`, `engine.execute_sql()`) rather than a parallel path.
`execute_sql` is hard-forced read-only regardless of the calling key's own `allow_writes` grant - the same
read-only-over-MCP rule saved queries already follow, now applied to ad-hoc SQL too - and still honors a
key's `allowed_tables` restriction if it has one. See
[documentation/MCP.md](documentation/MCP.md#ad-hoc-tools-list_tables-and-execute_sql).

**Making a saved query a genuinely first-class MCP tool, not just a REST endpoint wrapped in MCP's shape:**
real MCP tool concepts, and what each needs from a saved query's current definition - shipped/open status
per item, now that v1 is built:

- **`description`** - **shipped as-is.** Reused verbatim from the saved query's own `description` field for
  v1 - still written for admins, not the model, but no new field invented for this slice.
- **`inputSchema`** - **shipped.** `query_parameters` -> JSON Schema via `params.json_schema()`, the same
  translation `/openapi.json` already used. Zero new data, as scoped.
- **`outputSchema`** - **shipped, as a generic result-envelope schema, not per-column.** Every row-returning
  tool (a saved query, `execute_sql`) declares `{"rows": [...], "truncated": <bool>}`; `list_tables`
  declares `{"tables": [...], "truncated": <bool>}`. Every successful call now also returns a matching
  `structuredContent`, verified round-tripping through the real `mcp` SDK's own client, not just this
  module's own dict shape. **Breaking change** to the text-content shape (a bare JSON array with an
  ad-hoc truncation suffix string, before this) - flagged under this project's own versioning policy (see
  CHANGELOG.md's "Versioning and compatibility" section). Real per-column types remain un-started design
  work if ever wanted - a saved query's result columns are still only known once it runs, not from its
  stored definition, and declaring them accurately would need a genuinely new admin-authored field.
- **Annotations (`readOnlyHint`/`destructiveHint`/`idempotentHint`)** - **`readOnlyHint`/`idempotentHint`
  shipped** (both always `True` for the read-only-only v1 tool set). **`destructiveHint` still not built** -
  moot for now since nothing destructive is exposed at all; still no `DESTRUCTIVE_STATEMENTS` constant to
  reuse if/when write-capable tools are added.
- **Structured tool errors** - **shipped.** `ApiError` is translated to `isError: true` at the one MCP
  boundary (`mcp_server.call_tool_for()`), not left as a transport-level HTTP status.
- **Result size** - **shipped.** `QUERYAPIGATE_MCP_MAX_ROWS` (default 200), independent of the REST API's own
  page-size default, with a truncation note in the result text.
- **Elicitation for writes** - **still open**, since no write-capable query reaches MCP at all in this
  version - the confirmation-flow decision this note flags stays exactly as open as it was, deferred to
  whatever follow-up adds write support.

Net, updated: everything scoped as "close-to-free reuse" shipped, plus the two ad-hoc tools and a generic
`outputSchema`/`structuredContent`. `destructiveHint` and elicitation for writes remain the real new design
decisions this entry always said they'd be, both still open because both are only meaningful once
write-capable tools exist - not needed for a read-only-only version.

## 43. Server-Sent Events (SSE) for live updates, instead of polling

**Status: shipped**, for exactly the one consumer this entry's own note flagged as the place to start: Home's
"Recent API requests"/"Slowest queries" panels, which used to poll `GET /list_files` (the whole saved-queries
catalog) every 5 seconds. A new `GET /events` (admin only) streams one `data: {...}` line per saved-query
execution as `store.record_execution()` records it (see the new `app._record_and_broadcast()` wrapper around
every one of its call sites - `run_saved`, `run_saved_mongo`, and the streamed-export history recorder), and
the client patches the change straight into its already-loaded `filesCache` instead of refetching - a new row
now appears in well under a second instead of up to 5. Falls back to the old poll if the stream can't be
reached or drops (fail-open, matching this app's usual treatment of a side channel failing).

Built exactly per this entry's own prior correction: a new in-process `Broadcaster`
(`queryapigate/broadcast.py`, one instance per Flask app in `app.extensions`, a bounded `queue.Queue` per
subscriber that drops rather than blocks a stuck client) - correct for the documented single-process
deployment, no Redis needed for correctness. Given the same swappable-backend shape `cache.py`/`rediscache.py`
already established for the response cache (`subscribe()`/`unsubscribe()`/`publish()`), so a future
Redis-pub/sub variant is a clean addition if QueryAPIGate is ever scaled to several *instances* behind a load
balancer - not built now, since nothing needs it yet.

One real blocking bug found and fixed along the way, not previously known: the Dockerfile's gunicorn command
was `--workers 1 --threads 8` with no `--worker-class` set, so it silently ran gunicorn's default `sync`
class - `--threads` only takes effect under `gthread` (or another threaded/async class), so the existing
`--threads 8` flag had never actually been doing anything. Under `sync`, a long-lived SSE connection would
have blocked every other request to the single worker for as long as that one client stayed connected -
`--worker-class gthread` was added to close this before shipping SSE at all, verified against a real
container (a held-open `/events` connection no longer delays a concurrent `/health` request).

The browser's native `EventSource` API cannot set the `X-API-Key` header every other admin request already
uses (and this app has no cookie-based auth to fall back on), so the client reads the stream with `fetch()`'s
streamed response body instead - same wire format, just read manually, so header-based auth keeps working
unchanged rather than putting the key in the URL. Every other item this entry originally listed as a future
consumer (the example dashboard's KPI queries, Metrics' manual refresh) is still poll/manual-refresh-based,
not converted - the event's own shape (`{'type': 'execution', ...}`) leaves room for a future `'type': 'audit'`
or similar to reuse the same connection, but nothing beyond saved-query executions is wired up yet.

**`GET /events` opened to any authenticated key, filtered per subscriber** - was admin-only, broadcasting
every execution to the one admin connection; a real question came up (a mobile app with per-user logins
wanting its own live feed, not the whole server's) that exposed this as a real gap, not just an unasked-for
extra. `Broadcaster.subscribe()` now takes an optional `key_name` filter (`broadcast.py`) - `None` for the
admin key's own subscription, unchanged from before (still sees everything); any other value means "only
events published under this exact key name." `publish()` now requires the triggering key's name as an
explicit argument rather than inferring it from the event - `_record_and_broadcast()`'s callers already know
it (`entry['key_name']`), so this is a pure threading-through, not new state. A scoped key now gets a real
personal activity feed: its own saved-query runs, and nothing anyone else's key triggers. Documented in
[API.md](documentation/API.md#live-events-server-sent-events), previously undocumented entirely. Verified:
two scoped keys running the same query, each subscriber sees only its own key's event; the admin key's
subscription still sees both.

## 44. Home tab: surface real health signals, not just counts

**Status: shipped**, exactly the cheap slice this entry scoped - see below for what's still deferred.
Home (#41) showed counts (connections, saved queries, keys, roles, requests, error rate) but nothing that
flagged "something needs attention" - the whole point of a health-focused landing tab. Every signal below
was already computed or loaded somewhere else in the app; this only needed reusing it on Home.

- **Three more stat tiles, zero new fetch.** `renderHome()` already parsed `metricsSeries` for its
  Requests/Error rate tiles - `queryapigate_active_queries` (queries genuinely running right now, the one
  truly live signal available), `queryapigate_pool_idle_connections` and
  `queryapigate_rate_limit_rejections_total` were already computed by `renderMetrics()` for the Metrics tab
  from that same series, just not read by Home yet.
- **A "System health" panel**, placed right after the stat tiles (before Recent activity/Quick actions) -
  flags expired API keys (`isKeyExpired()`) and ones expiring within 7 days (new `isKeyExpiringSoon()`,
  same shape), plus any connection with `usage.errors > 0` (`connectionsCache`, already populated by
  `metrics.summary_for_connection`). Always renders something, even "No issues detected" when clean -
  reassurance is a health signal too, not just alarms. Each issue links straight to the relevant tab.
- **Deferred, heavier:** a true live reachability check per connection (an actual round-trip via
  `/connections/<name>/test` on every Home load, not a usage-history heuristic) - more honest but a real
  per-connection cost paid on every visit, worth scoping deliberately rather than bundling in; p95/avg
  query latency from the existing `queryapigate_query_duration_seconds`/`_request_duration_seconds`
  histograms - real value, but needs histogram bucket math client-side that the three stat tiles above
  don't. Not started.

## 45. More zero-cost improvements: data already loaded, just not reused yet

**Status: shipped**, except one item that turned out not to apply - see below. A handful of small wins,
each surfacing data the app already fetches/tracks somewhere, just not in the place it would actually be
useful - no new endpoint, no new metric, no new dependency for any of them.

- **FK hints in table-scoped autocomplete.** The autocomplete popup (#39) shows a `→ table` hint (the
  column's `foreign_key.table`, full `table.column` detail on hover) next to a foreign-key column, the
  same schema data the schema browser's own badges (#37) already carry - no new fetch.
- **Keys expiring soon, not just already-expired.** The API Keys table now highlights (in `var(--warn)`,
  "(expires soon)") a key expiring within 7 days, alongside the existing already-expired highlighting -
  reuses `isKeyExpiringSoon()` (added for Home's health panel, #44), same `expires_at` field.
- **Slowest queries.** A new Home panel, ranking the exact same `execution_history` data the Recent API
  requests panel (#41) already aggregates - `aggregateSlowestExecutions()` just sorts by `duration_ms`
  instead of `executed_at` - refreshed on the same 5s poll, no separate fetch.
- **Unused roles.** `renderRoles()` already computed a per-role "Keys created from this role" count
  (`keysFrom[name]`) - it just rendered a plain, easy-to-miss "0" for a role nobody's used yet. Now dimmed
  (`mono dim`, the same convention this file already uses for an empty value elsewhere), in both the Roles
  table and a saved query's own Roles tab. No new logic - the count already existed, only its visibility
  changed.
- **FK-aware "copy starter query."** Since #37, a table's columns already carry `foreign_key` in the
  schema cache the browser already holds - `buildSqlSelect()` now generates a real `JOIN`, with real table
  aliases (collision-safe even for a table referencing itself), when a table has foreign keys, instead of
  always a bare `SELECT * FROM table`. A table with no foreign keys produces byte-for-byte the same output
  as before.
- **"Empty collections" - doesn't apply, not shipped.** Checking before building it: a collection isn't a
  standalone entity in this app, it's a derived property of the queries filed under it
  (`openNewCollectionForm()` says so directly - "a collection exists only while a query is in it"). The
  moment a collection's last query leaves it, the collection itself stops existing - there is no empty-
  collection state to flag.

## 46. A per-table reach indicator in Run SQL's Schema browser

**Status: shipped.** The Access map already answers "which queries touch this table, and which keys/roles
reach them" - but only one table at a time, via its own connection+table filter
(`computeTableMatches()`/`queryTouchesTable()`), and only if you already knew to go looking there. Each
table row in Run SQL's Schema browser now shows the same Q/C/W badge inline: green with the real reach
codes when at least one key/role can reach a query touching that table, a muted dot when the table is
touched but only the admin key can run anything against it, and no badge at all when no saved query
touches the table - nothing to say.

Reuses the exact reach machinery already built for the Access map and the Access tab, not a new
computation: `getQueryFlow()` (real per-query SQL parsing, cached), the same text-match fallback for
unparseable dialects/queries, and `queryReach()` (which keys/roles reach a query and how). The one new
piece is `buildTableUsageIndex()` - a single pass over the connection's saved queries building a full
table→queries index at once (each parseable query's real touched-tables already comes back in one
`GET /query_flow` call), instead of the Access map's own one-table-at-a-time lookup repeated per row -
so badging every table costs about what checking one table already cost, computed once per Schema-tab
paint and shared across every row. `tableReachSummary()` unions `queryReach()`'s answer across every
query a table is touched by, so a table reachable via more than one query still shows one combined badge.

Clicking a badge opens a panel (query list + `accessPill()` reach, the same shape `accessBox()` already
uses for one query) with a "View in Access map" link that reuses the exact already-computed matched-query
set instead of recomputing it - the two screens can never disagree about which queries touch a table.
Scoped to Run SQL's own schema browser only, same reason as the DDL icon (#38): the saved-query form's
embedded schema browser already lives inside the shared drawer this feature also needs, and opening it
there would clobber the form it's shown inside.

The panel shows each touching query's actual SQL, not just its name - fetched and formatted the same way
the SQL tab already does (`getContent()` + `queryDisplayText()` + `prettySql()`, real `sqlglot` pretty-
printing when the dialect supports it), rendered in the same read-only `codeBox()` used everywhere else in
the app. The query name stays a clickable heading (still jumps to Saved Queries); the drawer opts into a
new `.drawer.wide` modifier (reset on every `openDrawer()` call so it never leaks into a narrower drawer
used next) to fit the SQL comfortably. Fixed a real race discovered while building this: `buildTableUsageIndex()`
reads the saved-queries list (`filesCache`) synchronously, but the Schema browser's first paint can run
before the initial `list_files` load finishes populating it, permanently caching an empty usage index for
that connection until a manual refresh. A `whenFilesCacheReady()` promise, resolved once by `loadQueries()`'s
first successful load, is now awaited at the top of `buildTableUsageIndex()` so the very first computation
waits for real data instead of racing it.

## 47. A shared, Redis-backed response cache (QUERYAPIGATE_REDIS_URL)

**Status: shipped.** The daily production pain this closes: an OLTP query getting hit hundreds of times a
second. `cache_ttl` on a saved query already existed to absorb that, but `cache.ResponseCache` is
in-process memory only - wiped by every restart, and never shared if the deployment is ever scaled to more
than one instance behind a load balancer. Setting `QUERYAPIGATE_REDIS_URL` swaps in `rediscache.py`'s
`RedisResponseCache` instead, with the exact same three-method interface (`get`/`set`/`size`) `app.py`'s
`cache_lookup()`/`cache_store()`/`run_saved()` already call - nothing downstream changed at all.

One Redis hash per cache entry (`qag:cache:<key>`, `HSET` + `EXPIRE` in a pipeline, plain `HGETALL` to
read), storing `body` as raw bytes (a saved query can render `xlsx`, which is binary - the client stays in
bytes mode, no base64 needed since Redis strings/hash fields are binary-safe), `content_type`, `etag` and a
JSON-encoded `headers` list. Redis's own `EXPIRE` replaces `ResponseCache`'s manual clock-check and
`MAX_ENTRIES` LRU eviction. A cache failure (Redis unreachable, timeout) is always a miss on read and a
silent no-op on write, never a request failure - the etag is still computed and returned from the body hash
either way, so `cache_store()` needs no special-casing. `redis` is imported lazily, only inside
`RedisResponseCache.__init__`, so a user who never sets the var never needs the package - mirrors how every
DB driver in `runners.py` is imported lazily too. `config.check_settings()` validates the URL scheme and
that `redis` is actually importable at startup (not connectivity - consistent with how database connections
themselves are validated lazily, on first use); a new `redis` extra (`pip install "queryapigate[redis]"`) is
standalone, not folded into `all`/`server`. Fully unit-tested against a small in-memory fake client (no real
Redis server, no new test dependency), matching how `runners.py`'s own DB drivers are tested via mocked
cursors, plus one test class that swaps the fake-backed `RedisResponseCache` into a real `create_app()` and
re-runs the miss/hit/304 flow through actual HTTP requests to prove backend parity.

**Explicitly out of scope, by the user's own call when this was scoped:** making the file-based store
(connections/saved queries/API keys, `store.py`) safe for more than one worker process - that stays a
separate, much larger project (real cross-process locking or a datastore migration touching 10+ locked
sections throughout `store.py`). `--workers 1` remains the documented recommendation regardless of this
cache. SSE (#43) also stays separate, not built here - see the correction added to #43's own entry.

## 48. A Caching screen showing response-cache status and stats

**Status: shipped.** #47 shipped the Redis-backed cache but left no way to see it working - `/settings`
reported the backend but nothing about hit rate, entries, or which queries were actually being cached.
A new "Caching" tab (beside Metrics) closes that gap, built entirely from data the app already computes:

- Two new `/metrics` counters (`queryapigate_cache_hits_total`/`queryapigate_cache_misses_total`) and a
  `queryapigate_cache_entries` gauge, added to `metrics.py`'s existing render pipeline the same way
  `queryapigate_rate_limit_rejections_total`/`queryapigate_pool_idle_connections` already work. Hits/misses
  are counted in `app.py`'s existing `after_request` hook from the `X-Cache` header a cacheable response
  already carries - zero changes to `cache_lookup()`/`cache_store()`/`run_saved()`. Entries comes from
  `.size()` on whichever cache backend is live (`app.extensions['queryapigate_cache']`, passed into
  `metrics.render(cache=...)` by the `/metrics` route, since the cache lives per-Flask-app rather than as
  a module-level singleton the way `pool.py`'s shared pool does).
- The UI tab reuses `settingsData` (already loaded, `#47`'s "Response cache" section) for the backend
  identity, and the already-parsed `metricsSeries` for hits/misses/entries/hit-rate - no dedicated endpoint.
- The one genuinely new piece: `store.list_saved()` didn't expose a version's `cache_ttl` at all (only
  `/catalog` did, which the admin UI never fetches) - added it to `/list_files`' existing payload so the
  Caching tab's "which queries are actually cached" table costs no new fetch either, same as everything
  else on this tab. That same field addition also let the Saved queries detail view grow a "Cached · Ns"
  chip alongside its existing version/latest/status ones (`renderDetail()`) - zero new fetch there either.
- Found and fixed the same race BACKLOG #46 already ran into once: `renderCaching()` was only re-triggered
  from `loadMetrics()`/`loadSettings()`, not `loadQueries()` - so the cache_ttl table's very first paint
  could run before `filesCache` was populated and never repaint. Now called from all three loaders, same
  "tolerate whichever independent fetch lands last" pattern `renderSettings()` already uses.

## 49. A per-query "Cache" tab - view and edit cache_ttl in place

**Status: shipped.** `cache_ttl` could previously only be set when saving a new version - no quick way to
turn caching on/off or retune the TTL for an existing version. A new "Cache" tab (saved-query detail view,
right after Access) closes that gap:

- Editing `cache_ttl` is treated exactly like moving a query's collection already is: **not a new version**.
  `store.set_collection()`'s own docstring already states the precedent ("Not a new version - the SQL did
  not change - and nothing else in the file is touched") - a new `store.set_cache_ttl(ref, version, ttl)`
  mutates the target version's `cache_ttl` in place (truthy → stored, falsy → removed, mirroring how
  `save_version()` itself only ever writes the key when it's truthy) under the same file lock/atomic write
  `set_collection()` uses, rather than going through `save_version()`'s always-`max+1` path.
- Scoped to one specific version, not "the query" - `cache_ttl` is per-version data today (`run_saved()`
  reads it off whichever version actually ran), so the tab edits `v`, the version currently selected via
  the existing version chips, exactly like the History/Curl/SQL tabs already are.
- New `PUT /saved_sql/<name>/cache_ttl` (admin only, `?version=` defaulting to latest), modeled directly on
  `move_query()`'s `PUT /saved_sql/<name>/collection` - same admin-only/audited/in-place shape. The
  validation rule itself (non-negative integer) was extracted out of `definitions.py`'s
  `validate_definition()` into a shared `validate_cache_ttl()` so saving a new version and editing an
  existing one's cache_ttl can never disagree about what's valid.
- "On/off" is just `cache_ttl` being positive vs. `0`/absent - no new boolean flag on disk or in the API;
  the UI toggle is a convenience that remembers the last-typed TTL so turning caching back on doesn't lose
  it. Saving reloads `filesCache`, so the existing "Cached · Ns" header chip (#48) and the Caching tab's own
  table both stay in sync immediately, with no page reload.

## 50. A tables/joins flow diagram on the SQL tab

**Status: shipped.** The Access tab's "Query flow" diagram (tables with join edges, flowing into the query,
flowing out to the keys/roles that reach it) is now also shown on the SQL tab - scoped down to just the
query's own structure, since that tab isn't about reach. `renderFlowDiagram()` gained a nullable `reach`
parameter: `null` renders only the tables/query columns and skips the reach column and its edges, sharing
every other line of the existing diagram/edge-drawing code (`anchor()`/`curve()`/`edge()`/`label()`, the
table↔query edges) rather than duplicating it into a second function. A new `renderSqlQueryFlowPanel()`
mirrors `renderQueryFlowPanel()`'s exact fetch-then-paint shape and shares the same `queryFlowCache` (keyed
by filename:version) every other flow consumer already uses - free if the Access tab already loaded this
query's flow, one `/query_flow` call otherwise.

## 51. A per-query "Metrics" tab, after Cache

**Status: shipped.** History already lists every raw run of the selected version, but there was no
at-a-glance summary. A new "Metrics" tab, right after Cache, aggregates the exact same
`v.execution_history` array History renders as a raw table - no new fetch, same per-version scope as
History/Curl/SQL/Cache. Tiles: total runs, success rate (red below 95%, same `statTile(..., warn)` pattern
the top-level Metrics tab's own error-rate tile uses), avg/slowest duration, avg rows returned (success
runs only), last run. A "Runs by caller" `barCard` appears only when more than one distinct `key_name` shows
up - a one-bar chart says nothing a stat tile hasn't already. Reuses `renderMetrics()`'s own
`statTile()`/`barCard()` verbatim rather than inventing a second visual language; a cache hit already never
appears in `execution_history` in the first place (see `ExecutionHistoryInteractionTests`), so every number
here is already, correctly, about real runs only.

## 52. A "requests per day" chart below the meta row

**Status: shipped.** The saved-query detail header's meta row (connection/collection/author/modified/tags)
is always visible regardless of which subtab is open - the user wanted a daily request-count chart right
below it, in a box roughly 3x that row's height. New `dailyRequestCounts(history)` buckets the selected
version's `execution_history` by calendar day (`executed_at`'s first 10 characters, already
`YYYY-MM-DD...`), zero-filled from the first to the last day recorded so a quiet day is a real zero bar
rather than a gap - a column chart, per the dataviz skill's own "trend over time, discrete counts" guidance,
not a line (which would wrongly imply interpolation between days). Single hue (`var(--accent)`, already used
everywhere else in the app - no new palette to validate), plain `div` bars the same technique `barCard()`'s
horizontal bars already use, just vertical. Only the tallest bar is direct-labelled (the extreme, per
"label selectively"); every bar carries an exact date/count native `title` tooltip instead of a custom hover
layer, matching how `reachDot()` and others already do this. Omitted entirely (returns `null`) when there's
no history, same as every other conditional chart in this file.

## 53. Move connections, saved queries, API keys, roles and the audit log off JSON files onto SQLite

**Status: shipped, both phases.** Every store used to be a plain JSON file, serialized
through one process-local `threading.RLock` - exactly why the Dockerfile and docs pin `--workers 1`, since
that lock protects concurrent *threads* in one process, not concurrent *processes* (surfaced while scoping
#47's Redis cache). New `queryapigate/db.py` owns a `queryapigate.db` SQLite file (one connection per thread,
WAL mode, `foreign_keys=ON`, a `busy_timeout` so lock contention waits instead of raising) with a hybrid
relational/JSON schema - structured columns only for what's filtered or joined on (name, collection, active,
version, status), everything else (host/port/user/password, per-dialect fields, tags, query_parameters) kept
flexible as a JSON blob column, same as it always was inside a `.json` file. Every `store.py` public function
(`read_connections`, `update_connections`, `resolve_saved_file`, `load_versions`, `save_version`,
`set_cache_ttl`, `record_execution`, `move_collection`, etc.) kept its exact name, signature and return
shape, so the ~10 other modules that call into it - `app.py`, `engine.py`, `runners.py`, `examples.py`,
`collection_admin.py`, `cli.py` and the rest - needed zero changes. Compound "read, mutate, write" operations
(saving a new version, moving a query between collections, recording an execution and trimming its history
to the last 50) became real, all-or-nothing SQL transactions - a genuine correctness upgrade over the old
single coarse lock, not just a port; `move_collection()` in particular is now atomic across every query it
touches, where before each file was only atomic on its own. Rather than a separate, explicit
`migrate-to-sqlite` command (the original plan), a real Docker Compose CI regression - the app no longer
reading `db_connections.json` at all, on a fresh read-only-mounted `/data` - led to a simpler design:
`store.import_legacy_data_if_empty()` runs once on startup (`create_app()` and the CLI's `main()`), only when
the relevant table is completely empty, reading whatever legacy JSON is there and importing it without ever
touching or deleting the original files. `GET /view_file_content` (the admin UI's "Show raw file" toggle) and
the `filepath` field on saved-query responses - the two places file-based storage reached the public API -
keep working unchanged: `resolve_saved_file()` now resolves down to a canonical name rather than a real path,
and `/view_file_content` reconstructs the identical JSON text a saved-query file always looked like from
`load_versions()`'s output. Verified against the full test suite, a real `docker compose up -d --build --wait`
run, the CLI's `init`/`examples load`/`export`/`collection export|import` commands, and a real browser check
that History, the per-query Metrics tab and the requests-per-day chart all still read correctly from
`execution_history` now living in SQLite. (Phase 1.)

**Phase 2** moved the three stores Phase 1 deliberately deferred - `api_keys.json`, `roles.json` and
`audit_log.json` (all owned by `apikeys.py`, roles included - not a separate module) - onto the same
`queryapigate.db`, following the identical contract-preservation and hybrid-schema design Phase 1
established: `api_keys`/`roles` get real columns for what `authenticate()`'s per-row scan and `is_expired()`
need (`hash`, `active`, `expires_at`, `created_at`) plus a `details_json` blob for everything else;
`audit_log` mirrors `execution_history`'s own shape (`entry_json` verbatim, `timestamp` as a real column),
and its "keep the newest N" cap became the identical per-insert indexed `DELETE ... LIMIT -1 OFFSET ?` trim
`execution_history` already used, replacing a whole-file read/append/rewrite. Every `apikeys.py` function
(`create_key`, `update_key`, `delete_key`, `create_role`, `update_role`, `delete_role`, `authenticate`,
`collection_grants`, `rewrite_collection_grants`, ...) and `store.record_audit()`/`read_audit_log()` kept
their exact name, signature and return shape - `authenticate()` in particular still fetches every key row and
compares each one in Python with `hmac.compare_digest()`, deliberately not "optimized" into an indexed
lookup, since that per-row scan is what makes a wrong-key guess and a right-key-for-someone-else guess take
the same time. One deliberate design choice, decided explicitly rather than defaulted into: `rename_collection()`
and `examples.load()`/`unload()` were **not** wrapped in one bigger atomic transaction even though every store
they touch is now SQLite - both are explicitly documented and tested as resumable/idempotent-by-design, not
atomic (`rename_collection()`'s own docstring: "an interruption at any point leaves grants that are a
superset of the intended result... running the same rename again completes it" - a real, load-bearing
mid-flight state a wrapping transaction would silently roll back and break); `examples.load()` also writes a
real on-disk SQLite file (the bundled example database) mid-sequence, a side effect no `queryapigate.db`
transaction could ever undo anyway. So `store.lock` still wraps the same call sequences it always did - only
what happens *inside* each call changed, from a JSON rewrite to a SQL transaction. The same
`import_legacy_*_if_empty()` first-boot bootstrap pattern Phase 1 proved out covers all three new stores too.
Verified against the full test suite (802 tests), a real dev server (create a key and role, generate audit
entries, restart, confirm everything persisted and the key still authenticates), a hand-built legacy home
with all five old JSON files and no `queryapigate.db` (every entry round-tripped, originals left untouched),
a real `examples load`/`unload` CLI cycle, direct `sqlite3` inspection of every new table, and a real browser
check of the API Keys/Roles/Audit log admin UI tabs. Every persistent store this app owns is now SQLite-backed
with real cross-process transactions - `--workers 1` is still the recommendation, but the reason changed: not
because any file needs an in-process lock (that's gone), but because the built-in rate limiter and in-memory
`/metrics` are still per-process state with no cross-worker aggregation, a distinct, separately-scoped gap
this migration doesn't touch.

## 54. Surface the MCP server's status in the admin UI

**Status: shipped**, as a Settings row only - the two sub-decisions below resolved in favor of the smaller
option, confirmed explicitly rather than assumed. `config.describe_settings()` gained an `mcp` section (same
file/function the `cache` section from #43/#47 already lives in) with a `QUERYAPIGATE_MCP_PORT`/
`QUERYAPIGATE_MCP_MAX_ROWS` row each, rendered by the Settings screen's existing generic section/row
machinery - no `ui.py` changes needed, since every section already renders the same read-only "effective
value and whether it's the default" shape. **No reachability check**: the section's own description says
plainly that `queryapigate mcp` is a separate process this one doesn't start or probe, rather than showing a
green/red dot that would just be guessing (the REST process serving `/ui` has no way to know whether a
*different* process is actually up without adding a probe request, its latency, and its own failure mode to
every `/settings` load - deliberately not done). **No tool-listing panel** either: the richer treatment
(listing what `tools/list` would currently return for the admin key, via `mcp_server.list_tools_for()`,
closer to how #48's Caching screen became its own panel) was scoped out in favor of the minimal row-only
version. Both remain open, smaller follow-ups if wanted later, not started.

**Both follow-ups shipped later.** A "Reachability" panel with a "Check now" button (`GET
/settings/mcp_status`, a plain TCP connect attempt against `QUERYAPIGATE_MCP_PORT` - not a full MCP
handshake) - on demand only, exactly preserving the original reasoning against an automatic check: it never
runs as part of loading `/settings`, only on an explicit click. A "Tools" panel (`GET /settings/mcp_tools`)
listing every tool `list_tools_for(apikeys.OPEN)` currently returns - name, kind (saved query vs. ad-hoc),
declared params, description - computed in-process from the same function the real MCP server calls, so it
works whether or not `queryapigate mcp` actually happens to be running. Both admin-only, both verified live
against a real running `queryapigate mcp` process (reachable/unreachable states) and a real saved-query
catalog.

**Impact:** `queryapigate mcp` (#42) is a separate process with no presence in `/ui` at all today - unlike
the Redis-backed response cache (#47) and the SSE broadcaster (#43), both of which got a Settings-panel row
showing their backend/status. An admin currently has no way to tell, from the UI, whether the MCP server is
even configured to run, what port it's on, or that it's reachable - they have to know to run `queryapigate
mcp` and check its own stdout/logs, or use an MCP client to probe it directly.

## 55. Shared rate limiting across instances (Redis-backed)

**Status: shipped (for 0.15).** `ratelimit.SharedRateLimiter`: the same token bucket as the in-process limiter, as a
Lua script on Redis's own clock, selected by `QUERYAPIGATE_REDIS_URL` for the client limit, key and JWT-user limits,
MCP and the events server alike. Failure policy decided: fall back to per-process counting (never lifted, never
refused), skip Redis for 5 s after a failure, warn once a minute, `queryapigate_rate_limit_fallbacks_total`, alert
`rate_limits_not_shared`. Tested against a real Redis in CI's PostgreSQL job (`tests/test_shared_rate_limit.py`).

Original notes:

**Impact:** `ratelimit.py` is an in-memory token bucket per process. That covers the server-wide IP limit
(`QUERYAPIGATE_RATE_LIMIT`), each key's `rate_limit` grant (#15), and each signed-in JWT user's limit. With N
instances, or N gunicorn workers, every limit is silently multiplied by N. Everything else an operator would
expect to be shared already is: connections, saved queries, keys, roles, audit and history (PostgreSQL store),
the response cache (#47), and live events (`queryapigate events`). Until this is fixed, DEPLOYMENT.md has to
keep telling people to run one worker.

**Notes:** a Redis backend behind the existing `hit()` interface, selected when `QUERYAPIGATE_REDIS_URL` is
set. This mirrors how `rediscache.py` swaps in for `cache.py` with nothing downstream changing. Use an atomic
Lua token bucket, so behaviour matches the in-memory one (bursts allowed, sustained rate capped), rather than
a fixed window. Decide the failure policy explicitly: fail open, as the cache does, keeps serving when Redis is
down, but then limits aren't enforced. Whichever is chosen, log it and count it in `/metrics`. Run the existing
limiter tests against both backends, the way store tests already run against SQLite and PostgreSQL, using the
in-memory fake Redis client #47's tests use. Estimate: 2-3 days.

## 56. A reference multi-instance deployment, and DEPLOYMENT.md rewritten for it

**Status: shipped (for 0.15).** `deploy/scale-out/` (Compose: three instances, PostgreSQL, Redis, events, Caddy) and
`deploy/kubernetes/` (Deployment with probes, maxUnavailable 0, preStop pause, PDB, events, Ingress), both run end to
end - Kubernetes on kind, including a rolling update under traffic. Running it found a real bug: Kubernetes service
links set QUERYAPIGATE_*_PORT (now ignored with a warning; the manifests set enableServiceLinks: false). DEPLOYMENT.md
*Scaling out*; how-to guide 42.

Original notes:

**Impact:** the pieces for running several instances shipped separately (PostgreSQL store, Redis cache,
`queryapigate events`), but nothing shows them assembled. DEPLOYMENT.md's "Why one worker (not a replica
count)" section still tells operators *not* to scale out. An organization evaluating QueryAPIGate needs one
compose file that starts a working highly-available topology, and docs that explain it.

**Notes:** a `docker-compose` example with 3 QueryAPIGate nodes + PostgreSQL + Redis + one `queryapigate
events` service + Caddy (or nginx), with:
- health checks on every service;
- `/events` routed to the events service;
- the rest load-balanced across the nodes.

Rewrite "Why one worker" into a "Scaling out" section: what is shared, what is per node (see #58), and how
many workers and threads per node. Estimate: 1-2 days.

## 57. A multi-node integration test in CI

**Status: shipped (for 0.15).** `tests/test_multinode.py`, in CI's PostgreSQL job (which has PostgreSQL and Redis):
three `queryapigate serve` processes, each with its own home, plus one `queryapigate events`, on one store and one
Redis. Eight checks, each a change through one node seen on another: a key created and revoked, a new published
version, a changed connection (pooled connections included), a key's rate limit, the response cache and clearing it,
run history, the audit log, and one live-events stream receiving every node's runs. Verified that it catches what it
should: pointed at an unreachable Redis, the rate-limit and cache checks fail. Not covered yet: old and new versions
side by side (#58's rolling-upgrade policy).

Original notes:

**Impact:** every multi-instance property is currently tested in one process, at most with a second
connection. Nothing proves two real servers sharing one store behave as one service. That proof is what
separates "should work" from "supported".

**Notes:** a CI job (alongside `Tests (PostgreSQL metadata store)`) that starts 2-3 server processes against
one `postgres:16` and one Redis service container and asserts:
- a key created or revoked through node 1 takes effect on node 2 on the next request;
- a saved query edited on node 1 runs as the new version on node 2;
- a rate limit is shared across nodes (#55);
- history from both nodes appears in `GET /history`;
- one `queryapigate events` stream receives runs from every node.

Estimate: 1-2 days.

## 58. Multi-instance operational polish

**Status: shipped (for 0.15).** Metrics across nodes: documented (scrape each; the dashboard's stat panels now sum),
the Console's Metrics screen is per instance. Cache actions without Redis, and every other "several instances without
Redis" case: the new instances table (schema 6, `instances.py`, `GET /api/v1/instances`) and the
`instances_not_shared` alert, logged at startup too. Rolling upgrades: the additive-changes rule in DEPLOYMENT.md, a
version-skew alert, and `tests/test_rolling_upgrade.py` running the previous release from PyPI on an upgraded store.
Connection budget: documented, with PgBouncer in session mode. Retention sweep: one instance at a time, through
`pg_try_advisory_lock`.

Original notes:

**Impact and notes, per item:**
- **Metrics across nodes.** `/metrics` is in-process, which is normal for Prometheus (scrape every node, sum
  in queries), but it's undocumented and series carry no instance label. The in-app Metrics tab and each
  key's "live usage" show only the node that served the page. Document the scrape model and add an aggregating
  query to the Grafana dashboard (#29), and say plainly in the UI that its numbers are per node. Backing
  the in-app numbers with a shared store is a larger, separate follow-up. About 1 day.
- **Admin cache actions are node-local without Redis.** "Clear cache" and the cache entry list (#48) only act
  on the serving node's in-process cache. Document Redis as required for several instances, and warn in the
  UI when the store is PostgreSQL but the cache is in-process. About half a day.
- **Rolling upgrades.** Schema upgrades run at startup under the store lock and are idempotent, but there's
  no stated rule for an older node running against a schema a newer node just upgraded. Write the policy
  (e.g. upgrades within a minor version are additive only; a release that isn't says so under **Breaking**
  and needs all nodes stopped), and test old-code-on-new-schema once. About 1 day.
- **Metadata-store connection budget.** `db.py` keeps one PostgreSQL connection per request thread
  (`threading.local`). Per node that is workers × threads, plus the history writer, plus the events server.
  3 nodes × 16 threads fits PostgreSQL's default `max_connections=100`; beyond that, document PgBouncer and
  its caveat: transaction pooling vs the advisory lock `db.transaction()` takes. About half a day.
- **Retention sweep on every node.** With `QUERYAPIGATE_HISTORY_RETENTION_DAYS` set, each process sweeps
  every 10 minutes. That's harmless (chunked, idempotent deletes) but redundant; guard it with
  `pg_try_advisory_lock` so one node does it. A couple of hours.

## 59. A dedicated event log, so events stop being a view on run history

**Status: shipped in 0.33** ([ADR 0020](documentation/adr/0020-the-event-log.md)): the `events` table, its own
retention (`QUERYAPIGATE_EVENTS_RETENTION_HOURS`), every run as a `query.run` event whatever history's sample rate,
the sequence continued from history's ids on upgrade, subscription filters, the payload with `type` and `source`, and
`/metrics` on the events server. CloudEvents and webhook push delivery are still open. What follows is the original
item. **Storage decision made** ([ADR 0002](documentation/adr/0002-event-ids.md)). Event ids stay
`execution_history` row ids in 0.13, documented as opaque and increasing. When this table ships, its id sequence
**must be seeded above `MAX(execution_history.rowid)`**, so a client's `Last-Event-ID` resumes across the upgrade,
and it uses AUTOINCREMENT/identity ids, which removes SQLite's id reuse after the newest run is deleted.
Prerequisite for #60 and for any event type other than "a query ran".

**Impact:** live events (`GET /events`, `queryapigate events`) are rows of `execution_history`: the history
id is the event id. That made resume and cross-instance delivery cheap, but it also ties delivery to history
policy:
- runs that `QUERYAPIGATE_HISTORY_SAMPLE_RATE` samples out, or the bounded queue drops, never become events;
- a run trimmed by `QUERYAPIGATE_HISTORY_LIMIT` can't be replayed, so the replay window depends on how busy a
  query is rather than on time;
- there's no place for an event that isn't a query run, such as a data change (#60), a key revoked, or a
  saved query published.

**Notes:**
- An `events` table: id, `type`, `source`, `occurred_at`, a JSON payload, and the fields access filtering
  needs, such as key name, connection and table.
- Time-based retention of its own (`QUERYAPIGATE_EVENTS_RETENTION_HOURS`), independent of history.
- Query runs keep being recorded into history, and are also written as `type=query.run` events in the same
  batch transaction.
- The events server tails `events` instead of `execution_history`. Out-of-order handling, resume and
  `NOTIFY` carry over unchanged.

Related, in the same pass:
- **Subscription filters:** `?type=`, `?query=`, `?connection=`, `?status=`, applied after the key's own
  access filter, never instead of it.
- **A documented, versioned payload contract.** CloudEvents format optional.
- **`/metrics` on the events server:** open streams, replays, slow-client disconnects, and commit-to-delivery
  lag.

Webhook push delivery (signed, retried, dead-lettered) is the natural next consumer of this table. It was
left out of #30 for being much bigger than its scope, and stays a separate item.

## 60. Change data capture via Debezium: governed row-change events

**Status: shipped (0.51.0, 2026-11-17), experimental** ([ADR 0033](documentation/adr/0033-live-queries.md), accepted
2026-11-11; its section 7's graduation terms are all met - it ships experimental for a release first, by choice). The design changed from streaming row changes to **live queries**: a client subscribes to a
saved query, and Debezium (or QueryAPIGate's own writes) only signals which tables changed, so the query is re-run
as the subscriber and the new result pushed. No new access rules, no row data stored. What follows is the original
item.

**Impact:** organizations that already use, or would adopt, Debezium for CDC get raw change streams with no
per-consumer access control. QueryAPIGate already knows who may see which connection and table: `connections`
and `allowed_tables` grants, roles, JWT users. It also already delivers events at scale. Putting the two
together gives "Debezium captures changes, QueryAPIGate decides who may see them and delivers them over SSE
(and later MCP and webhooks)": a governance layer over CDC, not another CDC engine.

**Notes:** three ingestion routes, in order of how little infrastructure each needs:
1. **Debezium Server's HTTP sink** posts to a new authenticated ingest endpoint (e.g. `POST /ingest/cdc`,
   requiring a dedicated ingest grant, never usable by ordinary keys). Each change is stored as a
   `type=cdc.change` event (#59). No Kafka, and it reuses existing auth.
2. **Debezium Server's Redis Streams sink**, read by the events server. It fits deployments that already run
   Redis for #47/#55.
3. **A Kafka consumer** for organizations already running Debezium on Kafka. This is the heaviest dependency,
   so it belongs behind an optional extra.

**The design question to settle first is access, not plumbing.** Which keys see which changes? The proposal:
a change event to `connection.schema.table` is visible to a key only if that key could query that table (its
`connections` grant plus `allowed_tables`). Unanswered so far:
- column-level redaction in change payloads (`before`/`after` can contain columns a saved query would never
  expose);
- whether `from_claim`-style row filtering applies to change events for JWT users;
- how a connection in QueryAPIGate is matched to a Debezium source, by name or by explicit mapping.

Start with route 1 and table-level visibility only.

## 61. One governed core for every front door: move rate limits, metrics and authentication out of REST's Flask hooks

**Status: shipped.** Gaps 1 and 2 were confirmed by a test first (an MCP key with `rate_limit` 2/minute made 5
calls, none counted in metrics; a bearer token was refused). `queryapigate/governance.py` now holds
authentication, both rate limits and request metrics; REST's hooks, `mcp_server.handle_call()` and
`queryapigate events` call it. MCP metrics are labelled method `MCP`, endpoint `mcp.<tool kind>`, and served on
the MCP process's own `/metrics`. `GovernanceParityTests` (tests/test_mcp.py) runs the same scenarios over both
front doors. Gap 3: the CLI stays outside grants by design, documented in MCP.md; `queryapigate export` runs are
now recorded in history as `cli`. Limiters remain per process until #55.

The original analysis follows.

**Impact:** the project's strongest architectural property is that REST and MCP share one execution path.
MCP's saved-query tools call `app.run_saved()`, the same function behind `GET /q/<name>`, so grants,
parameter rules (including `from_claim`), caching, run history and live events are shared, not reimplemented.
The ad-hoc tools (`list_tables`, `execute_sql`) reuse REST's connection-grant checks and `engine.execute_sql()`.
That is what lets "governed queries, delivered over REST, MCP and whatever comes next" be a real claim.

Some governance, though, lives in Flask request hooks *around* REST rather than in the shared core, so a front
door that doesn't go through those hooks may silently skip it.

**Gaps to verify:**
1. **MCP calls may bypass rate limits and request metrics.** The server-wide IP limit, each key's `rate_limit`
   grant, and per-request metrics (`metrics.observe_request()`) all run in `@app.before_request` /
   `@app.after_request` (`app.py`). MCP calls `run_saved()` inside `flask_app.test_request_context()`
   (`mcp_server.call_tool_for()`), and `test_request_context()` doesn't run those hooks. If confirmed, an
   agent over MCP has no rate limit and its calls are missing from `/metrics`. Agents are exactly the callers
   that loop. Verify with a test: a key with `rate_limit` = 2/minute calls a tool over MCP 5 times, and
   `/metrics` is checked before and after.
2. **MCP accepts only `X-API-Key`, not JWT bearer tokens.** `mcp_server._permission_for()` calls
   `apikeys.authenticate()` directly instead of the shared `app.authenticate_headers()` that REST and
   `queryapigate events` use since #33's JWT work. Signed-in users therefore can't use MCP, and `from_claim`
   queries (per-user, row-scoped access) are unreachable for AI agents acting on a user's behalf, arguably
   the most compelling MCP use case.
3. **The CLI is outside governance, by design.** `queryapigate export` reads the store and streams through
   `engine.stream_sql()` directly: no key, no grants, no run history. That's defensible (a local operator
   with filesystem access is already trusted), but it should be stated in the docs. Decide whether exports
   should at least be recorded in run history (e.g. under `cli` as the caller) for observability.

**Notes, if confirmed:**
- Move rate limiting (IP and per-key/per-user), request metrics and authentication into functions the shared
  core calls, so every front door gets them by default rather than by remembering to.
- REST's hooks become thin callers of those functions. MCP calls the same ones in `call_tool_for()` and
  `execute_sql_tool()`, with the client IP and headers taken from the Starlette request.
- MCP metrics should be labelled by transport, so REST and MCP traffic can be told apart.
- Add a parity test that runs the same scenario over REST and over MCP and asserts identical outcomes:
  allowed, denied, rate-limited, counted, and recorded in history. That test is what keeps a future front door
  (gRPC, GraphQL) from regressing this.
- Interacts with #55: once rate limits move to the core and to Redis, the limit is shared across instances
  *and* front doors.
- Docs: `documentation/MCP.md` currently says nothing about rate limits, metrics or JWT. State the behaviour
  explicitly either way.

## 62. Record ad-hoc SQL runs (REST and MCP) in run history and live events

**Status: shipped.** Rows in `execution_history` with `query_name`/`version` NULL (schema 5; chosen together with
#59, see ADR 0002), `GET /api/v1/history?kind=`, `adhoc_execution` events, the Console's Home.
`QUERYAPIGATE_HISTORY_ADHOC_SQL` (`text`/`hash`/`none`) and `QUERYAPIGATE_HISTORY_ADHOC_LIMIT`.

**Impact:** only saved-query runs are recorded. Ad-hoc SQL (`POST /execute_sql`, and MCP's `execute_sql`
tool) goes through `engine.execute_sql()`, which writes one `log.info` line to the server log and nothing
else. It isn't in run history, `GET /history`, live events or per-key usage. Agent-written SQL is the
riskiest traffic the server carries (free-form, generated by a model, possibly steered by prompt
injection), and it's currently the least visible. An organization asking "what did the agents query last
week, and with which key?" can't be answered from QueryAPIGate itself.

**Notes:**
- `execution_history` is keyed to a saved query version (`(query_name, version)` with a foreign key to
  `saved_query_versions`), so ad-hoc runs need somewhere to live. Either a nullable key with an `ad_hoc` marker
  and the SQL text (or its hash) stored in `entry_json`, or, more cleanly, `type=sql.adhoc` events in #59's
  event log. Choose together with #59 to avoid two migrations.
- Record:
  - caller (key or `jwt:` user);
  - transport (`rest` or `mcp`);
  - connection and database;
  - SQL text (subject to a size cap and an opt-out setting, since SQL can embed literal values);
  - parameters' names but not their values by default;
  - rows, duration, status and error.
- Respect `QUERYAPIGATE_HISTORY_SAMPLE_RATE` (failures always kept), exactly like saved-query runs.
- `GET /history` gains a filter that separates ad-hoc from saved runs. The admin UI's Home and History views
  show them.
- An events stream shows a key its own ad-hoc runs, under the same per-key rule as today.
- Estimate: about a day on top of the storage decision.

## 63. Column masking and PII redaction for query results, starting with agent-facing results

**Status: shipped (0.17); stable since 0.20.** [ADR 0005](documentation/adr/0005-column-masking.md) and its amendment:
`masking.py` - rules on source columns (`hash`, `mask`, `null`, `drop`, `keep`) on keys, roles and exports, result
columns traced through the SQL with sqlglot lineage, refused before running when they can't be; applied on every route
and format, streams, MCP and exports; the cache keyed per rules; `masked` in run history; `/catalog`'s `masking`; the
Console's rules fields and "masked" tags. Guide 45. Open: MongoDB (field-name matching; refused for now), exceptions
for a signed-in user's own row (`from_claim`), suggesting rules from column names, and rules declared on saved queries.

**Was: open, needs design.** The question enterprise buyers ask first about letting AI agents near data.

**Impact:** QueryAPIGate controls *which* connections, tables and saved queries a caller can reach
(`connections`, `allowed_tables`, `queries`) and, for signed-in users, which rows (`from_claim`). It doesn't
control *which columns' values* leave the server. Over MCP, every returned value enters the model's context,
and often a third-party model provider's. A key allowed to query `customers` sees `email`, `phone` and
`national_id` in full. Read-only plus table restrictions isn't enough to say "safe for agents" to a security
team.

**Notes:**
- **A policy, not per-query code.** Per role or key, a list of column rules applied to results after
  execution:
  - `mask` (e.g. `j***@example.com`);
  - `hash` (stable, so joins and grouping still work for the agent);
  - `null`;
  - `drop`.

  Rules are matched by `connection.table.column` where the SQL parser can resolve the source (`tableguard.py`
  and `sqlflow.py` already resolve tables), and by result-column name or pattern otherwise (e.g. `*email*`).
- **Scope order:** MCP results first (`execute_sql` tool and saved-query tools), then REST as an opt-in per key.
  It must apply equally to cached responses, so masking has to be part of the cache key or applied after the
  cache.
- **Fail closed where resolution is ambiguous.** If an ad-hoc query's column can't be traced to its source
  (expressions, `SELECT *` through views), a pattern rule still applies. Optionally, a strict mode refuses
  ad-hoc queries whose output columns can't be classified.
- **Audit:** record which rules fired on a run (#62), so "was PII returned to an agent?" is answerable.
- **Out of scope for a first version:** automatic PII detection by scanning values. Start with declared rules,
  and consider detection later as an assistive "suggest rules" feature.
- **Open design questions:**
  - whether masking belongs on roles, keys, connections, or all three with the narrowest winning;
  - how it interacts with `from_claim` (a user seeing their *own* row unmasked);
  - whether saved-query authors can declare columns sensitive in the query definition.

## 64. An "experimental" label for features outside the 1.0 freeze

**Status: shipped.** `queryapigate/experimental.py` is the one list - today live events, H2/JDBC/MongoDB
connections and alerts. It drives `x-experimental` in the OpenAPI document, an "experimental" tag on Settings rows,
the Console's labels, and a startup warning while one is in use; CHANGELOG.md's versioning section defines it, each
feature's docs say so, and `tests/test_experimental.py` keeps them all in step. Graduating a feature is removing its
entry and its callout.

**Impact:** once 1.0 freezes the covered surfaces, every new feature is frozen the day it ships unless there
is a documented way to say "not yet". Without it, the project either stops shipping new things after 1.0 or
breaks its own promise.

**Notes:**
- Define "experimental" in CHANGELOG.md's versioning section: it may change or be removed in any minor
  release, always noted in the changelog.
- Mark experimental surfaces consistently:
  - docs (a badge or callout);
  - OpenAPI (`x-experimental: true`);
  - Settings screen rows;
  - a one-time startup log line when an experimental env var is set.
- Initial candidates:
  - **live events** (`GET /events`, `queryapigate events`), since #59 will change where event ids come from;
  - the H2/JDBC/Mongo runners, per #66;
  - anything from #55-#58 or #60 not finished by 1.0.

## 65. Upgrade guarantee: every 0.x store upgrades or refuses clearly, tested in CI

**Status: shipped.** PostgreSQL stores too: `<version>.postgres.tar.gz` (0.12.0, 0.13.0, 0.14.0, 0.15.0) are `pg_dump`
output of the same estate, restored and started in the PostgreSQL CI job (`generate.py --postgres URL`). `tests/fixtures/stores/`
holds a home built by each of 0.7.1, 0.8.0, 0.9.0, 0.10.0, 0.11.0 and 0.12.0 through its own API
(`generate.py`); `tests/test_upgrades.py` starts the current code on each and checks connections, query versions
and the published one, history, keys, roles and audit through `/api/v1`, then runs the query. It found the bug
described below: 0.10 created a columnar `execution_history` placeholder that no release replaced; startup now
replaces it when empty. `db.check_shape()` refuses a store missing any column after upgrading, and a store from a
newer schema is refused rather than having its version written back down. Releasing: add the new version's fixture.

**Impact:** "a newer version can always read a database an older version wrote" is already in the versioning
policy, but nothing tests it end to end. `db._upgrade()` handles the layouts it knows about. A store with an
unexpected `execution_history` layout was seen to fail at request time with a 500 (`no such column:
entry_json` from `/list_files` and `/collections`) rather than being upgraded at startup or refused with a
message. For organizations, an upgrade that breaks on an old store is the fastest way to lose trust.

**Notes:**
- At startup, after `_upgrade()`, validate every table's columns against the expected schema. On a mismatch
  that can't be upgraded, stop with a message naming the table, the missing columns, and what to do. Never
  start and then 500 on first use.
- CI job: commit fixture stores written by real released versions (0.8, 0.9, 0.10, 0.11, 0.12, both SQLite and,
  from 0.12, a PostgreSQL dump), start the current code against each, and assert the admin API returns the
  expected data. Each release adds its own fixture.
- Also test the legacy JSON-file path (pre-SQLite) once, then mark it for deprecation per #67.

## 66. A database support matrix: tier 1 vs experimental

**Status: shipped.** DATABASE_CONNECTION_CONFIGURATION.md's *Support matrix*: 15 features x 8 types, generated by
`queryapigate/databases.py` from the code that implements each feature (runners, schema queries, the table guard,
database listing, DDL, streaming, the flow parser), with the tiers as proposed and graduation criteria;
`tests/test_databases.py` checks the published table, that tier 1 keeps every essential feature, and that the CI
column matches the integration tests. The README states the tiers. Building it found SQL on a MongoDB connection
failing as a 500 - fixed.

**Impact:** QueryAPIGate supports 8 database types, with uneven depth. For example, `allowed_tables` covers
MySQL, PostgreSQL, ClickHouse, SQLite and DuckDB, and fails closed on H2, JDBC and Mongo (#21). Promising all 8
equally at 1.0 means freezing behaviour on the least-tested ones.

**Notes:**
- Proposed tiers:
  - **tier 1** (every feature, integration-tested in CI, covered by the 1.0 promise): MySQL, PostgreSQL,
    SQLite, DuckDB, ClickHouse;
  - **experimental** (per #64): H2, JDBC, MongoDB.
- Publish the matrix in README and `DATABASE_CONNECTION_CONFIGURATION.md`. Columns: feature (read, write
  guard, `allowed_tables`, schema browser, streaming, caching, MCP `list_tables`) × database type.
- The matrix also says what a database needs to graduate, which gives contributors a clear target.

## 67. A deprecation policy

**Status: shipped** (0.14.0): the policy is in CHANGELOG.md's *Versioning and compatibility*; the list is
`queryapigate/deprecations.py`, which the route headers, `/openapi.json` and the log warning read, and
`tests/test_deprecations.py` checks the changelog and API.md agree with it. Deprecated: the two `*_from_file`
routes and the pre-SQLite JSON import. The `SQL2API_*` startup check stays - it is a hint, not a surface.

**Impact:** after 1.0, removing anything covered needs 2.0. A deprecation policy says how a surface gets there,
so users have time to move and contributors know how to retire things.

**Notes:**
- A deprecated surface keeps working for at least one minor release (or N months), and logs a warning once
  per process when used.
- Deprecations are listed under a **Deprecated** heading in the changelog, plus an HTTP `Deprecation` header on
  deprecated endpoints.
- Candidates to deprecate before or at 1.0:
  - the legacy pre-SQLite JSON import path;
  - `/execute_sql_from_file` and `/execute_sql_with_parameters_from_file`, which duplicate `/q/<name>`;
  - the startup check for leftover `SQL2API_*` variables (they are already not read; decide when the check
    itself can go).

## 68. Supported Python versions: raise the floor before 1.0

**Status: shipped.** `requires-python = ">=3.11"`: 3.10 reaches end of life in October 2026, so raising only to it
would have frozen 1.0 on a version weeks from its end. Classifiers, ruff (`py311`), mypy (`python_version = "3.11"`,
so code needing a newer Python fails the type check) and the CI matrix (3.11-3.14) follow; the policy is in
CHANGELOG.md's versioning section. Every `zip()` now says whether it is strict (ruff B905, on from 3.10): all
`strict=False`, today's behaviour - the metrics histogram relies on it.

**Impact:** `requires-python = ">=3.9"`, ruff targets `py39`, and CI tests 3.9-3.14. Python 3.9 reached end of
life in October 2025. Freezing 1.0 on an end-of-life floor means either carrying it for the whole 1.x line or
breaking the promise to drop it.

**Notes:**
- Raise to `>=3.10` (or `>=3.11`, if a dependency or a language feature justifies it).
- Update the pyproject classifiers, ruff `target-version` and the CI matrix.
- State the policy: Python versions are supported until upstream end of life, and dropping one is a minor
  release noted under **Breaking**.

## 69. A consistent, machine-readable error format

**Status: shipped.** Every error - `/api/v1`, the runtime routes, `queryapigate events` and MCP tool errors (in
`structuredContent`) - is `{error, code, request_id}` plus extras; `queryapigate/errors.py` holds the status
defaults, API.md's Errors section lists every code, and `tests/test_errors.py` fails on a code raised but not
documented or documented but not raised. Failed runs keep their `code` in history. RFC 9457
(`application/problem+json`) was considered and not adopted: v1 already used this shape, and switching would rename
every field for every client for little gain. The original notes follow.

**Was: partly shipped - in place for `/api/v1` (#72); the runtime routes and MCP were open.** 1.0 milestone, before the freeze. v1 errors are `{error, code, request_id}`, with a
status-derived `code` whenever a raiser doesn't give its own (`app.error_body()`). What remains: decide whether the
runtime routes (`/q/<name>`, `/execute_sql`, `/catalog`, ...) adopt it - an additive change, since they keep
`error` - and mirror `code` in MCP tool errors.

**Impact:** errors are `{"error": "<message>"}` plus optional extras (`detail`, and per-error fields), with
messages free to change wording under the current policy. That leaves clients nothing stable to branch on.
MCP returns errors as `isError` text with no structure at all. `detail` visibility changed in 0.12.0.
Settling the shape now is cheap; changing it after 1.0 is breaking.

**Notes:**
- Add a stable `code` to every error response (e.g. `param_required`, `param_invalid`, `rate_limited`,
  `forbidden_table`, `query_timeout`, `driver_error`), documented in `API.md` and covered by the freeze.
  `error` stays human-readable and free to change.
- Keep `request_id` in every error body, so a support conversation can find the log line.
- Mirror `code` in MCP tool errors' `structuredContent`, so agents can branch on it too.
- Audit every `ApiError` raise site and the generic `HTTPException` / `Exception` handlers (`app.py`), so
  nothing reaches a client without a `code`.
- Optionally use RFC 9457 (`application/problem+json`) as the shape. Decide once, before the freeze.

## 70. Decide and document 1.0's deployment shape

**Status: decided (2026-10-04): Option B** - several instances supported, on a PostgreSQL store with Redis, alongside
one instance. Reason: the warehouse users #77 aims at deploy with replicas from day one, and decisions such as the
Redis-down rate-limit policy are cheap before the 1.0 freeze and breaking after it. Delivered by #55, #56, #57 and
#58; written into DEPLOYMENT.md's *Scaling out*.

**Impact:** an organization reading "1.0" will assume a supported way to run it in production. Today one
instance (SQLite or PostgreSQL store) is solid. Several instances work for stored state but not for rate
limits or in-app metrics (#55-#58). If 1.0 says nothing, the promise is implicit and will be read generously.

**Notes:** choose one and write it into DEPLOYMENT.md and the 1.0 changelog entry:
- **Option A:** single instance supported (SQLite or PostgreSQL store); multi-instance experimental (#64)
  until #55-#57 land.
- **Option B:** multi-instance supported, which makes #55-#57 part of the 1.0 milestone.

## 71. A tested backup and restore procedure for the PostgreSQL store

**Status: shipped.** DEPLOYMENT.md §5, *Backups and restores*: SQLite (`queryapigate backup FILE`, SQLite's online
backup API) and PostgreSQL (`pg_dump --schema=...`, `pg_restore`; `queryapigate backup` prints the command), what
each gives while serving, how to restore, and the secrets a backup doesn't hold. `tests/test_backup_restore.py`
populates, backs up, loses, restores and compares `/api/v1` on both stores, and checks a restore without the same
`QUERYAPIGATE_SECRET_KEY` loses exactly the encrypted passwords. The PostgreSQL CI job installs the client tools and
fails if they are missing rather than skipping.

**Impact:** DEPLOYMENT.md §5 covers backing up the SQLite store's volume. Since PR #30 added the PostgreSQL
store, there's no documented procedure for it. A backup nobody has restored is not a backup.

**Notes:**
- Document `pg_dump` / `pg_restore` for the store's schema (including the `?options=-csearch_path` case),
  what consistency it gives while the server runs, and the secrets that must be backed up separately
  (`QUERYAPIGATE_SECRET_KEY`, if used: without it, encrypted connection passwords are unrecoverable).
- Add a CI or scripted test: populate, dump, restore into an empty database, start against it, and compare the
  admin API's output.
- Do the same restore test once for the SQLite path.

## 72. Management API v1: a versioned, resource-oriented `/api/v1`

**Status: shipped (2026-10-04) - `/api/v1` is the only management interface; the legacy routes are removed.** Decided in [ADR 0001](documentation/adr/0001-console-and-management-api.md). Built one resource at a time,
driven by the Console's slices (#73). Belongs to the 1.0 milestone.

Shipped:
- **`/api/v1/queries`, complete:** list and filter, create, versions, publish, roll back, unpublish, delete,
  collection, cache TTL, history, and validate.
- **`GET /api/v1/connections`** and **`/api/v1/connections/{name}/schema`**.
- **Conventions in place:**
  - every response fully described in `/openapi.json` (`v1_spec.py`) and validated against it in
    `tests/test_api_v1.py`;
  - stable error `code` + `request_id` on every `/api/v1` error (#69's shape, applied to v1);
  - `ETag`/`If-Match` on every change;
  - unknown fields refused;
  - the service layer started in `queryapigate/services/`;
  - the replaced legacy routes send `Deprecation` and `Link` headers and are marked deprecated in the spec.

**`/api/v1/connections`, complete (2026-10-04):** CRUD with merge-PATCH (fields it doesn't mention are kept,
unlike the legacy wholesale replace), deleted list, test, databases; service in `queryapigate/services/connections.py`,
which the legacy route's audit diff now shares.

**`/api/v1/api-keys` and `/api/v1/roles`, complete (2026-10-04):** list, create, get, change (`null` clears an optional
field; `active: false` revokes) and delete, with `If-Match`; the key's secret is in the create response only
(`Cache-Control: no-store`) and never in a read or the audit log; a key from a `role` copies its grants once, and a role
reports `keys_created`. Service in `queryapigate/services/access.py`; the grant model and its validation stay in
`apikeys.py`.

**`/api/v1/history` and `/api/v1/audit` (2026-10-04):** the cross-query run search (`GET /history`'s filters and
cursor) and the audit log with filters, `total`, `actions` and `retention`; service in `queryapigate/services/audit.py`.
`/metrics` stays as it is: it is Prometheus's contract, not a management route.

**`/api/v1/settings`, `/api/v1/mcp/status` and `/api/v1/mcp/tools` (2026-10-04):** the configuration by section, the
MCP port check and tool listing; the probe and listing moved to `queryapigate/services/mcp.py`, shared with the legacy
routes.

**For the last screens (2026-10-04):** `/api/v1/cache/entries`; `GET /api/v1/queries/{name}/versions/{version}/flow`
(the Console no longer calls the deprecated `/query_flow`); and `created_at`, `last_used_at`, `cache_ttl` on query
summaries and `run_count` on a query's versions (one grouped read each).

**`/api/v1/collections` and `/api/v1/examples` (2026-10-04):** list, rename (409 `collection_exists` without
`merge`), Postman export; examples status, install, remove. Service in `queryapigate/services/collections.py`. The
Console now calls no legacy management route.

**Legacy routes removed (2026-10-04).** All 35 unversioned management routes are gone, before the 1.0 freeze, so 1.x
carries only `/api/v1`. Their tests were ported onto `/api/v1` (`tests/helpers.py` gained `save_query()`,
`put_connections()` and `create_key()`), as were the benchmarks, the how-tos, the README, API.md and the Postman
collection in `documentation/`. Porting found two v1 gaps, both fixed: creating a query didn't audit its collection,
and creating a connection didn't close pooled connections. The deprecation mechanism (`app.DEPRECATED_ENDPOINTS`,
mirrored in the spec, and tested) stays for 1.x deprecations (#67).

**Decided for `/api/v1/queries` (2026-10-03):**
- `filename` is dropped from v1; `name` is the identity.
- Publishing is a real state. *Shipped as the prerequisite (schema 4):* a version is a draft until published,
  only the published version is served, drafts run only for the admin key by number, and legacy save paths
  keep publishing on save. See API.md's "Drafts and publishing".
- The read side ships first: list, detail, versions, history, plus publish, unpublish and rollback, with the
  Console's Queries list and detail. Editing with CodeMirror follows in its own PR.

**Impact:** the admin UI is already a pure client of the JSON API, but that API grew one feature at a time:
- file-store-era names (`/list_files`, `/save_sql_to_file`, `/view_file_content`, `/saved_sql/<name>`,
  `/execute_sql_from_file`);
- RPC-style and resource-style routes mixed;
- no version prefix;
- management and runtime routes together in one `app.py`.

A clean, versioned Management API turns administration into a product interface usable by the Console,
scripts, Terraform or GitOps tooling, and other organizations' platforms. It also keeps 1.x from freezing the
legacy names.

**Notes:**
- **Resources:** `/api/v1/queries` (with versions, parameters, cache settings and per-query history),
  `/connections` (with schema), `/api-keys`, `/roles`, `/collections`, `/history`, `/audit`, `/settings`,
  `/mcp`.
- **Conventions, decided once:**
  - plural nouns;
  - cursor pagination (as `GET /history` already does);
  - #69's error format;
  - `ETag`/`If-Match` for safe concurrent edits.
- **Grow a service layer underneath, one resource at a time,** rather than reorganising the package up front.
  `app.py`'s route handlers become thin adapters.
- **Conformance:** every route and method is in the spec (tested since #73's phase 1). The remaining gap is
  response schemas: as of 0.12.0, **36 of 47 operations had none**, almost all of them management endpoints.
  Each `/api/v1` resource ships with full response schemas, plus a test that validates real responses against
  them. That's what makes the Console's generated types meaningful.
- **Retire the old routes gradually.** Each one stays working and is deprecated (#67) once its `/api/v1`
  replacement ships, with the `Deprecation` header and a changelog entry. Runtime routes (`/q/<name>`,
  `/execute_sql`, `/events`, `/catalog`, `/health`, `/metrics`) are not renamed by this item; whether they also
  move under `/api/v1` is an open question in the ADR.

## 73. QueryAPIGate Console: a React/TypeScript frontend replacing `/ui`

**Status: shipped (2026-10-04) - all four phases. The Console is the admin UI; `/ui` redirects to it and `ui.py` is
removed.** Decided in
[ADR 0001](documentation/adr/0001-console-and-management-api.md). Additive; ships as experimental (#64) until it
reaches parity with `/ui`.

Phase 1 shipped:
- `frontend/` (React, TypeScript, Vite, Tailwind, React Router, TanStack Query, a typed `openapi-fetch` client);
- served at `/console` by `queryapigate/console.py`, with a strict CSP, immutable caching for hashed assets, an
  SPA fallback, a "not built" page, and exemption from the IP rate limit;
- the workflow navigation;
- API-key sign-in shared with `/ui` and `/docs`;
- an Overview screen;
- placeholders that open the matching `/ui` tab;
- the multi-stage Dockerfile, the wheel including the build, the Console CI workflow (path-filtered), and release
  and package checks that the wheel contains it;
- `frontend/openapi.json` with a staleness test, and the route test extended to methods;
- `ui.py` frozen.

**API Repository slice shipped, at visual parity (2026-10-03).** A first version used Tailwind/shadcn and a new
navigation, and looked nothing like the classic UI. It was replaced by a parity pass:
- the classic stylesheet, verbatim (`frontend/src/styles/classic.css`), plus the classic shell (sidebar, header,
  Ctrl K, key panel, drawers, toasts, error banner);
- the API Repository rebuilt from the classic markup on `/api/v1/queries`: list, detail and all ten tabs, plus the
  New API / New version / Move / collection drawers;
- drafts and publishing shown with classic components.

It was checked by side-by-side screenshots of every tab and drawer in light and dark mode, an end-to-end run in
headless Chrome (create a draft, publish, add a second draft while v1 keeps serving), and Vitest. The rule for every
later slice is in ADR 0001 ("Visual parity").

**API Designer slice shipped, at visual parity (2026-10-04).** Every classic feature is included:
- the cascading connection/database picker with live usage;
- the runner (CodeMirror with Ctrl+Enter), Explain, and double-click Parameterize;
- Recent Queries (shared sessionStorage), Settings and Schema behind the remembered splitter;
- the schema browser's ⧉ / 👁 / ⌸ / "used by" badge, with the DDL and wide usage drawers;
- quick stats, results (Copy as curl, Chart), and inline Save as New API (plus Save as draft).

The schema browser is now one shared component, so the API Repository drawer regained 👁. Checked by side-by-side
screenshots (light and dark) and an end-to-end headless-Chrome run of every feature; covered by Vitest.

Still classic-only: the Access map screen ("View in Access map" opens it in the classic UI).

**Connections slice shipped, at visual parity (2026-10-04):** list with live usage and the four segments, New/Edit
drawer (reveal, Load databases…, Test connection with the driver's message), type-to-confirm Delete with a reason,
Query → API Designer. Checked by side-by-side screenshots of the list (light and dark) and the Edit drawer (light),
and an end-to-end run (create, test, edit to inactive, the `example` flag surviving an edit, Query, delete → Deleted);
Vitest.

**API keys and Roles slice shipped, at visual parity (2026-10-04):** both tables (scope, access, IPs, expiry with
"expires soon", usage; keys created per role), the key drawer (Create from a role, the grant fields, Expires, Active),
the one-time secret reveal, the role drawer, "New key from this", and the classic confirm-then-revoke/delete. The API
Repository's API Keys and Roles tabs now edit in the Console too, and the shell's counts and search read
`/api/v1`. Checked by side-by-side screenshots (both tables light and dark; Edit key, New key and Edit role drawers),
an end-to-end run (create with grants → reveal → the secret runs SQL; edit; key from a role; role create/delete; revoke
→ the secret gets 401); Vitest.

**History, Metrics and Audit slice shipped, at visual parity (2026-10-04):** the Metrics screen (tiles with the 2 s
pool poll, the two bar cards, the per-connection table, "Updated …") parses `/metrics` as the classic does; the Audit
log screen (action and text filters, count, Refresh, Export as JSON) reads `/api/v1/audit`. The classic UI has no
History screen of its own - run history lives in a query's History tab (already in the Console) and on Home - so
`/api/v1/history` ships as the resource for Home's slice. Fixed in both UIs: an object in an audit change showed as
`[object Object]`. Checked by side-by-side screenshots (Audit log identical in light and dark; Metrics identical but
for its live numbers) and an end-to-end run (the pool poll every 2 s, Refresh, filter, Export, a new change on
Refresh); Vitest.

**MCP and Settings slice shipped, at visual parity (2026-10-04):** the Settings screen (every section, Copy as .env,
the MCP section's Check now and Tools, the Interface preferences) on `/api/v1/settings` and `/api/v1/mcp/*`. The classic
UI has no MCP screen of its own - MCP lives in Settings - so this slice is both. The Console's preferences now live in
one store (`src/app/prefs.ts`) that applies a change at once and is shared with `/ui`. Checked by side-by-side
screenshots (General light and dark, the MCP section after Check now, Interface: all pixel-identical) and an end-to-end
run (a preference set in the Console reaches the Designer and `/ui`); Vitest.

**Home, Caching, Access map and Help shipped, at visual parity (2026-10-04) - phase 2 is complete.** Home is the
Console's start screen and stays live from `GET /events` (with a 5 s poll if the stream can't be reached); the Access
map has the table drill-down, filters, search, sorting and the query details drawer; Help renders the docs with
marked and DOMPurify bundled into its own chunk (no CDN script; the CSP allows fetching from raw.githubusercontent.com
and https images). Every sidebar item is now a Console route; nothing links to `/ui` any more. Found on the way: `/ui`'s
Home showed the five *oldest* audit entries as Recent activity (fixed in both), and the Access map's details drawer
shows the publishing state where `/ui` showed a stored `status` that is always "active" (kept deliberately). Checked
by side-by-side screenshots of all four screens in light and dark (Help identical; the others differ only in live
numbers and TTLs), both drawers, and an end-to-end run (a run elsewhere appears on Home live; table drill-down; View
in Access map; evicting an entry; reading a doc); Vitest.

**Phases 3 and 4 shipped together (2026-10-04)** - with no users yet, there was nothing to stage:
- the collections and examples resources (#72), so the Console calls no legacy management route;
- an end-to-end suite (`frontend/e2e/`, Playwright): every screen through the sidebar, plus connections, API keys,
  roles, Designer → draft → publish → call, Home's live updates, Caching, the Access map drill-down, collection
  rename and the `/ui` redirect - against a real server with the example APIs, failing on any page error or
  unexpected error response; in CI on every push;
- `/ui` redirects (301) to `/console/`; `queryapigate/ui.py` (~6,200 lines) is deleted, and its page tests replaced
  by a redirect test and a guard that the Console renders HTML only through DOMPurify;
- docs updated: README, API.md (Admin UI), TECHNOLOGY_STACK, CONTRIBUTING (e2e), EXAMPLES, DEPLOYMENT and the how-tos.

**Impact:** `/ui` is the main way people use QueryAPIGate. It's a 6,200-line single page in a Python string,
with no components, types, tests or build. That's fine for a helper page, and a ceiling for the product the
project is becoming:
- a SQL editor with completion;
- the guided connect → query → secure → publish → monitor workflow;
- navigation by persona (API developer, data engineer, platform administrator, security administrator,
  AI/agent developer);
- consistent states and components throughout.

**Notes:**
- **Stack:**
  - React, TypeScript and Vite, with React Router;
  - TanStack Query for server state, React Hook Form + Zod for forms;
  - shadcn/ui + Radix, and TanStack Table;
  - CodeMirror 6 or Monaco for SQL, decided by a spike;
  - a lightweight chart library first.

  The client and types are generated from OpenAPI.
- **Lives in this repository under `frontend/`,** with no separate repository (see the ADR for why).
- **Packaging:**
  - CI builds the assets into the wheel and the Docker image, which becomes a multi-stage build, and Flask
    serves them at `/console`;
  - users never need Node.js, and `docker compose up` still gives the whole product;
  - for development, Vite's dev server proxies the API to a local `queryapigate serve`.
- **Phases:**
  1. Foundations: freeze `ui.py` to fixes only, add the conformance test, scaffold the frontend with CI, and
     serve an empty `/console`.
  2. Vertical slices, in this order:
     1. Queries, the flagship;
     2. Connections and Schema;
     3. Keys and Roles;
     4. History, Metrics and Audit;
     5. MCP and Settings.

     Each slice builds its `/api/v1` resource (#72).
  3. Parity: `/ui` redirects to `/console`, and the Console leaves experimental.
  4. Remove `ui.py` one minor release later.
- **Carry over `/ui`'s security properties:**
  - results are rendered as text, never as HTML;
  - no runtime CDN dependencies, since everything is bundled (today's Help > Docs browser loads marked.js and
    DOMPurify from a CDN; the Console bundles them);
  - a strict Content-Security-Policy is now possible because nothing is inline.
- **Open:** Console sign-in. Either the admin API key in session storage as today, or OIDC sign-in for
  administrators. That decision ties into the JWT work (#33-era) and #61.

## 74. A saved query's own `LIMIT` is silently replaced by the page size

**Status: shipped (2026-10-04).** Found 2026-10-03 while testing the Console's editor end to end; present since at
least 0.7.0. `sqltools.paginate()` now finds the statement's own trailing window on a copy with literals and
comments masked, and applies the page *within* it (`own_offset + offset`, at most `own_limit - offset` rows), so
`has_more` comes out right with no other change. Every form is handled: `LIMIT n [OFFSET m]`, `LIMIT m, n`, `LIMIT
ALL`, a bare `OFFSET m`, `[OFFSET m ROWS] FETCH FIRST n ROWS ONLY`, and bound `:parameters` in any of them. Tested
in `tests/test_query_window.py` and the fuzz test, end to end on SQLite, and checked against real PostgreSQL 16 and
DuckDB. The test that had pinned the old behaviour was rewritten to assert the fix. Not run against real MySQL,
ClickHouse or H2. The generated SQL keeps the `LIMIT x OFFSET y` shape their integration tests already run, and the
one new case, `LIMIT 0` for a page past the query's own limit, is valid syntax on all three. A window test in
`tests/test_integration.py` would close this.

Original report:

**Impact:** `sqltools.paginate()` "replaces any trailing LIMIT/OFFSET on a SELECT with the requested window". So a
saved query written as `... ORDER BY revenue DESC LIMIT 3` ("top 3") returns a whole page (10 rows by default, 50
with `?page_size=50`). The author's intent is discarded with no warning. Reproduced on SQLite: `SELECT title FROM
film ORDER BY title LIMIT 3` via `/execute_sql?page_size=5` returns 5 rows. It affects `/q/<name>`, `/execute_sql`,
MCP and the Console's test run alike.

**Notes:** respect the statement's own window and page *within* it.
- With a trailing `LIMIT n [OFFSET m]` and a requested page `(limit, offset)`, send
  `LIMIT min(limit + 1, max(0, n - offset)) OFFSET m + offset`. Report "has more" only while `offset + limit < n`.
- Alternatively, wrap: `SELECT * FROM (<sql>) AS q LIMIT ... OFFSET ...`. That's simpler, but it changes plans on
  some engines and doesn't work for every statement type the paginator accepts.
- Test both against every tier-1 dialect (#66), including `LIMIT ... OFFSET ...`, MySQL's `LIMIT m, n`, and
  `FETCH FIRST` where the guard allows it.
- This is a behaviour change for anyone relying on today's behaviour, however unlikely, so note it under
  **Changed** in the release.

---

## 75. Files and data lakes as a source: Parquet, CSV and JSON on S3, GCS or HTTP, through DuckDB

**Status: shipped (0.15); stable since 0.20.** `queryapigate/duckfiles.py`: every DuckDB connection is locked as it
opens - DuckDB's own `allowed_directories`/`allowed_paths`, `enable_external_access = false` and `lock_configuration`
- so it reads only its `allowed_paths` (none by default, which closed reading any local file). Object-storage
credentials reuse `user`/`password`; `views` name files for the schema browser and `allowed_tables`; table functions
are refused for table-restricted keys. HTTP(S) entries must be files, since a web server resolves `..`. Tested against
local files, a web server and SeaweedFS (S3 API) in `tests/test_duckdb_files.py` (the S3 part when
`QUERYAPIGATE_TEST_S3` is set - in CI's integration job, against SeaweedFS, since 0.20); GCS and R2 use the same
mechanism, untested. Not done: the AWS credential chain (instance roles). Guide 41.

Since 0.15: `auto_views: true` - a view per file and per subfolder of each allowed folder or prefix, listed through
the locked connection (`duckfiles.auto_views`) - and a **Files (Parquet, CSV, JSON)** type in the Console's connection
form (DuckDB, `:memory:`, automatic views on), so a folder of files becomes a source without knowing it's DuckDB.

Original notes:

**Impact:** a Parquet file in a bucket becomes a governed REST endpoint and MCP tool - keys, grants, rate limits, run
history - with no database to run. Teams with a data lake but no serving layer are a large, poorly served audience.

**Notes:**
- DuckDB is already tier 1 and reads `read_parquet('s3://...')`, `read_csv(...)` and `read_json(...)` from SQL; its
  `httpfs` extension adds S3, GCS, R2 and HTTP(S). An in-memory DuckDB connection (`database: ":memory:"`, which
  `_resolve_db_file` refuses today) is all a file-only source needs.
- What's missing: a connection setting for object-store credentials (DuckDB `CREATE SECRET`, filled from `${VAR}`
  references, never stored in plain text), loading `httpfs` on connect, and deciding whether extensions may be
  downloaded at runtime or must be bundled (offline and air-gapped installs).
- Governance: a key with `connections` on such a source could read any URL the credentials reach. Consider an
  allow-list of path prefixes per connection, and check what `allowed_tables` means for table functions (today it
  can't restrict them - see guide 16).
- Schema browser: there are no tables to list. Either list nothing, or let a connection name a few files as views.
- A how-to guide: "Publish a Parquet file in S3 as an API".

## 76. Trino / Presto as a native connection type

**Status: shipped in 0.41.0 (experimental)** - [ADR 0026](documentation/adr/0026-trino-connections.md): the `trino`
type, `database` as the catalog, `allowed_tables` matched fully qualified, the time limit by cancelling the query, a
real Trino in CI and a security review of the federation boundary. In the Docker image, and a lakehouse example
(Iceberg on S3-compatible storage, joined with PostgreSQL - `deploy/lakehouse`, how-to 66), in 0.50. Before it
graduates: `databases.GRADUATION`'s terms are met but one - descriptions from Trino's own table and column comments,
the support matrix's one gap that is QueryAPIGate's rather than Trino's - and ADR 0026 section 6 also asks for use in a
real deployment.

**Impact:** one Trino connection reaches every catalog Trino can - Hive, Iceberg, Delta, Kafka, other databases -
so each becomes a source QueryAPIGate can publish, through a single, well-understood engine. Reachable today only
through generic JDBC, with no query time limit and no schema browser.

**Notes:** the `trino` Python client (DB-API); `information_schema` per catalog for the schema browser; cancelling a
running query through the client for `QUERYAPIGATE_QUERY_TIMEOUT`; `allowed_tables` via sqlglot's `trino` dialect,
with names that are three-part (`catalog.schema.table`) - today's bare-name matching needs a decision there. Read-only
by the SQL check plus a Trino user with read-only access control. Starts experimental (#64) until it meets #66's
graduation criteria.

## 77. Cloud data warehouses: Snowflake, BigQuery, Redshift, Databricks SQL

**Status: open.** Split out of #36, which lists Snowflake and BigQuery among its remaining dialects.

**Impact:** a governed API in front of the warehouse is a common ask - for internal apps, partners and agents - and
it's where much of an organisation's analytical data lives.

**Notes:** each is its own unit of work, roughly in this order:
- **Redshift** speaks the PostgreSQL protocol, so a `postgres` connection may already work. Verify, document the
  gaps (server-side cursors, `information_schema` differences), and add it to the support matrix before writing any
  driver.
- **Databricks SQL** (`databricks-sql-connector`), **Snowflake** (`snowflake-connector-python`) and **BigQuery**
  (`google-cloud-bigquery`, not DB-API in spirit) - each with its own auth (tokens, key pairs, service accounts)
  that needs connection-form fields and secret handling like passwords get (#22's encryption, `${VAR}`).
- Cost: these bill per query or per scanned byte. Caching (`cache_ttl`), rate limits and a per-query timeout matter
  more here than anywhere; consider surfacing the bytes scanned (BigQuery dry runs) in run history.
- Each starts experimental (#64).

## 78. MongoDB aggregation pipelines

**Status: open.** Split out of #36's MongoDB remainder.

**Impact:** `find()` covers lookups; real reporting on MongoDB needs `$group`, `$lookup` and friends. Pipelines are
MongoDB's actual query language, so without them the Mongo support stops at simple reads.

**Notes:** a saved Mongo query with `mongo_pipeline` (a JSON array) instead of `mongo_filter`. `mongotools`
placeholder substitution already works on any JSON document, so `:name` values bind safely. Refuse the stages that
write or reach outside: `$out`, `$merge`, and - as today - `$where`, `$function` and `$accumulator`. Treat
`$lookup` into another collection like `allowed_tables` would (a decision: refuse it for restricted keys, or check
the collection). `maxTimeMS` for the time limit, as `find()` uses. Pagination by appending `$skip`/`$limit`.

## 79. Other query languages: Elasticsearch/OpenSearch, Cypher

**Status: open; lower priority than #75-#78.**

**Impact:** each reaches a team whose data isn't in a SQL database or MongoDB - search indexes and graph databases.

**Notes:**
- **Elasticsearch/OpenSearch:** a saved JSON query (the Query DSL) against an index, much like a Mongo filter - the
  same placeholder substitution. Refuse scripts (`script`, `script_score`) the way `$where` is refused.
- **Cypher** (Neo4j, Memgraph): has real query parameters, so `:name` maps to `$name` cleanly. Read-only via a
  read transaction (`session.execute_read`) - enforced by the database, not only a check.
- Considered and not planned: SPARQL, PromQL and InfluxQL (narrow audiences for this product); **wrapping other HTTP
  APIs** (an integration platform, a different product); **server-side text-to-SQL** (agents already do that over
  MCP, with `execute_sql` as the governed path).

## 80. Stored procedures and functions as saved queries

**Status: open.**

**Impact:** many databases keep business logic in procedures and functions (`CALL monthly_report(:month)`,
`SELECT * FROM report_fn(:month)`). Publishing them as endpoints is a natural fit, and asked for by teams whose
DBAs already expose data that way.

**Notes:** a function in a `SELECT` already works on most dialects. `CALL`/`EXEC` is refused by the read-only check
today, since a procedure may write - and the check can't see inside it. Options: allow `CALL` only for a saved query
whose definition marks it, and only with `allow_writes` (treat every procedure as a write); or a per-connection
allow-list of procedures known to be read-only. Also: procedures returning several result sets, and `OUT`
parameters, which the response shape has no place for yet.

## 81. Parquet and Arrow output for any saved query

**Status: Parquet shipped (after 0.15.0); Arrow open.** `queryapigate/parquet.py`: rows to a temporary NDJSON file
with column types inferred from the values, then DuckDB's `COPY ... (FORMAT parquet)` - no new dependency. Paged,
`?stream=true` and `queryapigate export --format parquet`; `tests/test_parquet.py`. Arrow IPC would need `pyarrow`
(DuckDB can't write it alone) - about 100 MB more in the image, so it waits for a real request. The first of three DuckDB-backed additions (#81-#83), chosen by one test: does it help someone
safely publish or consume data?

**Impact:** data teams, notebooks and pipelines would rather fetch Parquet (or Arrow IPC) than JSON or CSV for large
results - typed columns, compressed, read directly by pandas, Polars, Spark and DuckDB. Today a caller converts it
themselves.

**Notes:** `?format=parquet` (and possibly `arrow`) on `/q/<name>` and `/execute_sql`, for every database type, not
only DuckDB: rows from the existing runners go into an in-memory DuckDB relation and out as Parquet. Decide:
- column types - from the driver's description where it has them, otherwise inferred (and stated in the docs);
- streaming - Parquet is written in row groups, so `?stream=true` can emit one group per batch without holding the
  whole result; measure memory as #9's guide did;
- `queryapigate export --format parquet` for the CLI path;
- content type `application/vnd.apache.parquet`, and the formats list in `/openapi.json` and the Console.
DuckDB's own connection to do the conversion is internal and reads no files - nothing a caller's SQL touches.

## 82. Snapshots: serve a slow saved query from a scheduled copy of its result

**Status: open.**

**Impact:** a heavy query against a production database - a report over millions of rows - shouldn't run every time
someone calls it. A snapshot runs it on a schedule, keeps the result as Parquet, and answers `/q/<name>` from the copy:
fast for callers, one query per refresh for the database. It's the durable, scheduled big sibling of `cache_ttl`, and
fits "safe access to your data" - production load stays predictable.

**Notes:**
- A saved-query setting such as `"snapshot": {"every": "1h"}` (or a cron expression). The result is written to
  Parquet under `QUERYAPIGATE_HOME` (or object storage), and served through an internal DuckDB connection.
- Parameters: a snapshot holds the whole result; a call's parameters filter it in DuckDB (`WHERE`), so the saved query
  is written without them, or with only the ones applied at refresh time. This needs a clear rule.
- Freshness is visible: `X-Snapshot-At` on responses, `snapshot_at` in `/catalog`, and an alert when a refresh fails or
  is overdue.
- Who refreshes: one process, so several instances don't all refresh (the same question as #58's retention sweep).
- Grants and `allowed_tables` apply exactly as to the live query - a snapshot changes where rows come from, never who
  may read them.

## 83. Lakehouse tables: Iceberg and Delta Lake through DuckDB

**Status: open.** Builds on #75.

**Impact:** data lakes are organised as table formats, not loose files - Apache Iceberg and Delta Lake add schemas,
partitions, snapshots and deletes on top of Parquet. Reading them as tables is the natural next step after files in a
bucket.

**Notes:** DuckDB's `iceberg` and `delta` extensions (`iceberg_scan('s3://...')`, `delta_scan(...)`). Like `httpfs`,
each is installed in the Docker image and loaded before the connection is locked - only extensions named in the
connection's settings, never on demand. `allowed_paths` covers the table's location. An Iceberg REST catalog (Polaris,
Nessie, Glue) is a bigger step - credentials and a network service - and worth scoping separately. Starts experimental.

**Considered and deferred: federation.** DuckDB's `postgres`, `mysql` and `sqlite` scanners can join tables across
databases in one query. Powerful, but each attached database brings its own credentials and a new way to reach data
through one connection, and it overlaps with Trino (#76), which is built for exactly this. Revisit after #76, if
asked for.

## 84. Admin identity: named administrators, admin roles, SSO for the Console

**Status: shipped - Phase 1 in 0.16, Phase 2 (experimental) in 0.19.** Phase 2,
[ADR 0007](documentation/adr/0007-console-sign-in-through-sso.md): `sso.py` and `oidc.py` - the authorization code flow
with PKCE run by the server as a confidential client; administrators bound by the provider's `sub`, created on first
sign-in, their role from their groups at every sign-in; existing administrators linked by a verified email, once;
`QUERYAPIGATE_SSO_ONLY`; sessions in the store, a `__Host-` `SameSite=Strict` cookie that authenticates only with its
CSRF token; the Console's "Sign in with SSO"; the `sso_unreachable` alert; guide 48. Tested against a stand-in provider
and a real Keycloak, in a real browser. Open: back-channel logout, SCIM, custom roles.
[ADR 0003](documentation/adr/0003-named-administrators.md) records the design: administrators (`admins.py`, schema 7)
with four fixed roles (`adminroles.py` - a capability for every `/api/v1` operation, enforced before any route runs,
tested for completeness); personal admin tokens (`qagadm_...`, hashed, expiring, several per person, self-service);
`/api/v1/me` and `/api/v1/administrators`; `queryapigate admins create|token|list`; the shared key as an audited,
alerted break-glass owner; `via` in audit entries; the Console's Administrators screen and role-aware screens.
Guide 43. Decided on the way: developers keep SQL on every connection (narrower reach is a scoped key's job);
auditors get no data access; admins and auditors can read settings; removing the last administrator without the
shared key is refused, since it could reopen the server. The pre-release security review added: a collection move or
merge that widens any key's or role's reach needs `access.write` (ADR 0003's amendment); audit `via` from the request,
`startup` reserved; the break-glass alert matches the action only.

**Impact:** administering QueryAPIGate means holding one shared key, `QUERYAPIGATE_API_KEY`. Nobody can be given less
than everything, nobody signs in as themselves, and the audit log records every change as "admin" - so it can't say
*who*. Any team larger than one hits this first, and it's the first thing an enterprise buyer asks about. Data callers
(scoped API keys, JWT-signed app users) are not affected: this is about the people who run QueryAPIGate.

**Target:**
- Named administrators, each signing in as themselves - in the Console, through the company's SSO.
- Fixed admin roles (custom roles can come later, additively):

  | Role | Can |
  |---|---|
  | Owner | everything, including administrators and settings |
  | Admin | connections, keys, roles, queries, collections, cache |
  | Developer | saved queries and collections, SQL on connections; no keys, no connection credentials |
  | Auditor | read only: audit log, history, alerts, instances, access map |

- The audit log records the person and how they authenticated (`alice@corp.com via sso`, `ci-deploy via token`,
  `break-glass key`).
- Automation through named admin tokens (CI, Terraform, scripts) - each with a role and an expiry, audited by name.
- `QUERYAPIGATE_API_KEY` stays as a break-glass account: every use logged and alerted, and it can be turned off once
  named administrators exist.

**Phase 1 - named admins and roles (before 1.0; about 1-1.5 weeks):**
- An administrators table (name/email, role, active, created, last seen) - an additive store change (schema 7).
- Personal admin tokens: issued per person, stored as hashes like API keys, shown once, with an expiry.
- The role-to-permission table applied to every `/api/v1` operation, with a test that every operation has an entry
  (as the OpenAPI staleness test does for the spec).
- Audit entries carry actor and method; the break-glass key's use raises an alert.
- Console: a Users screen, "signed in as ...", screens and actions hidden or disabled by role.
- This is where the 1.0 contract changes - the management API's permission model and the audit record shape - so it
  belongs before the freeze.

**Phase 2 - SSO for the Console (about 1 week):**
- OpenID Connect (Okta, Microsoft Entra, Google Workspace, Keycloak, Auth0): authorization code flow with PKCE,
  server-side.
- A session cookie (HttpOnly, Secure, SameSite) with CSRF protection for cookie-authenticated management calls - new
  attack surface, to be built and tested as such.
- Group claims mapped to admin roles (`qag-admins` -> Admin); accounts created on first sign-in.
- Reuses jwtauth.py's token verification; the interactive flow is new.

**Decided against, for now:** local passwords (reset flows, email, MFA and lockout are what an identity provider
already does better - tokens and SSO cover it, the break-glass key covers teams without one) and SAML (OIDC covers
the identity providers in use today). **Later, if asked for:** SCIM provisioning, SAML, custom admin roles, approval
steps for risky changes (enabling writes, deleting a connection).

## 85. OAuth 2.1 authorization for the MCP server

**Status: shipped (experimental, in 0.18).** [ADR 0006](documentation/adr/0006-ai-agents.md): `/mcp` is an OAuth 2.1
resource server - Protected Resource Metadata, HTTP 401/403 with `WWW-Authenticate`, tokens from the organisation's
identity provider bound to the MCP server's URL (RFC 8707 audience) and its scope, roles from claims - and the
identity provider does sign-in, consent and client registration. Tested against a stand-in provider and a real
Keycloak, with a real MCP client through the authorization code flow with PKCE; guide 46. Open: a built-in
authorization server for providers with neither client-registration method (rejected for now in the ADR; revisit with
#84 Phase 2's Console SSO), opaque tokens through introspection.

The first of four items (#85-#88, with #63 column masking) that make QueryAPIGate a strong governed data gateway for
AI agents.

**Impact:** the MCP specification's authorization for remote servers is OAuth 2.1, and hosted AI clients - Claude's
and ChatGPT's connectors among them - expect it. `queryapigate mcp` accepts an API key or a JWT in a request header:
fine for SDKs, agent frameworks and many clients, but not every hosted connector can send one. For an organisation
"opening its data to AI", this is the biggest gap.

**Notes:**
- Implement the spec's authorization: protected-resource metadata, the authorization code flow with PKCE against the
  organisation's identity provider, dynamic client registration where the client needs it, and access tokens
  checked on every call - jwtauth.py's verification, reused.
- What a token may do comes from a role, as for JWT-signed app users today; `from_claim` keeps working, so an agent
  acting for a person sees only that person's rows.
- Share the identity-provider configuration with #84's Console SSO, so one setup covers both.
- Keep header API keys for SDKs and automation.

## 86. Descriptions for agents: a semantic layer over tables, columns and queries

**Status: shipped (experimental, in 0.18).** `descriptions.py`: per table, column and connection (notes), written in
the Console's schema browser or imported from database comments (PostgreSQL, MySQL, ClickHouse, DuckDB - integration
tested on each); served with the schema, in `list_tables`, saved-query tool output schemas and a data dictionary MCP
resource, only for reachable tables and marking masked columns; guide 47. Open: dbt docs import (proposed in ADR
0038, #111), example questions, approved joins as structured data rather than notes text.

**Impact:** an agent writing SQL sees table and column names and types - `orders.amt`, `cust_tier` - but not what
they mean. Accuracy on ad-hoc questions depends on knowing that `amt` is net revenue in EUR excluding refunds, which
joins are the right ones, and how a metric is defined. Tools are only as good as their descriptions, too.

**Notes:**
- Descriptions per table and column (stored per connection, editable in the Console's schema browser), served by
  `list_tables` and the schema API.
- Richer saved-query descriptions: what it answers, what its columns mean - in the tool description agents read.
- MCP *resources* for a data dictionary: descriptions, approved joins, metric definitions, example questions.
- Possibly imported from where teams keep this already (dbt docs, database `COMMENT ON`).

## 87. A per-agent usage view

**Status: shipped (experimental, in 0.18).** `usage.py`: `GET /api/v1/usage/agents` and the Console's Agents screen,
from run history; the `agent_unusual_volume` alert. Open: tables read per agent (from the SQL), trends over weeks,
per-agent exports of the summary.

**Impact:** a data owner who lets agents in needs to see what they did - which questions, how many rows read from
which tables, what was refused - per agent and over time. Run history has every call (`"transport": "mcp"`, the
key, the SQL), but nothing summarises it.

**Notes:** a Console screen and an API summarising run history by key for MCP calls: calls, tools used, top ad-hoc
SQL (by `sql_hash`), rows read, refusals by code, over a period. Alerts for an agent suddenly reading far more than
usual. Builds on history.py and the instances/alerts work, no new recording.

## 88. Write tools over MCP, with a confirmation step

**Status: shipped (experimental, in 0.21).** [ADR 0008](documentation/adr/0008-mcp-write-tools-with-approval.md):
saved queries marked `agent_writes` - one INSERT, UPDATE or DELETE, on PostgreSQL, MySQL, SQLite or DuckDB - are write
tools for callers whose grant allows the write; `"approval"` ones run only once a person with `writes.approve` approves
that exact write (`agentwrites.py`, schema 11, the Console's Approvals), `"insert"` ones at once with an idempotency
key; every write in a transaction, rolled back past `max_affected_rows`; the credential that asked never approves.
Tested against real PostgreSQL, MySQL and DuckDB; guide 49. Open: approval by the end user an agent acts for, MCP's
URL-mode elicitation once the server keeps sessions. The remainder of #42 (and of the private aspirational backlog's
A1).

**Impact:** agents can only read today - deliberately. Some must act: file a ticket, update a status, record an
order. Exposing a write-capable saved query as a tool needs a decision about confirming a model-initiated write
before it runs.

**Notes:** only saved queries whose author marked them as agent-writable; the MCP `destructiveHint` annotation set;
a confirmation round (a dry run that shows what would change, then an explicit confirm with a short-lived token) or
reliance on the client's own human-in-the-loop prompt - decide which, per the MCP spec's guidance at the time. Never
for `execute_sql`. Every write audited with the agent's identity.

**Status:** #1-#11, #12, #13, #14, #15-#18, #19, #20, #21, #22, #23, #24, #25, #26, #27, #28, #29, #30, #31,
#32, #33 and #34 are shipped; #21 is shipped in full (three of three gaps), with `allowed_tables` covering
`mysql`/`postgres`/`clickhouse`/`sqlite`/`duckdb` and `h2`/`jdbc`/`mongo` deliberately deferred (fail-closed,
not silently unsupported - see its own entry); #25 is shipped as three new benchmark scripts with real MySQL
and ClickHouse runs committed, with Postgres/SQLite/H2/DuckDB runs left as a follow-up (the harness already
handles them, see its own entry); #36 is shipped as its
MongoDB find-only slice only, with MSSQL/Oracle/Redis/Snowflake/BigQuery and Mongo's own aggregation/write/
schema-sampling/caching/streaming/query-builder-UI remainder - each its own separately-scoped unit of work -
still open. #27 is shipped,
in a different shape than originally sketched - see the correction in its own entry; #38 is shipped for
mysql/sqlite/clickhouse, with Postgres/H2/DuckDB the documented remainder; #37 is shipped for
mysql/postgres/sqlite/duckdb, with H2 and ClickHouse's differing constraint model left as explicit gaps;
#39 is shipped as its table-scoped `alias.` autocomplete slice only, with the flat
"every column, suggested anywhere" version still open; #40 is shipped, including table/join extraction, the
Access map's table filter, real pretty-printing for `formatSql()`'s call sites, and the node-link diagram
on the Access tab, with only column lineage and write-target detection deferred, plus H2/JDBC permanently
out of scope for real parsing; #41, #42, #43, #44, #45, #46, #47, #48, #49, #50, #51, #52 and #53 are shipped
(#45's "empty collections" item excepted - it doesn't apply to this app's data model, see its own entry; #53
shipped in full, both phases - every persistent store this app owns now lives in `queryapigate.db`, see its
own entry; #43 shipped for its one scoped consumer, Home's recent-requests panel, plus later opened to any
authenticated key with per-key event filtering (a scoped key's own personal activity feed, not the whole
server's), with the example dashboard's KPI polling and Metrics' manual refresh left as explicit,
not-yet-converted remainders, see its own entry; #42 shipped for read-only saved queries only plus two ad-hoc tools (`list_tables`/`execute_sql`)
and a generic `outputSchema`, with write-capable MCP tools - needing a `destructiveHint` classification and
a write-confirmation decision - left explicitly open, see its own entry); #54 shipped in full, including
its own two originally-deferred follow-ups (an on-demand reachability check and a tool-listing panel), see
its own entry. The "still
open" note under #9 (confirming its CI changes
on a real run) is a smaller follow-up on finished work, not an open capability gap.

## 89. Exports to object storage, incremental

**Status: shipped (0.17); stable since 0.20.** [ADR 0004](documentation/adr/0004-exports-to-object-storage.md):
destinations (`destinations.py`, writes locked to the prefix by DuckDB), the writer (`exporting.py`: Parquet/CSV/NDJSON
from staged rows, path templates), saved exports (`exports.py`: incremental watermarks that move only after a file is
written, refused up front when the parameter couldn't take them back; a lease per export), `/api/v1/destinations`,
`/api/v1/exports`, `queryapigate export --to` and `queryapigate exports run|list`, run history, the `export_failing`
alert, and the Console's Delivery screens. Guide 44. Found on the way and fixed: Parquet output's memory grew with the
result (now one DuckDB thread, ~150 MB), and a stream closed before its first row kept its query active and its
connection checked out. Not done: the AWS credential chain (instance roles) for destinations. Since 0.20 CI's integration
job runs the exports and destinations tests against an S3-compatible service (SeaweedFS).

**Was: open; after 1.0.** The partner and data-pipeline track: a saved query's result delivered as a file where
the other side picks it up, on whatever schedule the deployer's own scheduler runs.

**Impact:** `queryapigate export` writes a local file, and `?stream=true` returns one over HTTP - so delivering to a
partner's bucket, or loading a lake, still needs a script around them. And every run exports everything: a daily
export of a growing table reads the whole table every day.

**Notes:**
- **Destinations:** `--out s3://bucket/exports/{name}_{date}.parquet` (and `gs://`, `r2://`), written through DuckDB's
  `httpfs`, as #75 reads them - with credentials from a named storage connection (the same fields a DuckDB files
  connection uses, encrypted the same way), never on the command line.
- **Incremental:** an export remembers a watermark per saved query and destination - the largest value of a declared
  column (`updated_at`, an id) it last delivered - and binds it to a parameter (`since`) on the next run, so each file
  holds only what changed. Stored in the store, so it survives restarts and is shared by instances.
- **Also from the API:** `POST /api/v1/queries/{name}/exports` for a scheduler that calls HTTP (Kubernetes CronJob,
  Airflow), with the run in history and a failure in Alerts.
- **Not in scope:** scheduling itself (see "A general job scheduler" under Not recommended), and SFTP/FTP/WebDAV.
- Pairs with #63 column masking for partner exports, and #82 snapshots (a scheduled copy served instead of exported).

## 90. Rotating the key stored passwords are encrypted with

**Status: shipped (0.22).** [ADR 0009](documentation/adr/0009-key-rotation.md): several keys in
`QUERYAPIGATE_SECRET_KEY` (`config.secret_keys()`, a `MultiFernet` in `store._get_fernet()`), `rekey.py`
(`queryapigate rekey [--check]`, `POST /api/v1/settings/rekey`, the owner-only `secrets.rotate`), the
`encryption_key_rotation_incomplete` alert and the Settings count. Guide 22. Found on the way and fixed: a destination
password saved before the key was set stayed literal.

**Was:** `QUERYAPIGATE_SECRET_KEY` is one key. Change it and every stored password encrypted under the old one fails
with `password_undecryptable` (`store._decrypt_password()`), and nothing re-encrypts them - so the key can't be rotated
without re-entering every connection's and destination's password. Most compliance regimes require periodic rotation,
and a leaked key must be replaceable at once.

**Notes:**
- `QUERYAPIGATE_SECRET_KEY` takes several keys, comma-separated: the first encrypts, every one decrypts
  (`cryptography`'s `MultiFernet`). One key stays exactly today's behaviour.
- `queryapigate rekey` re-encrypts every stored value under the first key, in one transaction, and refuses - changing
  nothing - when a value can't be decrypted by any key; `--check` only reports which values are under an old key.
- What it covers: connection and destination passwords - every value the store marks `enc:`. Hashed secrets (API keys, admin tokens) aren't encrypted, so aren't affected.

## 91. Reissuing an API key's secret, with the old one working for a while

**Status: shipped (0.22).** [ADR 0009](documentation/adr/0009-key-rotation.md): `apikeys.rotate_key()` and
`end_previous()`, `POST /api/v1/api-keys/{name}/rotate` and `DELETE .../previous`, schema 12
(`api_keys.previous_hash`, `previous_expires_at`), `previous_last_used_at`; the Console's Rotate secret. Guide 50.

**Was:** a key's secret can't be changed. Rotating it means a new key, its grants copied by hand, then revoking the
old one - so the partner using it has an outage unless both are coordinated to the minute, the new key's grants can
drift from the old one's, and run history and audit split across two names.

**Notes:**
- `POST /api/v1/api-keys/{name}/rotate`: a new secret, shown once; the old one keeps working for a grace period the
  caller chooses (0 for a leaked secret). Same name, same grants, the same history.
- When the old secret was last used, so an administrator sees whether the partner has switched; ending the grace early.
- Admin tokens already rotate (issue another, revoke the old one). The break-glass `QUERYAPIGATE_API_KEY` stays one
  value from the environment.

## 92. Distributed tracing (OpenTelemetry)

**Status: shipped (0.23, experimental). Graduated in 0.50.0 (2026-11-06),** with its spans tested against a
real OpenTelemetry Collector, its 1.27 floor tested, and database span names following the now-stable conventions.
[ADR 0010](documentation/adr/0010-tracing-and-security-headers.md):
`tracing.py` (the `otel` extra, the standard `OTEL_*` variables, a provider started lazily per process), spans on
REST, saved queries, database calls, serialisation, MCP, live streams and exports, `traceparent` continued
(`TRACEPARENT` for exports), `trace_id` in run history, error bodies and JSON logs. Guide 51, with the overhead
measured. Not done: OpenTelemetry metrics and logs export; trace context to databases (sqlcommenter).

**Was:** there are request ids and Prometheus metrics, but nothing reads an incoming W3C `traceparent` header or
exports spans - so in Datadog, Tempo or Honeycomb the gateway is a gap between the caller's span and the database's.

**Notes:** an optional extra (`queryapigate[otel]`), off unless an OTLP endpoint is configured; spans for the request,
authentication, the query (connection, saved-query name - never its parameter values or rows) and delivery; the
incoming trace continued; MCP calls and exports traced the same way. The trace id in run history, so a slow run links
to its trace.

## 93. Security headers on every response, not only the Console's

**Status: shipped (0.23).** [ADR 0010](documentation/adr/0010-tracing-and-security-headers.md): `secheaders.py` on
the main server, the MCP server and the events server; `/docs`'s Swagger UI pinned with integrity hashes;
`QUERYAPIGATE_HSTS_MAX_AGE`; no version banner. Found on the way and fixed in 0.22.1: cached responses were shareable.

**Was:** the Console's responses carry a Content-Security-Policy and `X-Content-Type-Options` (`console.py`); the API
and docs routes carry none and rely on the reverse proxy. A scanner flags it, and a deployment without a proxy that adds
them has none.

**Notes:** `X-Content-Type-Options: nosniff` and `Referrer-Policy` on every response; `Cache-Control: no-store` on
responses with data unless the saved query caches; HSTS only when the deployer says the server is behind HTTPS (a
setting - HSTS on plain HTTP locks browsers out). Documented in DEPLOYMENT.md next to what the proxy should add.

## 94. Per-key limits on simultaneous queries, time and rows

**Status: shipped (0.24).** [ADR 0011](documentation/adr/0011-per-key-limits-and-quotas.md): `limits.py` -
`max_concurrent`, `query_timeout` and `max_rows` on keys and roles, applied in the engine on every front door;
running-query slots in Redis with leases, per process without it. Found on the way and fixed: a stream closed before
its first chunk kept its connection checked out.

**Was:** a key's rate limit counts calls, not their cost: one key can fill a connection's pool with slow queries while
staying under its limit, and everyone else sharing that connection waits. The time limit
(`QUERYAPIGATE_QUERY_TIMEOUT`) and the row ceiling apply to the whole server, so a partner's key can't be given less
than an internal service's.

**Notes:** grant fields on keys and roles - `max_concurrent` (in-flight queries, counted in Redis when it's set, so
across instances), `query_timeout` and `max_rows` - each narrowing the server's own, never widening it. A call over
`max_concurrent` gets 429 with `Retry-After`. Applied by governance.py, so REST, MCP and exports all honour them.

## 95. Usage quotas: calls, rows and bytes per day or month

**Status: shipped (0.24, experimental).** [ADR 0011](documentation/adr/0011-per-key-limits-and-quotas.md):
`quotas.py` - calls and rows per calendar day or month, per caller; schema 13 (`usage_counters`) written through the
run-history batch; counted in Redis across instances (measured: 1,016 answered for 1,000; 1,615 without Redis);
`X-Quota-*` headers, `usage_this_period`, `/api/v1/usage/quotas`, the `quota_nearly_used` alert; the Console's
fields and usage bar. Guide 52. Graduating before 1.0.0-rc1 is the aim.

**Was:** partner and data-product contracts are written in quotas - "100,000 calls a month" - not per-minute rates.
Today the only limits are token buckets per minute or hour.

**Notes:** a `quota` grant field (`{"calls": 100000, "rows": 10000000, "per": "month"}`) counted in the store (or
Redis), reset on calendar boundaries in the server's time zone; 429 `quota_exceeded` with when it resets; usage so far
in `/api/v1/api-keys/{name}` and the Console; an alert at 80%. Builds on run history's counts.

## 96. A tamper-evident audit log, streamed to a SIEM

**Status: shipped (0.25; the stream experimental).** [ADR 0012](documentation/adr/0012-tamper-evident-audit-log-and-siem.md):
`auditchain.py` - `seq`, `prev_hash`, `hash` on every entry, HMAC-signed with `QUERYAPIGATE_AUDIT_KEY`, an anchor through
the rolling cap, `queryapigate audit verify [--file]`, `GET /api/v1/audit/verify`, the `audit_chain_broken` alert;
`auditstream.py` - syslog over TLS (mutual TLS too) and OTLP logs, a cursor and a lease per output, entries kept past
the cap until delivered, `audit_delivery_behind`. Guide 53 against syslog-ng. Found on the way: syslog over TCP can lose a
batch to a dead connection - a closed one is now noticed before writing, and a refused certificate at connect.

**Was:** the audit log can be appended to a file (`QUERYAPIGATE_AUDIT_LOG_EXPORT_FILE`, #30), but an entry can be
edited or removed without trace, and there's no stream a SIEM (Splunk, Sentinel, Elastic) reads. SOC 2 and ISO 27001
auditors ask for both.

**Notes:** each entry carries the hash of the one before it (a chain, verified by `queryapigate audit verify`, which says
where it breaks); syslog (RFC 5424, TLS) and OTLP logs as outputs alongside the file; delivery that survives the SIEM
being down (a cursor in the store, not an in-memory queue). Several instances write one chain, so the hash is computed
in the store's transaction.

## 97. Configuration as code: export, diff and apply

**Status: shipped (0.27, experimental).** [ADR 0014](documentation/adr/0014-configuration-as-code.md): `configcode.py` -
`queryapigate config export|diff|apply|new-key` (and `--server` for CI), `POST /api/v1/config/diff|apply`, all or
nothing in one transaction (`db.transaction()` nesting as savepoints), `config_managed` and pruning, startup with
`QUERYAPIGATE_CONFIG_FILE`, `QUERYAPIGATE_CONFIG_LOCKED`, the Console's *managed* tag and the chart's `configAsCode`,
checked on kind. Guide 55. A Terraform provider over the same endpoints only if asked for.

**Impact:** collections of saved queries move between environments as bundles (`queryapigate collection export|import`),
but roles, API keys' grants, connections and destinations don't - so dev → staging → prod is done by hand, or by scripts
against `/api/v1`. Teams on GitOps or Terraform expect to declare it.

**Notes:** one file for a server's configuration - connections with credentials as `${VAR}` references, never values;
roles; keys' grants (never secrets); destinations; saved queries - with `queryapigate config export`, `config diff`
(what would change) and `config apply` (all or nothing). A Terraform provider over `/api/v1` comes after, if asked
for; it would use the same diff.

## 98. Secrets from a secrets manager, and short-lived database credentials

**Status: shipped (0.28, experimental).** [ADR 0015](documentation/adr/0015-secrets-managers-and-short-lived-credentials.md):
`secretrefs.py` - `${file:...}`, `${vault:...}`, `${aws-sm:...}`, allow-lists checked when saved and used, a cache that
fails closed; `vault.py` (token, Kubernetes, AppRole) and `vault-database` credentials, each pooled connection retired
before its lease ends, roles bound to hosts; `aws.py` and `aws-rds-iam`; `QUERYAPIGATE_*_FILE`; the chart's
`vaultToken`; the `secret_provider_failing` alert. Tested in CI against Vault 1.21 and a Secrets Manager stand-in.
Guide 56. Google Secret Manager, Azure Key Vault, Cloud SQL and Azure Database IAM when asked for.

**Impact:** a connection's password is stored (encrypted, #90) or read from `${VAR}` at startup - so a secret that changes
needs a restart, and short-lived credentials (Vault's database secrets engine, IAM authentication to RDS, Cloud SQL or
Azure Database) can't be used at all. #24 left Vault and cloud secret managers out because `${VAR}` covered the static
case.

**Notes:** a per-connection credential source - `vault`, `aws-secrets-manager`, `gcp-secret-manager`, `aws-rds-iam` -
fetched when a connection is opened and cached until it nears expiry; each an optional extra. Fails closed with
`connection_misconfigured` and the source's own error, never a stale secret past its lease.

## 99. Workspaces: delegated administration for teams

**Status: shipped (experimental) in 0.38, stable since 0.59** - [ADR 0023](documentation/adr/0023-workspaces.md). Brought forward
from "only if larger organisations ask": an enterprise running one gateway for many teams will, and the change to the
store's keys had to come before 1.x's additive-only rule.

**Impact:** there's one namespace: every administrator's role applies to every connection, key and query on the server.
"Team A manages its own connections and keys, and can't see team B's" needs a server per team today.

**Notes:** the largest item here - it touches every store table, every `/api/v1` route and the Console. A workspace
would own connections, queries, keys, roles and destinations; administrators' roles would be per workspace, with
server-wide owners above them. Decide with an ADR before any code, and only with a real deployment asking.

## 100. A Helm chart

**Status: shipped (0.26, experimental).** [ADR 0013](documentation/adr/0013-helm-chart.md): `deploy/helm/queryapigate`,
the SQLite and PostgreSQL shapes, locked-down pods, refusals and `values.schema.json`; pushed to
`oci://ghcr.io/anantharajuc/charts` on each tag; CI lints it with Helm 3 and 4 (`tests/test_helm.py`) and installs it on
kind, upgrading under load (`.github/scripts/kind_chart_test.sh`). Guide 54.

**Impact:** plain manifests are in `deploy/kubernetes/`; most teams running Kubernetes install through Helm, with values
for the image, the store, Redis, ingress and secrets.

**Notes:** a chart in `deploy/helm/`, published to ghcr as an OCI artifact on each release; values for several instances
on a PostgreSQL store and Redis (DEPLOYMENT.md's scale-out shape); CI installs it on kind and runs the smoke test.

## 101. Compliance documentation: data flows, and FIPS-validated cryptography

**Status: shipped (0.29).** [ADR 0016](documentation/adr/0016-data-flows-and-fips.md): `documentation/DATA_PROTECTION.md`,
kept true by tests (every table, retention setting and outbound flow; the periods read from the code); the access log
without query strings (`gunicorn_conf`, `QUERYAPIGATE_ACCESS_LOG_QUERY`); statements logged by hash with
`QUERYAPIGATE_HISTORY_ADHOC_SQL`; `history forget` and `DELETE /api/v1/history?caller=`; only FIPS-approved
algorithms, enforced by `tests/test_fips.py`; the suite under OpenSSL's FIPS provider in UBI 9, in CI. Guide 57. A
FIPS image when someone asks for one.

**Impact:** security questionnaires ask where personal data flows and is kept, for how long, and whether cryptography is
FIPS 140 validated. Answering means reading the code today.

**Notes:** mostly documentation - a data-flow page (what is stored, where, for how long, who can read it: run history's
parameter names, never values; masked results; write requests' arguments for 30 days) for GDPR records of processing.
FIPS: the server's own cryptography is `cryptography` (OpenSSL) and `hashlib`; document running on a FIPS-mode OpenSSL,
and test that nothing breaks there (Fernet's AES-128-CBC and HMAC-SHA256 are FIPS-approved algorithms).

## 102. A Rust data plane for `/q/`

**Status: decided go (0.44); in the image and the chart (ADR 0030, 0.47.0); limited keys served (ADR 0032 and a
key's own time and row limits, 0.48.0); cached queries served (ADR 0036, 0.57.0). Graduated in 0.58.0,**
after a security review of the shipped form, with its limits written down in DEPLOYMENT.md.
[ADR 0028](documentation/adr/0028-rust-data-plane-prototype.md): `dataplane/`,
a Rust process on the public port that serves saved-query reads from the plans Python computes and forwards
everything else; runs it serves are reported to Python and recorded there. Gated by a differential test against
Python, in CI against real PostgreSQL and MySQL. Measured in [Performance, v5](documentation/PERFORMANCE_V5.md):
3.2-9.4x the calls a second per gateway core on lookups, about 8x on the same 8 cores. Guide 64. Stable since 0.58.

**Impact:** the profiles in v4 and MySQL v2 put most of a call's CPU in Python's per-request work - Flask, the store
reads, rendering - not the database. One gateway core serving several times the calls is fewer containers for the same
traffic, and a p99 that stays in single milliseconds under load.

**Next:**
- **Shipping it** - [ADR 0030](documentation/adr/0030-shipping-the-data-plane.md), built (2026-10-30): the binary in
  the image, two containers sharing a pod's network instead of a supervisor, one Python worker per pod, a `dataplane`
  block in the chart and a Compose override, and `QUERYAPIGATE_TRUST_PROXY` moved out of what it forwards, so it serves
  behind the chart's ingress. Accepted on its measurement: the image's data plane serves as the from-source one does,
  and a 2-CPU pod without a run store recorded every one of 9.8 million runs
  ([results](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/benchmarks/results/dataplane-image-2026-10-30/README.md)). Rate-limited keys
  next, then other formats and workspaces.
- **Rate-limited keys** - [ADR 0032](documentation/adr/0032-dataplane-rate-limits.md), built (2026-11-01): with
  Redis, the data plane counts a key's `rate_limit` and `QUERYAPIGATE_RATE_LIMIT` in Python's buckets, with Python's
  script. The differential gate covers it against real Redis. Accepted on its measurement: per gateway core, a limited
  key through the data plane served 4.4x Python's calls a second, and 5.0x with the server-wide limit too
  ([results](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/benchmarks/results/dataplane-rate-limits-2026-11-01/README.md)).
- **A key's own `query_timeout` and `max_rows`** - built (2026-11-01, for 0.48): they keep no state, so the plan
  carries both and the data plane applies them as `limits.py` does. Quotas and `max_concurrent` are still forwarded.
  Then other formats and workspaces.
- **A NUL byte in a string parameter is a 500 on PostgreSQL** (found by the proxied differential run, 2026-10-30):
  psycopg2 refuses it (`A string literal cannot contain NUL`) and Python answered `query_failed`, where a 400
  `param_invalid` is the answer. The data plane forwards such calls, so the two agree. Fixed in 0.48.0: a 400
  `param_invalid` from `sqltools.bind_parameters`, for PostgreSQL only.
- **A store for runs at its rate** - #103, ADR 0029: shipped in 0.45, stable since 0.49. Every run recorded at 20,000 a
  second is 1.7 billion rows a day, more than SQLite or the PostgreSQL store should hold.
- **Without it, the event log needs a bound** at that rate: a row cap or sampling, as history has.
- **Plans before the first call** (ADR 0028's open question): computed when a query is published or a key changes.

## 103. An optional ClickHouse run store

**Status: shipped in 0.45.0 (experimental): a prototype, measured, decided go (2026-10-28). Graduated in 0.49.0
(2026-11-04),** with upgrade fixtures from 0.45.0 to 0.48.0, a rolling upgrade with it on, and its limits written
down. [ADR 0029](documentation/adr/0029-clickhouse-run-store.md):
with `QUERYAPIGATE_RUN_STORE_URL` set, run history, the event log and per-minute and per-hour usage rollups go to
ClickHouse. One insert per batch into `events`; materialized views fill `history`, `history_counts` and the rollups.
The data plane writes its own runs, with ids from a block Python leases it. Event ids are time-ordered, below 2^53,
and delivered after a 1 s settle window, so a resume misses nothing (ADR 0002). Guide 65. Experimental.
[Measured](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/benchmarks/results/runstore-2026-10-28/README.md): every run recorded at 20,000/s for 30 minutes and at
the 64-caller peak (0.44's store kept 52-54% there), -11% gateway cores, 13 bytes a run, history and usage reads in
6-17 ms at 107.6 million runs, 35 million events resumed with none missing or repeated.

**Impact:** the second condition of ADR 0028's go. Every run the data plane serves is recorded without Python in its
path, and the event log can hold a day at 20,000 events a second, about 22 GB. Usage reports become exact whatever
history's sample rate.

**Next:** to graduate (ADR 0017): a release unchanged, counted from 0.46.0 - 0.47.0 and 0.48.0 leave it unchanged
(in 0.48.0 the data plane only stops sending it empty batches). The
security review is done (2026-10-28): six findings, fixed in the run store's schema version 2 (ADR 0029 section 7,
0.46.0); and 250 million runs measured (2026-10-29), every criterion met once a replay finds its ids in batches (ADR
0029 section 9, 0.46.0).
Beside it: the events server's ceiling - about 10,000 events a second per stream from one process - under a soak.
The event log's bound for the SQL stores (#102) is separate and ships either way.

## 104. A faster Python interpreter in the image

**Status: done, in [ADR 0031](documentation/adr/0031-the-image-s-python.md), Accepted 2026-10-31, shipped in 0.48.0:
python-build-standalone's 3.13, installed by a pinned `uv`. At the gateway, Python serves 6-9% more calls a second
and records 60% more runs past its ceiling.** Found 2026-10-30, when measuring ADR 0030 found the image's Python
about 30% slower per CPU than the laptop's: 148-152 ms against 115-116 ms for the same workload pinned to one core, and 146 ms against 109 ms for a
loop with no library in it ([results](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/benchmarks/results/dataplane-image-2026-10-30/README.md)).
Not containers - seccomp off made no difference - and not the packages, matched to the image's exact versions: the
official `python:3.12-slim` image links Python against a shared `libpython3.12.so`, built with PGO and LTO, where
Ubuntu's `/usr/bin/python3.12` is linked statically.

**Impact:** every call Python handles in the image, with or without the data plane - Python alone, and everything the
data plane forwards and records. Behind the data plane it is about 5% of the gateway's CPU on a 100-row page, and 19%
fewer runs one worker records once it is past its ceiling.

**Screened (2026-10-31,
[results](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/benchmarks/results/python-image-2026-10-31/README.md)):**
every official image is slow (3.14-slim slower again), and every statically linked interpreter is fast: Debian
trixie's 3.13.5 at 0.73x, python-build-standalone at 0.73-0.75x. The official recipe, rebuilt, reproduces the image;
static linking gains 8-16% of it, frame pointers 2-4%, its appended `dpkg-buildflags` another 7-10%.

Debian's `python3` was proposed first, and is as fast. But trixie had 19 CVEs open against its `python3.13`, 5 HIGH,
which upstream's releases fix, so the ADR chose python-build-standalone.

The image carries no `pip`, which cleared Trivy's eight findings in its vendored copies (five HIGH).

**Left open (ADR 0031):** arm64's speed, unmeasured; Python 3.14.

## 105. CI on Ubuntu 26.04

**Status: open.** Found 2026-11-01, when GitHub moved `ubuntu-latest` from 24.04 to 26.04 between two runs of #141.
Three jobs broke on it, and are pinned to `ubuntu-24.04` until they're fixed:

- **Tests (PostgreSQL metadata store), Tests (oldest supported dependencies):** 26.04's `postgresql-client` is 18.
  Its `pg_restore` sends `SET transaction_timeout`, which the PostgreSQL 16 service refuses, so
  `test_pg_dump_drop_pg_restore` fails with "errors ignored on restore: 1". Either install the client that matches
  the server, or test with a newer server as well.
- **Helm chart on kind:** `kind load` (v0.33.0) fails to import the previous release's image
  (`ghcr.io/anantharajuc/queryapigate:0.47.0`): `ctr images import --all-platforms` exits 1. Not yet diagnosed;
  possibly the newer Docker's image store, which keeps only the pulled platform of a multi-platform image.

The other jobs passed on 26.04 unchanged.

## 106. Typed result columns

**Status: built, experimental, in [ADR 0034](documentation/adr/0034-typed-result-columns.md) - Accepted 2026-12-01,
graduating before 1.0.0-rc1.** First proposed 2026-11-30. A saved query's
result columns and their types, known before it runs. Today `/openapi.json` declares every saved query's rows as
`{type: object}`, MCP's tools carry column descriptions without types, and Parquet exports work out each column's
type from the values in that run, so an empty result or a column of nulls changes the file's schema.

**What the ADR proposes:**
- a describe when a version is saved (a zero-row run, reading the driver's column types, never for a statement that
  writes);
- the types kept per version, outside the definition;
- served per caller, masking applied, in `/openapi.json`, MCP's `outputSchema` and `/catalog`;
- exports that keep their schema;
- a save that reports what it changes for callers.

**Who it helps:** application developers (typed clients generated from OpenAPI), data engineers (stable export
schemas), agent builders (typed MCP output), and administrators (breaking changes reported before publishing).

**Built (2026-12-01, `feat/typed-result-columns`):** described on save, at a first run, by `POST .../describe` and
`queryapigate describe`; kept in `query_result_columns` (schema 20); typed rows in `/openapi.json`, MCP and `/catalog`
per caller; Parquet exports keep their schema; Validate reports breaking changes with recent callers, and the Console
asks before publishing one. A conformance test checks every engine's kinds against the rows it returns, and the data
plane's rows against the schema. Guide 68. Found while building: an array is written as its JSON text, so its schema is
a string.

## 107. What a production API needs, without building it

**Status: built (2026-12-01, `feat/api-production-gaps`), shipped in 0.54.0.** Checked against common API practice - the
OWASP API Security Top 10, REST design guides, what running an API in production takes - QueryAPIGate covered most of
it already. Five gaps were left, each something a team would otherwise put in front of it:

- **Response compression** (gzip, `QUERYAPIGATE_COMPRESSION`) - in Python and the data plane; never on a response
  carrying a secret shown once (BREACH).
- **A readiness check** (`GET /ready`) beside `/health`'s liveness - the metadata store must answer; Redis only
  degrades it. The Helm chart, the manifest and the Caddyfile probe it.
- **Cursor pagination** (`keyset` on a saved query, `X-Next-Cursor`, `?cursor=`) - refused on a column masked for the
  caller, where a cursor would be an oracle.
- **`Idempotency-Key` on REST writes** (schema 21) - MCP's agent inserts had one already.
- **Retiring a query** (`deprecated`, `sunset`, `successor`): `Deprecation`, `Sunset` and a successor `Link`,
  `deprecated: true` in `/openapi.json`, then `410 query_sunset`.

**Then (2026-12-01, `fix/idempotency-keep-success`):** RFC 9457 problem details on request
(`Accept: application/problem+json`), `queryapigate config promote` between environments (with `config export
--server`), and cursors over MCP.

**Then (2026-12-01, `feat/dataplane-keyset`):** cursor pagination in the data plane, for integer and text keysets and
a caller without masking - about 5,000 pages a second against about 600 through Python alone.

**Left for later:** the data plane for date, timestamp and decimal keysets (bound as psycopg2 and mysql-connector bind
them); outbound webhooks and async jobs (202, then poll) - an ADR first: ADR 0035, #108.

## 108. Async jobs and outbound webhooks

**Status: built, experimental, in [ADR 0035](documentation/adr/0035-async-jobs-and-webhooks.md) - Accepted
2026-12-05, both phases; shipped in 0.57.0.** The last gap of
#107's check against common API practice, and the use case parked on 2026-11-10 - a call starts work in the backend,
and the result reaches the user's app when it's ready.

- **Async jobs:** `Prefer: respond-async` on `/q/` or `/execute_sql` answers `202` with a job to poll; the job runs
  as its caller, through the same governance, with its own time limit; its result is kept a day, capped.
- **Webhooks:** subscriptions to the event log (`query.run`, `job.finished`, an agent's write waiting for approval, a
  live query's result changing), POSTed signed per Standard Webhooks, retried in order, with SSRF rules on where they
  may point.

**Who it helps:** anyone with a query too slow for one request, and every system that wants to be told rather than
poll. **Notes:** both built at once, each experimental and off by default (`QUERYAPIGATE_JOBS`,
`QUERYAPIGATE_WEBHOOKS`); the ADR's four decisions took its recommended answers - see its Decisions and As built.

## 109. Mobile and offline sync: what a sync API for phones on weak networks needs

**Status: gaps found 2026-12-02, not designed.** Checked against a mobile sync endpoint guide: a change feed, lookup by
key, batched upserts and deletes, and domain actions, per resource, for field phones that retry everything. The read
side is mostly covered - `keyset` cursors (#107), per-key and `?timeout` limits, stable error `code`s, `429` with
`Retry-After`, a caller's own `X-Request-Id`, gzipped responses, `Idempotency-Key` - and a soft delete, a settle window
(`last_modified_at < now() - 5 s`) and a parent's effective timestamp (`GREATEST` over its children) can be written in
the query's SQL. These were left:

- **Batched writes with one result per item.** Up to N items in one call, each run as its own transaction, answered
  `200` with a result per item in request order - `ok` with the stored id and timestamp, or an error `code` naming the
  field - so one bad item doesn't block the rest. Today a call runs one statement (several are `400`), so a phone
  sends 50 calls, or one statement over a JSON parameter that succeeds or fails as a whole.
- **List parameters.** A parameter type for a list of values with `min_items`/`max_items` and an item type, bound so
  an index still serves it (`= ANY(:ids)` on PostgreSQL, an expanded `IN (...)` elsewhere). Today the types are
  `int`, `float`, `str` and `bool`; 1-100 owner ids or 500 record UUIDs go in as a JSON string unpacked with
  `JSON_TABLE` or `string_to_array`, which costs the index on MySQL.
- **A cursor to resume from on the last page.** `X-Next-Cursor` is given only while more rows follow
  (`result.has_more`), so a client that has read the whole feed has no cursor to send next time for what changed
  since; it has to keep its own `since` parameters. Give the last row's cursor on every page, with `hasMore` said
  separately (a header, or `Link rel="next"` only while more follow). **Changes what `X-Next-Cursor` means - decide
  before rc1**; the data plane serves the same pages and must match.
- **Gzipped request bodies.** Decompress `Content-Encoding: gzip` on POST bodies, with `QUERYAPIGATE_MAX_REQUEST_BYTES`
  applied to the decompressed size (a gzip bomb), in Python and the data plane. Batches from phones on metered
  networks are where it pays.
- **A `page_size` over the maximum clamped, not refused.** Today it's `400 invalid_paging`; a sync client asking for
  500 when the server allows 200 would rather get 200. **A behaviour change - decide before rc1** (or opt-in).
- **Errors a query can name.** A way for a saved query to answer a business code (`ALREADY_HARVESTED`,
  `LAND_LIMIT_EXCEEDED`) - for example a declared mapping from a database error or a `RAISE`/`SIGNAL` message to a
  `code` - instead of the generic database-error answer.
- **Partial results across owners.** When one owner's rows fail, return the others' with a `failed` list naming the
  owners and a code, rather than failing the call. Probably a batch-read form of the first item rather than a feature
  of its own.
- **Uploads by reference.** A presigned, resumable upload to a connection's bucket, answering a storage key the
  record then carries (`uuid`, `key`, `sha256`, `size_bytes`, `mime`); stored once per attachment UUID. Today files
  are read-only (#75); uploads go to the bucket directly.

**Not gaps:** custom paths like `/api/v1/<app>/<resource>/batch-upsert` are a reverse proxy's mapping onto `/q/<name>`
([how-to 23](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/23-put-it-behind-a-reverse-proxy.md)); indexes and `EXPLAIN` are the DBA's.

**Who it helps:** teams building mobile and offline-first apps on QueryAPIGate. **Notes:** list parameters, the
last-page cursor and gzipped bodies are small; batched writes need an ADR - the envelope, per-item transactions, how
`Idempotency-Key` and the data plane apply, MCP's equivalent. The last-page cursor and clamping are the two that
change today's behaviour.

## 110. A cache server per query

**Status: proposed in [ADR 0037](documentation/adr/0037-cache-server-per-query.md) (2026-12-11), not built.** Today one
`QUERYAPIGATE_REDIS_URL` holds every cached response, for the whole server. That keeps a hot API's small responses on
the same server as a few large analytics results, which can evict them, and gives a team no way to use its own server.

- **Named cache servers** kept in the store and added from Integrations → Cache, without a restart.
  Passwords are references or encrypted, as a connection's are.
- **`cache_server` on a query version,** beside `cache_ttl`, changed in place. It is chosen in the Cache tab and in API
  Designer, and absent means the server-wide default.
- **Python and the data plane** each keep a client per server. Each server fails on its own, and a failure is a miss.
- **Live queries' counters live beside the entries,** and a signal reaches every server.
- **Rate limits stay** on the server-wide URL.

**Who it helps:** deployments whose cached queries differ in size and heat, and teams that run their own Valkey,
Dragonfly or Redis. **Notes:** experimental at first; the ADR lists what to measure before it is accepted, and three
open questions.

## 111. Import a dbt project

**Status: proposed in [ADR 0038](documentation/adr/0038-dbt-import.md) (2026-12-12), not built.** Many data teams keep
their SQL in dbt. Today an API over dbt's tables is written again in QueryAPIGate, away from the dbt project, without
`ref()`, and dbt's descriptions are copied by hand.

- **`queryapigate import-dbt CONNECTION target/manifest.json`** reads the manifest `dbt compile` writes (dbt Core or
  dbt Cloud) and writes a configuration file; `config diff` and `config apply` then save it, as with the Spring import.
- **Analyses tagged `queryapigate` become saved queries:** the compiled SQL with its `:name` parameters, typed from
  `meta.queryapigate`; description, typed result columns and masking from the analysis and its columns' `meta`.
- **dbt's model and source docs become descriptions** for agents, closing #86's open "dbt docs import".
- **Checks:** the manifest's adapter must fit the connection, and the relations it depends on must be in the
  connection's catalogue (a manifest compiled for a developer's schema is caught here).
- **`DELETE /api/v1/cache/entries?query=NAME`,** so a dbt job can clear the queries over what it rebuilt.

**Who it helps:** teams on dbt, first on PostgreSQL, Redshift, DuckDB, ClickHouse and Trino; Snowflake, BigQuery and
Databricks through the experimental JDBC connection type. **Notes:** experimental at first; a spike against dbt 1.8 to
1.10 comes before it is accepted, and three open questions.

## 112. Jinja templates in saved queries

**Status: proposed in [ADR 0039](documentation/adr/0039-jinja-templates-in-saved-queries.md) (2026-12-12), not
built.** A saved query is fixed SQL, so optional filters are written `(:p IS NULL OR col = :p)`, which often stops
the database using an index; a sort order the caller picks takes one query per order; and shared conditions and
per-environment schema names are copied and edited by hand.

- **The rule:** a template decides which SQL its author wrote runs; a caller's value never becomes SQL text. Values go
  in as `:name`, as today; a parameter in `{{ }}` is refused when the query is saved.
- **Level 1, rendered when saved:** `{{ var('schema') }}` from per-workspace variables (each server's own, not
  promoted), and macro libraries (promoted with the queries). The stored SQL is plain, so every check works as today.
- **Level 2, conditional blocks:** `{% if %}` on whether a parameter was given, or on an enum or bool value. Every
  variant (at most 16) is rendered and checked at publish - masking, plan checks, same columns - and a call picks one.
- **In phases:** Level 1, then Level 2 served by Python, then variants on the data plane. Sandboxed, experimental.

**Who it helps:** anyone with optional filters or caller-chosen sorting, teams with dev, staging and production
servers, and dbt users (ADR 0038). **Notes:** Jinja2 already comes with Flask; three open questions.

## 113. Multi-query transactions

**Status: shipped (experimental) in 0.60.0, all three phases** - [ADR 0040](documentation/adr/0040-multi-query-transactions.md). A
saved query is one statement and each call its own transaction, so a form that writes a record and the rows that
point at it (a person and their contacts, an order and its lines) is atomic only through a PostgreSQL writable CTE, a
stored procedure or a trigger. Otherwise it takes several calls, and a failed child leaves the parent behind.

- **Steps:** a query version holds up to 16 statements on its connection instead of one `sql`, run in order in one
  transaction, committed only if all succeed. Callers see one API, as today.
- **Values:** the call's parameters (`:full_name`), a column of an earlier step (`:person.id`), and each item of a
  list (`:contact.kind`), all bound by the driver.
- **Lists of objects:** a list's `items` can have fields, each with parameter rules, checked before anything runs.
- **`for_each`:** a step runs once per item, batched where the driver can.
- **In phases:** `/q/` and async jobs on PostgreSQL, MySQL/MariaDB, SQLite and DuckDB; then MCP, approval and the
  Console; then JDBC. Experimental.

**Who it helps:** anyone capturing forms with related tables, on any database with transactions, without moving the
logic into procedures or triggers. **Notes:** builds on agent writes' transactions (ADR 0008).
The ADR keeps a reference of the ways to insert today.

## 114. Administrator data scopes

**Status: proposed in [ADR 0041](documentation/adr/0041-administrator-data-scopes.md) (2026-12-14), not built.** An
administrator's data role reaches every connection of each workspace where they hold it: a developer meant for the
`orders` database can also query `hr`. Today the only limits are a workspace per boundary or the database's own users.

- **A scope per administrator and workspace:** `connections` (by name, deny by default), optional `tables` (checked
  like a key's `allowed_tables`) and `writes`. Not for owners, nor the shared key.
- **Reach from the grant fields, never from `admin`:** the `admin` short-circuit leaves `can_use()` and its siblings;
  unscoped administrators keep full reach through `ALL_CONNECTIONS`.
- **Every `/api/v1` operation gets a scope rule** (`checked`, `filtered`, `refused`, `unscoped`), with a test that fails
  while one is missing. Changing connections and applying configuration files are refused while scoped.
- **No granting beyond the scope:** keys and roles a scoped admin makes stay within it; saved SQL is checked against
  its tables when saved.
- **In phases, experimental:** the server, then the Console's editable Data access tab, then masking on a scope.

**Who it helps:** teams that want IAM-style limits on who may query which database, without a workspace per
boundary. **Notes:** six open questions; needs a security review before it graduates.

## 115. Record ingest to object storage

**Status: proposed in [ADR 0042](documentation/adr/0042-record-ingest-to-object-storage.md) (2026-12-15), not built.**
An app's users post records at high volume, and the team wants them in its own object storage (SeaweedFS, or any S3).
Today they go through PostgreSQL: a saved write query, then an incremental export to Parquet. That works, and stays the
recommendation for most teams, but the database grows with records it only passes on.

- **A dataset:** a named place to post records to, with rules for each field and a destination.
  `POST /ingest/datasets/<name>` takes one record, an array or NDJSON.
- **Saved means in object storage:** posts are batched for up to 50 ms and answered after the batch is written. The
  server keeps nothing, and storage being down is a `503`.
- **Compaction to Parquet** about once a minute, under a lease, from a recorded plan, so a crash can't store a batch
  twice.
- **At least once:** clients retry. An optional `id_field` drops repeats within a file.
- **A grant of its own** (`datasets`), metrics and a backlog alert instead of a history row per post.
- **In phases, experimental:** the server, the Console, then the Rust data plane, which is where high volume at one
  record per post would come from.

**Who it helps:** teams collecting events or readings from many users into their own storage. **Notes:** the peak rate
decides whether it's worth building; erasing one person's records from files is hard; seven open questions. Files,
rather than records, are #109's uploads by reference.

## 116. A gRPC API

**Status: parked 2026-12-15.** Not before 1.0, and after it only when a real team asks. The idea was to serve saved
queries over gRPC beside REST and MCP.

**Why it's parked:**

- **Little speed to gain on lookups.** The data plane answers one in roughly 0.1-0.7 ms, and little of that is JSON. In
  a quick test in Python with made-up rows, decoding one row took 0.4 µs as Protobuf and 2.0 µs as JSON.
- **Large results already have better options.** 10,000 rows were 1.26 MB as JSON and 0.60 MB as Protobuf, but 165 KB
  and 156 KB once gzipped, and bulk reads can be Parquet.
- **It fits saved queries badly.** gRPC clients are generated from a fixed contract, while APIs here are created and
  changed on a running server, so a publish could mean a new `.proto` and new client code. Typed clients can already
  be generated from `/openapi.json`.
- **Browsers can't call it directly.** They need gRPC-Web, usually with a proxy.
- **It's another front door to keep safe.** Keys, workspaces, limits, masking and history would all have to hold there
  too, with the parity test REST and MCP have.

**What would reopen it:**

- **A team that can't use REST.** Start with reading saved queries only, in the Rust data plane, with the `.proto`
  generated from the typed result columns (ADR 0034).
- **Record ingest (#115) at very high volume,** where long-lived streams suit the work.
- **Analytics clients moving millions of rows.** That points to Arrow Flight SQL, which runs on gRPC and has ODBC and
  JDBC drivers, rather than a gRPC API of our own. Arrow output over HTTP (#81) is the smaller first step.

**Who it helps:** companies whose internal services speak only gRPC. Today they can put a small gRPC service of their
own in front of the REST API.

## 117. Review before publish

**Status: proposed in [ADR 0043](documentation/adr/0043-review-before-publish.md) (2026-12-15); only its
first phase is built.** Every developer can publish their own work. Teams that publish data to partners want a second
person to look first.

- **First, record what was live: done 2026-12-15** (schema 26). A draft skipped by a newer published version was never
  live, yet any key granted the query could run it with `?version=`, and deleting the live version could make it live.
- **`require_review` on a workspace,** off by default. A version goes live after a named owner or admin, who didn't
  write it or ask for the review, approves exactly that content.
- **Every way to publish goes through one check:** publishing, saving with `publish`, collection import, exposing to
  agents. Going back to a version that was live, and taking an API down, need no review.
- **Emergencies:** an owner may publish without a review, with a reason, an audit entry and an alert.
- **A badge that is earned:** who approved it and when in the Console, only the date in `/catalog`.

**Who it helps:** teams that publish to partners or work under change control, without putting every author in Git.
**Notes:** five open questions, the first being whether developers may review each other. Pull requests with
`QUERYAPIGATE_CONFIG_LOCKED` (guide 55) cover part of this today.
