# How to diagnose and tune the connection pool

**Time:** 15 minutes. **You'll end up with:** an understanding of how many connections QueryAPIGate opens to your
database, numbers to check that against, and the two settings that change it.

## How it works

For PostgreSQL, MySQL, ClickHouse, DuckDB, H2 and JDBC connections, QueryAPIGate keeps database connections open
after a request and reuses them for the next one, instead of connecting every time. (SQLite files are opened per
request - there's nothing to pool.)

| Setting | Default | Meaning |
|---|---|---|
| `QUERYAPIGATE_POOL_SIZE` | `8` | idle connections kept **per connection** (per distinct set of connection details); `0` turns pooling off |
| `QUERYAPIGATE_POOL_IDLE_TIMEOUT` | `300` | seconds an idle connection may wait for reuse before it's closed |

The important detail: **the pool limits idle connections, not concurrent ones.** Each request in progress uses its own
connection; how many run at once is limited by the server's threads - 8 in the Docker image's gunicorn.

## What it looks like - measured

QueryAPIGate under gunicorn as the Docker image runs it (1 worker, 8 threads), against a PostgreSQL 16 container. 20
queries of `SELECT pg_sleep(0.5)` sent at once; connections counted in PostgreSQL's `pg_stat_activity`:

| | During the burst | Afterwards (idle) | `SELECT 1`, median |
|---|---|---|---|
| `QUERYAPIGATE_POOL_SIZE=5` | 8 | 5 | 1.8 ms |
| `QUERYAPIGATE_POOL_SIZE=0` | 8 | 0 | 6.6 ms |

- During the burst, **8** connections - one per thread; the other 12 requests waited for a thread, not a connection.
- Afterwards, the pool kept **5** and closed the other 3. With the default of 8 - one per thread - it keeps all 8, so
  a busy server never closes a connection only to open another for the next request.
- Without the pool, every request paid for a new connection: about 5 ms more here, on the same machine. Over a network,
  with TLS and authentication, it's typically tens of milliseconds.

`/metrics` shows the idle count - `queryapigate_pool_idle_connections 5` after the burst - and the Grafana dashboard
has a panel for it ([guide 35](35-wire-up-prometheus-and-grafana.md)).

## Idle timeout: lazy, not swept

With `QUERYAPIGATE_POOL_IDLE_TIMEOUT=4`, five idle connections were **still open 6 seconds later**. The next request
closed the expired ones and reused one: `pg_stat_activity` then showed 1. Expired connections are closed when the
pool is next used, not by a background timer - so a server that goes completely quiet keeps its idle connections
until traffic returns. If your database or a firewall drops idle connections sooner than that, it's handled: a
connection idle for more than a few seconds is checked before reuse, and a dead one is replaced.

## Sizing it

The most connections QueryAPIGate holds to one database is roughly:

- **busy:** one for each call running at that moment, so at most `C` per process - its request threads
  (`QUERYAPIGATE_THREADS`, 8) plus its job workers (`QUERYAPIGATE_JOB_WORKERS`, when jobs are on). A streamed export
  holds a request thread, so it is already counted;
- **idle:** up to `P` (`QUERYAPIGATE_POOL_SIZE`, which follows the thread count unless you set it) for each *distinct
  setting*: another connection to the same database, another `database` picked for it, and read-only and read-write
  calls each keep a pool of their own.

With `K` such settings in use, count for each kind of process:

| Process | Connections to one database, at most |
|---|---|
| each API server | `C + (K − 1) × min(P, C)` |
| each data plane | `QUERYAPIGATE_DATAPLANE_POOL_SIZE` (16) for each connection: it runs reads only |
| each `queryapigate mcp` | the same, with `C` its `QUERYAPIGATE_THREADS` |
| each `queryapigate events` | the same, with `C` the live queries it runs at once |
| each scheduled `queryapigate export` | 1 |

Multiply by how many of each you run - plus one API server while a rolling upgrade replaces them - and keep the total
below the database's `max_connections`, leaving room for everything else that uses it. An example: three API servers
with 8 threads, one connection used both ways (`K` = 2), and one MCP server: 4 × (8 + 8) + (8 + 8) = 80. With the data
plane on, 4 × 16 more - where a smaller `QUERYAPIGATE_DATAPLANE_POOL_SIZE`, or a pooler such as PgBouncer in front of the
database, is usually the better answer than a larger `max_connections`.

## Capping one connection's concurrency

The settings above size the pool as a whole. One *connection* can also set its own cap - `max_connections`, in the
connection's definition (the API, or the Console's connection form) - on how many queries may use it at once:

~~~bash
curl -X PATCH http://127.0.0.1:5000/api/v1/connections/reporting-db -H 'X-API-Key: admin' \
  -H 'Content-Type: application/json' -d '{"max_connections": 10}'
~~~

A query that would be the 11th gets `503 pool_exhausted` (`Retry-After: 1`) rather than opening another socket - so a
burst against one database can't exhaust its server-side connection limit or starve other connections. Read-only and
read-write calls to that connection share the one count, and it is a per-process cap, like the pool itself: with
several QueryAPIGate processes, each enforces it on its own. It is enforced while pooling is on
(`QUERYAPIGATE_POOL_SIZE > 0`); null (or omitting it) means no cap. Use it for a database with a tight connection
budget, or one connection you want to keep from crowding out the rest; leave it unset otherwise and let the thread
count bound concurrency.

Symptoms and what to change:

| You see | Likely cause | Change |
|---|---|---|
| Latency rises with traffic, CPU is low, `queryapigate_active_queries` sits at the thread count | requests are queuing for threads | more threads, `QUERYAPIGATE_THREADS` (see [Tune a deployment for throughput](63-tune-a-deployment-for-throughput.md)) |
| "too many connections" errors from the database | threads (or several QueryAPIGate processes) exceed its limit | fewer threads, a higher `max_connections`, or a pooler such as PgBouncer in front of the database |
| Every request pays connection setup; `queryapigate_pool_idle_connections` stays at 0 | pooling is off, or traffic is so sparse that connections expire | default `QUERYAPIGATE_POOL_SIZE`, longer `QUERYAPIGATE_POOL_IDLE_TIMEOUT` |
| The DBA asks why connections sit idle all night | the lazy timeout above | `QUERYAPIGATE_POOL_SIZE=1` or `2` on that server, or accept it - idle connections cost little |
| Other queries slow down while large exports run | each `?stream=true` export holds a connection for the whole download | fewer concurrent exports, or more threads |

## Good to know

- **Changes to a connection drop its pool.** Saving, editing or deleting a connection closes its idle pooled
  connections at once, so new details (a password, a host) take effect on the next request.
- **A failed or timed-out query's connection is closed**, not handed to the next request.
- **Clean hand-over:** each connection's transaction ends before reuse, so a request never sees a stale snapshot or
  another request's settings.
- **Per process:** each gunicorn worker and each QueryAPIGate process has its own pool.

## Next steps

- [Wire up Prometheus and Grafana](35-wire-up-prometheus-and-grafana.md).
- [Export a large result without running out of memory](09-stream-a-large-export.md) - streaming and connections.
- [Connection pooling reference](../documentation/DATABASE_CONNECTION_CONFIGURATION.md#connection-pooling).
