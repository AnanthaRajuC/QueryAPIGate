# ADR 0036: The data plane serves cached queries from Python's cache in Redis, and each query gets a share of the pool and the threads

- **Status:** Accepted (2026-12-04): built and measured. Through the data plane, a cached query's hits ran at 26,867
  calls a second, against 873 on Python alone, and its uncached calls cost nothing more (section 7).
- **Date:** 2026-12-04
- **Backlog:** the production test's gap 5 (2026-12-04): "one slow query hurts the rest, and the protections cost the
  fast path". [ADR 0032](0032-dataplane-rate-limits.md)'s amendment moved a query's own `max_concurrent` and
  `rate_limit` to the data plane. This moves the last of the three, `cache_ttl`, and adds the pool share the test asked
  for.

## Context

A load test on a production copy (49 Spring Data JPA methods over two MySQL databases) found two things here:

- **A cached query was always Python's.** A saved query with a `cache_ttl` sent every call back to Python, which
  serves about 300-900 calls a second on a laptop. So the setting that should make a hot query cheap took it off the
  path that serves 4-5x more. `dataplane.py` kept it, with the reason `it has a cache_ttl`.
- **A few slow calls took every connection.** In run 11, a handful of scans held all 16 of the data plane's
  connections to one database, and every other query's calls waited behind them. A query's own `max_concurrent`
  would have capped it, but that has to be set per query, and before ADR 0032's amendment it sent the query to Python.

Python's response cache (`cache.py`, `rediscache.py`) keeps an entry per call:

- **Key:** the SHA-256 of `json.dumps({name, version, connection, values, format, page, page_size, mask, workspace,
  cursor}, sort_keys=True, default=str)`.
- **Entry:** the body, its type, its own headers, an ETag (the body's SHA-256), and, with live queries on, the
  generation counters it was stored at.
- **Where:** in the process's memory, or with `QUERYAPIGATE_REDIS_URL`, a Redis hash `qag:cache:<key>` that every
  instance shares.

## Decision

### 1. Cached queries: only with Redis, in Python's own entries

The data plane reads and writes the same entries as Python, under the same keys, so there is one cache whichever
process takes a call.

- **Without Redis,** Python's cache is its own memory, which the data plane can't reach. The query stays with Python,
  and the reason says so: `it has a cache_ttl, and no Redis holds the response cache`.
- **With Redis,** a cached query's plan carries `cache`:
  - its `ttl`;
  - the key's parts that are the same for every call: name, version, connection, format, the mask's fingerprint,
    workspace;
  - the cache browser's description of it;
  - the live-query fields its entries depend on.
- **The data plane adds each call's own parts:** the values as resolved, page, page size, and a keyset cursor. It
  writes the key as `json.dumps` does: names sorted, `", "` and `": "`, ASCII only, floats as `repr()`.
- **A value it can't write so** (an integer past 64 bits, an object in a body) sends the call to Python.

The parameter vectors (`dataplane/tests/params_vectors.jsonl`) now carry Python's text for every case it resolves. The
data plane writes the same text for all 1,533 cases it binds, except 4 it can't write, which go to Python.

### 2. A hit, a miss and a 304, as Python sends them

- **The lookup comes after the rate limits and before the query's own limits,** as in Python: a cached answer doesn't
  spend a `max_concurrent` slot or the query's `rate_limit`. It is one round trip: `HGETALL`, with `HMGET` of the
  live-query counters in the same pipeline when there are any.
- **A hit:** the entry's body and type, its headers replayed, `ETag`, `Cache-Control: private, max-age=<ttl>` and
  `X-Cache: HIT`, gzipped on Python's rules.
- **A 304:** when `If-None-Match` names the ETag. It has no Content-Type, as Werkzeug drops it, and none of the
  security headers Python gives only other types.
- **A miss:** run, answered with `X-Cache: MISS`, and stored as `rediscache.set()` stores it - `HSET` and `EXPIRE` in
  one transaction - with the counters read before the query ran.
- **A hit is no run,** as in Python: nothing goes to history, and no `Executing on` line is logged. The data plane's
  runs report carries its hits (`cache_hits`), which Python counts in `queryapigate_cache_hits_total`, the request
  counters and `queryapigate_dataplane_served_total`. A miss is a run marked `"cache": "miss"`, counted in the misses.
- **Tested** in `dataplane/tests/test_cache.py`:
  - each answer through both paths, header for header;
  - an entry either process stored, served by the other;
  - the counts in `/metrics`;
  - Redis cut, and Redis absent.

  CI runs it on Redis, Valkey, Dragonfly and Garnet.

### 3. A call that asks for a plan is run

A plan is built from a run, and most of a cached query's calls aren't runs. The data plane asks for a plan at a key's
first call, every minute when the key's use is recorded (which changes the key's row, so the plan no longer fits),
and when a plan expires. Answered from the cache, each of those calls came back without one. With one hot URL, the
data plane then served almost nothing until the entry expired. The first build measured 550 calls a second through
it, against Python's own 881.

So when the paired data plane asks for a cached query's plan, with Redis, Python runs the query instead of answering
from the cache. That refreshes the entry and returns the plan: one extra database call each time the data plane needs
a plan.

### 4. When Redis fails

The call goes to Python. Python treats a failed read as a miss, and a failed write as nothing stored. Redis is left
alone for 5 seconds, as for the rate limits, and the warning now names all three uses.

### 5. A query's share of the pool

`QUERYAPIGATE_QUERY_SHARE` (default `0.5`) is how much of a connection's pool one saved query may hold at
once in a data plane process: at least one connection.

- **Over its share,** a call waits for one of its own query's connections, not for any of the pool's. A slow query's
  calls queue behind each other, and the other queries get the rest of the pool.
- **The wait** is at most 10 seconds, as long as a call already waits for any pooled connection. Then Python takes
  the call, as it does today when the whole pool is busy.
- **It's said once** in the data plane's log: `Saved query 'q' holds its share of connection 'c' in the data plane
  (8 of its 16 connections, ...)`.
- **`1` turns it off.** With a one-connection pool there is nothing to share.

It is per process, needs no Redis, and has nothing to configure per query. A query's own `max_concurrent` (ADR 0032)
is the cap across every process.

### 6. A query's share of Python's threads

Python had the same problem with threads, not connections: in runs 5 and 6 a few 20-30 s calls of one query held
its 8 threads, and every other query's p50 rose to 40-280 ms. Many calls go to Python anyway: those the data plane
can't serve, and every call without a data plane. So the same setting gives each saved query a share of a process's
request threads (`QUERYAPIGATE_THREADS`), with two differences, both because a thread that waits is a thread held:

- **Over its share, a call is refused at once:** `503 query_share`, `Retry-After: 1`. Waiting would hold the very
  thread the share keeps for the other queries.
- **Only a slow query is held to it.** A query is slow while one of its runs here has taken a second or more, and
  for a minute after one did. Otherwise a fast, hot query - the common case, and every benchmark - would see 503s
  whenever its calls filled more than half the threads, where before they only queued. A fast query is never refused.

It counts what `max_concurrent` counts: a run that reaches the database (REST, a stream, an MCP tool), not a cached
answer. A refusal is logged once per query and counted in `queryapigate_query_share_refused_total{query}`. Tested in
`tests/test_query_share.py`. Tested in `dataplane/tests/test_pool_share.py`: with a pool of 4, a slow query's
four calls run two at a time, and another query is answered beside them at once. With the share off, that answer
waits 0.7 seconds.

### 7. Measured

Measured on the same laptop, Python and the data plane from this branch on the test harness's gunicorn (one worker,
four threads), PostgreSQL 16 and Redis 7 in Docker, oha with 32 connections for 15 s a cell. This is indicative: it
isn't the pinned-core benchmark of [PERFORMANCE_V2.md](../PERFORMANCE_V2.md).

| Calls | Calls a second | p50 | p99 |
|---|---|---|---|
| A cached query's hits, Python alone | 873 | 36.5 ms | 44.6 ms |
| A cached query's hits, through the data plane | **26,867** | 1.2 ms | 2.1 ms |
| An uncached query, through the data plane (this branch) | 12,923-14,206 | 2.1-2.2 ms | 3.7-3.9 ms |
| An uncached query, through the data plane (`main`) | 12,541-14,574 | 2.1-2.2 ms | 3.7-4.3 ms |

A hit through the data plane is faster than its uncached call, since it skips the database. The uncached call's
three rounds on each build overlap: the pool share costs nothing measurable.

## Consequences

- **A cached query is served by the data plane with Redis,** about 30x Python's calls on that setup.
- **The data plane's Redis user needs more:** `~qag:cache:*` and `~qag:cache-generations`, with `+hgetall +multi
  +exec` beside the commands it had (SECURITY.md, guide 64). Without them a cached query's calls go to Python.
- **Whoever can write those keys can plant an answer** that a cached query's callers are then served. That was true
  of Python's user already; the data plane's user now holds the same power.
- **A slow query holds half the pool, and half of Python's threads, at most by default.** A deployment whose one hot
  query needs every connection at once sets the share to `1`.
- **A slow query's calls can now get `503 query_share` from Python** where before they queued behind each other and
  every other query. That is new to a client; a client that retries on 503 with `Retry-After` handles it.

## Alternatives considered

- **A cache in the data plane's own memory.** Faster still, but it's a second cache that `DELETE
  /api/v1/cache/entries` can't clear and live queries' signals don't reach, and each pod would run the query again.
  ADR 0032 decided the same for buckets.
- **Plans on hits, built without a run.** A plan needs what the run prepared: the statement as sent, the masking
  traced through the result's columns. Making those without running is a second path to keep in step; one run each
  time a plan is needed is cheap.
- **Refusing a call over its share with a 429.** The caller did nothing wrong: its query is slow. Waiting, then going
  to Python, is what the pool already does. In Python, where waiting costs a thread, the refusal is a 503: the server,
  not the caller, is out of room.
- **Holding every query to its share in Python, slow or not.** Simpler, and stricter while a query turns slow - it
  could take every thread in its first second. But a single hot API on Python alone would
  see 503s whenever its calls filled more than half the threads.
- **A share per query, set on the query.** That is `max_concurrent`, which exists. The share is the default that
  needs no setting.

## Open questions

- **A failed Redis read could run the query in the data plane,** as Python does, instead of forwarding the call. It
  isn't done because the data plane can't tell a slow Redis from a down one without the 5-second rest.
- **The share's default.** Half the pool kept a slow query's damage to half in the test, and cost nothing measured. A
  deployment with one query and a small pool may want more.
