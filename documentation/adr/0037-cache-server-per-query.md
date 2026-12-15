# ADR 0037: Named cache servers, and a saved query chooses which one holds its cached responses

- **Status:** Proposed (2026-12-11)
- **Date:** 2026-12-11
- **Backlog:** #110.
- **Builds on:** [ADR 0036](0036-dataplane-response-cache-and-pool-shares.md) (the data plane serves cached queries
  from Python's entries in Redis) and [ADR 0033](0033-live-queries.md) (live queries' generation counters).

## Context

A saved query with a `cache_ttl` keeps its responses in one place for the whole server:

- **With `QUERYAPIGATE_REDIS_URL`:** a Redis-compatible server (Redis, Valkey, Dragonfly or Garnet, all tested in CI).
  Every instance shares it.
- **Without it:** the process's own memory.

That one URL is read at startup and does four jobs:

- the response cache: `qag:cache:<key>` hashes, `rediscache.py`;
- live queries' generation counters: `qag:cache-generations`, ADR 0033;
- the shared rate limits: `ratelimit.py`, ADR 0032;
- what the data plane reads and writes for cached queries and rate-limited keys: ADR 0036.

The Console can show this now. Integrations → Data sources → Cache has a card per server, and each instance records
its cache server in the store (schema 25).

Two needs one server doesn't meet:

- **Keeping kinds of results apart.** A few large analytics responses can push a hot API's small responses out of a
  shared server's memory, since Redis evicts by memory, not by query. Running them on separate servers, each sized and
  evicting for its own kind, keeps the hot API's hit rate up.
- **A team's own server.** A team that runs its own Valkey or Dragonfly wants its queries' responses kept there.

Changing `QUERYAPIGATE_REDIS_URL` doesn't help with either: it moves every query, and needs every instance restarted
with the same value.

## Decision

### 1. Cache servers are named, kept in the store, and added from the Console

A new table, `cache_servers` (a new schema version), holds named Redis-compatible servers. Each row has:

- a `name`;
- a `url` (`redis://` or `rediss://` only);
- a `description`;
- its created and updated times.

The rules for each server:

- **Its password** is kept as a connection's is: a `${VAR}`, `${file:...}` or secrets-manager reference, or a literal
  encrypted at rest with `QUERYAPIGATE_ENCRYPTION_KEY` (ADR 0009, ADR 0015). The API never returns it.
- **The list is server-wide, not per workspace.** A cache server is infrastructure, like the store. Entries are already
  kept apart by workspace, since the workspace is part of every key.
- **Who manages it:** roles that can change server settings add, change and delete servers. A workspace owner can't
  add one, as with every server setting.
- **Using one** needs only the right to change the query.
- **Changing a server is audited:** `cache_server_created`, `cache_server_updated` and `cache_server_deleted`.
- **No restart.** Every instance reads the list from the store. Through this process, a change is seen at once; from
  elsewhere, within one metadata-cache TTL, as with a connection.
- **`default` is reserved.** It names the server-wide cache from `QUERYAPIGATE_REDIS_URL`, or the process's memory
  without it. `default` is shown in the list but can't be changed there.
- **The REST routes:** `GET`, `POST`, `PATCH` and `DELETE` on `/api/v1/cache-servers`.
  - **Deleting a server a query version uses** is refused with `409 cache_server_in_use`, naming the queries.
  - **Each listed server** carries what it says it is (`rediscache.server_name()`, cached a minute) and whether it was
    reached.

The Console's Cache cards turn from building an `.env` line into saving a server. The server-wide default keeps its
`.env` line, since it also counts the rate limits and is read at startup.

### 2. A query version names its cache server

`cache_server` sits beside `cache_ttl` in a version's fields:

- **Absent means `default`,** so every query today keeps its behaviour.
- **It changes in place,** like `cache_ttl`, through `PATCH /api/v1/queries/{name}/versions/{version}`. It doesn't
  need a new version.
- **It must name a server that exists:** `400 cache_server_not_found` otherwise. It is kept even while `cache_ttl` is
  off, so turning caching back on returns to the same server.
- **It goes wherever `cache_ttl` goes:** collection export and import, config as code (exported, imported and
  compared), the bundle, and the OpenAPI document.
  - **The servers themselves are in config as code** too, under `cache_servers`, with references for their passwords
    as connections have.
- **In the Console,** the query's Cache tab and API Designer offer a select: `Default` (with what it is: "Valkey 8.1.12
  (redis://...)" or "this process's memory"), then each named server with its product, version and reachability.

Moving a query to another server moves nothing. Its entries on the old server stay until their TTL, cleared by live
queries' signals like any others, and the cache browser shows them there. Its next miss is stored on the new server.

### 3. Python keeps a client per server, and each server fails on its own

`cacheservers.py` holds one `RedisResponseCache` per named server:

- It is made at a query's first use of the server, and remade when the server's row changes.
- `run_saved()` looks the query's server up in a dict, beside the lookup it already makes. `default` is
  `app.extensions['queryapigate_cache']`, as today.
- **A failed read is a miss, and a failed write stores nothing,** as for the default server (ADR 0036, section 4). The
  server is then left alone for 5 seconds. That rest is per server: one server down never affects the queries on
  another.
- **A new alert, `cache_server_failing`:** a named server failed in the last ten minutes. It names the server and the
  queries on it.
- **The cache browser:** `GET` and `DELETE` on `/api/v1/cache/entries` take `?server=`, and list or clear every server
  without it. Each entry says which server holds it. The Caching page groups its tiles and entries by server.
- **Metrics:** `queryapigate_cache_hits_total` and `queryapigate_cache_misses_total` gain a `server` label. Its values
  are `default` and the servers' names, few by construction.

### 4. Live queries' counters live beside the entries, and a signal reaches every server

Each server keeps its own `qag:cache-generations` hash. That keeps a hit at one round trip, `HGETALL` with `HMGET`
pipelined on the same server, as ADR 0036 measured it.

A live-query signal (ADR 0033) bumps its counters on every cache server, each in its own pipeline, in parallel. A
server that can't be reached keeps its entries until their TTL, as the default server's do today, and the warning names
it. A signal costs a round trip per server. Signals come from writes, not from reads, so this is off the hot path.

### 5. The data plane reads the same servers

The data plane already reads connections from the store and decrypts them with the same key (`store.rs`). It reads
`cache_servers` the same way:

- **Digests:** the row's digest joins the plan's, so a changed server is noticed as a changed connection is.
- **A cached query's plan** names its server, and the data plane keeps one connection manager per server.
- **What the data plane can't do sends the call to Python,** with the reason given:
  - reaching a server (`its cache server is not reachable from the data plane`);
  - reading one, as when its password is a reference only Python resolves.
- **The data plane's Redis user** needs the same keys on each named server as on the default (SECURITY.md, guide 64).
- **Tested:** `dataplane/tests/test_cache.py` gains a second server, which CI runs on all four products. Entries are
  served across processes on each; one server is cut while the other keeps serving; and a signal reaches both.

### 6. Rate limits stay on the server-wide URL

A key's rate limit and `QUERYAPIGATE_RATE_LIMIT` are one budget across every instance, so they stay on
`QUERYAPIGATE_REDIS_URL`. Named servers hold cached responses and their counters, nothing else. That makes a named
server usable without a server-wide one: a query can be cached in Valkey while the rate limits are counted per process.

### 7. Experimental

Named cache servers enter `experimental.py`:

- their routes carry `x-experimental: true`;
- Settings tags them experimental;
- the log warns at startup while one is in use.

Graduating needs what ADR 0017 asks:

- a release unchanged;
- the security review this decision asks for: a URL as an admin-supplied target, and the planted-answer risk below;
- the data plane's tests on all four products in CI.

### 8. To measure before it is accepted

On the setup ADR 0036 measured, with the same oha settings:

- **A cached query's hits on a named server, through the data plane,** against the same query on `default`. They
  should be equal; the dict lookup is the only addition.
- **An uncached query,** to show nothing else moved.
- **A live-query signal's cost** with one, two and four servers.

## Consequences

- **A query's cached responses can be kept apart from another's,** on a server sized and evicting for their kind, and
  a team can use its own server, all without a restart.
- **Each named server is another target the server connects to.** Only server-wide admins add one, and only `redis://`
  or `rediss://`. Like a connection, it is an outbound address an admin chooses.
- **Whoever can write a server's `qag:cache:*` keys can plant an answer** that the queries cached there serve. That
  was true of the default server (ADR 0036). Each named server's operator now holds that power for its queries, and a
  query's editor chooses whom to trust with it.
- **A signal costs a round trip per server.** A store with many servers and many writes sees that in its signal path,
  not in its reads.
- **Two caches to reason about where there was one.** The Console says which server a query uses, on the Cache tab,
  in API Designer, in the cache browser and in Connected.
- **Schema 26** adds a table, and the version field needs no migration. An older release refuses an upgraded store,
  as with every schema change.

## Alternatives considered

- **A list in the environment** (`QUERYAPIGATE_CACHE_SERVERS=name=url,...`). It is simple and fits the default's
  setup. But every instance needs the same value and a restart to change it. Instances that drift would have different
  servers under one name, the problem `instances_cache_differs` just started reporting.
- **Choosing per workspace or per collection instead of per query.** That is coarser, and the hot-versus-large split
  falls within a collection as often as between them. A workspace default could come later (open questions).
- **Counters only on the default server.** That would make a hit two round trips, to two servers, and require a
  server-wide Redis for any named one. Keeping counters beside the entries keeps a hit as ADR 0036 measured it.
- **The process's memory as a choice per query.** It is fastest for one process, but the data plane can't serve it
  (ADR 0036), and another instance's signals don't reach it. It is what `default` already is without a URL, so it
  isn't offered as a separate choice.
- **Rate limits per server.** A limit must be one budget, wherever its key's calls are cached.

## Open questions

- **A workspace's default server,** used by its queries that name none. It would let a team move everything at once.
- **Clearing the old server when a query moves,** rather than leaving its entries to their TTL. That is cheap for one
  query, but needs a scan of the server's keys, since entries aren't indexed by query.
- **A server's role in `/ready`.** Today a failing default Redis makes `/ready` report `degraded`, still with a 200.
  A named server could be checked the same way, or left out, since its queries fall back to running and its alert
  already says it failed.
