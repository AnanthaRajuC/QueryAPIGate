# Benchmarks

Four scripts, each answering one specific question against real databases, one dialect at a time. None of
this is wired into CI - it is run manually, on demand, before a release or when a driver changes, never on
every push/PR (a memory/timing measurement on a shared CI runner is exactly the kind of thing that's flaky,
and pulling database images on every push would slow down every PR for something that only needs checking
occasionally).

| Script | Question | Needs a concurrent client? |
|---|---|---|
| `run.py` | Buffered vs. streamed: memory and latency for one large flat `SELECT` | No |
| `latency.py` | General API overhead: p50/p95/p99 for a small `GET /q/<name>`/`POST /execute_sql` call | No |
| `pooling.py` | How throughput and latency change as concurrent callers increase relative to the pool | Yes |
| `caching.py` | Cache hit vs. miss latency delta for a `cache_ttl`-carrying saved query | No |
| `oltp.py` | Two git refs side by side on PostgreSQL OLTP: throughput, latency against load, scale-out, where the time goes | Yes |
| `tpcc_mysql.py` | Several git refs on MySQL with TPC-C data split into six databases: per-user cross-database joins, direct against through the gateway | Yes |
| `live.py` | Live queries (ADR 0033): what a re-run costs, how many groups one events server keeps fresh, delivery lag to 1,000 streams, `/q/` while re-runs happen, ingest throughput | Yes |
| `steps.py` | Query steps (ADR 0040): a record and N children saved in one call, against a writable CTE and N + 2 separate calls | No |

Shared plumbing (`common.py`): a real queryapigate subprocess hit over real HTTP - not the Flask test
client, so there's an actual separate OS process whose RSS (`/proc/<pid>/status`) can be sampled, the same
way a user would actually experience it - and a native driver connection for fast seeding (seeding a million
rows through `/execute_sql` would itself dominate the clock, so setup uses each driver directly; see
`dataset.py`'s own docstring).

## Why not a standard benchmark (TPC-H, sysbench, ...)?

TPC-H/TPC-DS benchmark a query engine's join and aggregation performance - not what any of these scripts
measure. `dataset.py` builds one small, purpose-built table (`bench_data`: `id INT`, `payload` a string) in
the spirit of sysbench's simple synthetic tables, rather than adopting a schema designed to stress a query
planner none of this touches. Content is deterministic (not random), so seeding is fast and a run is
reproducible.

## Common methodology

- **One dialect at a time, sequentially, in its own process.** Noisy neighbors (another DB container
  competing for the host's CPU/disk/page cache) and a dirty baseline (a previous run's memory still resident
  in the same process) both showed up as real distortion during manual testing before `run.py` existed - see
  the git history of `runners.py`'s driver docstrings for what that looked like.
- **Absolute numbers are machine-specific; the shape is the portable claim.** "Peak RSS delta stays flat as
  rows grow" survives a different machine - a specific megabyte figure doesn't. Read the numbers here as
  illustrative of the shape, not as a promise about any particular deployment's performance.
- Needs a reachable database. sqlite and duckdb need nothing extra (a scratch file is created automatically);
  the others read the same `QUERYAPIGATE_IT_*` JSON connection env vars `tests/test_integration.py` uses:

  ~~~bash
  export QUERYAPIGATE_IT_MYSQL='{"host": "127.0.0.1", "port": 3306, "user": "root", "password": "pw", "database": "it"}'
  ~~~

Each script writes its own `benchmarks/results/<prefix>-<dialect>-<date>.md` and prints the same report to
the terminal. Commit the result files that matter so the numbers stay checked in and dated - a benchmark
nobody has rerun in six months is worse for credibility than no benchmark at all if it's read as current.

---

## `run.py` - buffered vs. streamed

Two independently-controlled knobs: **row count** (`--rows`, default 1,000,000) and **row width** (`--widths`,
`narrow` ~40 bytes or `wide` ~480 bytes). The "buffered" comparison needs `QUERYAPIGATE_MAX_PAGE_SIZE` raised
for the run - by design, you cannot normally request 1,000,000 rows in one page; the server is started with
the cap raised specifically so the comparison point exists at all. That is itself part of the finding:
without streaming, matching what streaming gives you for free means disabling the safety limit that protects
you from doing this by accident. N=5 repeats per scenario (`--repeats`); the report shows median, min and max.

~~~bash
python benchmarks/run.py mysql
python benchmarks/run.py mysql --rows 100000 --widths narrow --repeats 3   # a smaller, faster run
~~~

### Results

| Dialect | Last run | Notes |
|---|---|---|
| MySQL | 2026-09-24 | Memory flat regardless of row width (~0MB streamed vs. 337-988MB buffered); streaming is 2-4x slower in latency than buffered for the same data - see [results/mysql-2026-09-24.md](results/mysql-2026-09-24.md) |
| PostgreSQL | 2026-09-24 | Memory flat regardless of row width (~0MB streamed vs. 352-928MB buffered); streaming is 2-5x slower in latency than buffered for the same data - see [results/postgres-2026-09-24.md](results/postgres-2026-09-24.md) |
| ClickHouse | 2026-09-24 | Memory flat regardless of row width (~0MB streamed vs. 348-1233MB buffered); streaming is 2-5x slower in latency than buffered for the same data - see [results/clickhouse-2026-09-24.md](results/clickhouse-2026-09-24.md) |
| SQLite | 2026-09-24 | Memory flat regardless of row width (~0MB streamed vs. 333-1034MB buffered), matching the network dialects despite no special unbuffered-cursor code - just the same fetchmany() loop, relying on SQLite's naturally incremental cursor; streaming is 2-4x slower in latency than buffered - see [results/sqlite-2026-09-24.md](results/sqlite-2026-09-24.md) |
| H2 | 2026-09-24 | Memory flat regardless of row width (~0MB streamed vs. 206-1062MB buffered); latency pattern *reverses* by width - streaming is slower for narrow rows (24.7s vs 19.9s) but faster for wide rows (54.0s vs 65.1s), unlike every other dialect - see [results/h2-2026-09-24.md](results/h2-2026-09-24.md) |
| DuckDB | 2026-09-24 | Streamed memory reduced (~7-81MB vs. 344-1076MB buffered) but not flat like the others - matches the documented finding that DuckDB materialises the whole result during execute() before the first fetch; fastest dialect overall (no network) - see [results/duckdb-2026-09-24.md](results/duckdb-2026-09-24.md) |

---

## `latency.py` - general API latency (BACKLOG #25)

`run.py` only measures latency at the 1M-row large-export scale. This answers the common-case question
instead: for a small `GET /q/<name>` or `POST /execute_sql` call against a **fixed, tiny** table (100 rows,
narrow width), how much overhead does queryapigate itself add on top of the database's own query time -
parameter binding, the SQL guard, rate-limit/permission checks, response serialization? `health` never
touches a database at all, as a floor for pure HTTP/WSGI overhead to compare the other two scenarios against.
200 sequential requests per scenario by default (`--requests`), after a 10-request warmup; p50/p95/p99 are
computed from the full sample.

~~~bash
python benchmarks/latency.py mysql
python benchmarks/latency.py mysql --requests 500
~~~

### Results

| Dialect | Last run | Notes |
|---|---|---|
| MySQL | 2026-09-30 | `health` p50 1.4ms; `GET /q/<name>` p50 6.4ms; `POST /execute_sql` p50 4.1ms - the saved-query path costs ~2ms more than ad-hoc SQL at this scale (lookup + versioning + parameter resolution) - see [results/latency-mysql-2026-09-30.md](results/latency-mysql-2026-09-30.md) |
| ClickHouse | 2026-09-30 | `health` p50 2.3ms; `GET /q/<name>` p50 8.7ms; `POST /execute_sql` p50 6.3ms - same ~2ms saved-query overhead pattern as MySQL, on top of ClickHouse's own higher per-call latency - see [results/latency-clickhouse-2026-09-30.md](results/latency-clickhouse-2026-09-30.md) |

---

## `pooling.py` - connection pooling under concurrency (BACKLOG #25)

**Read `pool.py`'s own module docstring first**: this pool only bounds *idle* connections kept around - it
does not cap concurrent connections, so there is no "wait time when the pool is exhausted" to measure the
way a traditional bounded pool would have. What this script measures instead: a thread-per-caller client
(real threads, not asyncio, so the client side genuinely overlaps requests) fires `GET /q/<name>` in a tight
loop for a fixed window (`--window`, default 3s) at each concurrency level (`--levels`, default
`1,5,10,20,50`), against a server started with a fixed `QUERYAPIGATE_POOL_SIZE` (`--pool-size`, default 5 -
matching `config.DEFAULT_POOL_SIZE`). `queryapigate_pool_idle_connections` (`GET /metrics`) is sampled every
200ms during each window to show the idle-pool hit rate alongside throughput and p50/p95 latency.

~~~bash
python benchmarks/pooling.py mysql
python benchmarks/pooling.py mysql --levels 1,10,50,100 --window 5
~~~

### Results

| Dialect | Last run | Notes |
|---|---|---|
| MySQL | 2026-09-30 | Throughput peaks at concurrency=5 (309 req/s) then plateaus/declines slightly through concurrency=50 (276 req/s) while p95 latency degrades sharply (44ms → 906ms); idle connections never exceed the configured pool_size=5, confirming the idle cap holds under load - see [results/pooling-mysql-2026-09-30.md](results/pooling-mysql-2026-09-30.md) |
| ClickHouse | 2026-09-30 | Same shape as MySQL: throughput roughly flat ~270-305 req/s from concurrency=5 onward, p95 latency climbs from 42ms to 854ms; idle connections again capped at pool_size=5 - see [results/pooling-clickhouse-2026-09-30.md](results/pooling-clickhouse-2026-09-30.md) |

At concurrency=1, idle connections spend almost no time actually idle (0-1) despite a pool_size of 5 - a
single caller with no think-time between requests keeps its one connection perpetually checked out rather
than returning it to the idle pool, which is a real, expected shape given `pool.py`'s design, not a bug in
this benchmark.

---

## `caching.py` - cache hit/miss performance (BACKLOG #25)

Opt-in saved-query response caching (`cache_ttl`, see [Response
caching](../documentation/API.md#response-caching)) has only ever been tested for correctness
(`tests/test_queryapigate.py`), never benchmarked for the performance claim it exists to deliver. A saved
query with `cache_ttl=2s` is called every 200ms for 4 TTL windows (40 calls); each response's real `X-Cache`
header classifies it as a hit or miss, rather than assuming from timing. A same-shape query with no
`cache_ttl` set at all gives a baseline query cost, isolating "a miss still runs a real query" from "a miss
also has to write the cache."

~~~bash
python benchmarks/caching.py mysql
~~~

### Results

| Dialect | Last run | Notes |
|---|---|---|
| MySQL | 2026-09-30 | Hit 5.8ms vs. miss 14.2ms median (2.5x); baseline query cost with no caching at all: 6.8ms - a miss costs *more* than the uncached baseline (query + cache write), which is the expected shape - see [results/caching-mysql-2026-09-30.md](results/caching-mysql-2026-09-30.md) |
| ClickHouse | 2026-09-30 | Hit 6.9ms vs. miss 12.5ms median (1.8x); baseline query cost with no caching at all: 5.2ms - same shape as MySQL - see [results/caching-clickhouse-2026-09-30.md](results/caching-clickhouse-2026-09-30.md) |

See `results/` for the full reports.

---

## `oltp.py` - two builds side by side on PostgreSQL

The method and the results are in
[documentation/PERFORMANCE_V3.md](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/PERFORMANCE_V3.md).
Unlike the scripts above, it starts its own database - a pinned `postgres:16` with pgbench's schema at scale 100 -
and puts each part on its own cores: gunicorn with `taskset`, the database and the load generator (oha, in Docker)
with `--cpuset-cpus`. It compares two git refs, exported with `git archive` (`--base`, default v0.41.0; `--head`,
default `origin/main`; and the head with `QUERYAPIGATE_METADATA_CACHE_TTL=5`). Every comparison is interleaved, in an
order rotated each round, 5 rounds per cell.

~~~bash
pip install -e ".[server,postgres,flow]" py-spy
python benchmarks/oltp.py --out /tmp/qag-oltp setup all teardown   # about 3 hours 45 minutes; --smoke for a 10-minute check
python benchmarks/oltp_report.py /tmp/qag-oltp/results.jsonl       # every table, median and min-max per cell
~~~

Blocks can be run on their own (`setup env b1 b2 teardown`). Each one is described by its docstring: `b1`
throughput, `b2` single-call latency, `b3` open-loop latency against offered load, `b4` scale-out, `b5` the 60 s
cold path, `b6` the access log, `b7` a simulated network, `b8` mixed and hot-row writes, `b9` a py-spy profile,
`b10` threads, `b11` round trips per call (single-call latency at 0-2 ms of netem delay, next to psycopg2 alone).
Every run also records the gateway's, the database's and the load generator's CPU. `teardown` removes the container
together with its data volume.

The runs behind PERFORMANCE_V3.md are in `results/oltp-postgres-2026-10-23/` (session A) and
`results/oltp-postgres-2026-10-24/` (session B, which reran session A's 3-round blocks with 5). The raw access logs
are too big to commit, so session A keeps a per-second summary of them instead.

---

## `tpcc_mysql.py` - per-user queries across six MySQL databases

The method and the results are in
[documentation/PERFORMANCE_MYSQL_V1.md](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/PERFORMANCE_MYSQL_V1.md).
It shares `oltp.py`'s plumbing (pinning, rotated interleaving, CPU accounting, `/health` floors). Its `setup` starts a
pinned MySQL 8.4, loads TPC-C with [go-tpc](https://github.com/pingcap/go-tpc) (`--go-tpc PATH`), and moves the tables
into six databases, one per service. sysbench sends the same queries directly, as the baseline.

~~~bash
python benchmarks/tpcc_mysql.py --out /tmp/qag-tpcc --go-tpc ./go-tpc setup A B teardown   # about 5.5 hours
python benchmarks/tpcc_mysql_report.py /tmp/qag-tpcc/results.jsonl
~~~

`A` is blocks m1-m3 (direct baseline, throughput, single-call latency) and `B` is m4-m11 (open loop, scale-out,
threads, skew and the response cache, network and the store, round trips, a profile, the cross-database allow-list
check). `--out` must be absolute. The 2026-10-24 run is in `results/tpcc-mysql-2026-10-24/`.

---

## `live.py` - live queries under load

Live queries (ADR 0033) measured on the checkout it runs from: gunicorn, `queryapigate events`, PostgreSQL 16 and the
load each on their own cores, as `oltp.py` pins them. It plays Debezium itself - each change posted, signed, the
moment its write commits - so its lags are QueryAPIGate's share. Blocks m1 (re-run cost in a write storm), m2
(delivery lag, 1,000 streams on 100 groups), m3 (`/q/` while re-runs happen), m4 (ingest, batches of 200) and m5
(1,000 groups on one events server).

~~~bash
python benchmarks/live.py --out /tmp/qag-live setup all teardown   # about 15 minutes; --smoke for a 2-minute check
~~~

The 2026-11-16 run is in [results/live-2026-11-16/](results/live-2026-11-16/README.md).

---

## `steps.py` - a record and its children in one call

Query steps (ADR 0040) measured on the checkout it runs from: a person and N contacts saved four ways, one submit after
another over a kept-alive connection to gunicorn (one gthread worker), the server on CPUs 0-3 and the client on 8-9,
the database container pinned apart (`--cpuset-cpus 4-7`). Every variant answers with the new id; the row counts are
checked at the end.

| Variant | Calls | What it is |
|---|---|---|
| `steps_batched` | 1 | The person's insert gives its id; the contacts go as one multi-row INSERT |
| `steps_one_by_one` | 1 | The same, the contact step written as `INSERT ... SELECT` so it can't be batched |
| `cte` | 1 | One writable-CTE statement over `jsonb_to_recordset` - PostgreSQL only |
| `separate_calls` | N + 2 | Insert the person, look its id up, one call per contact - and not atomic |

~~~bash
python benchmarks/steps.py --dialect postgres   # also mysql, sqlite; --items 2,10,100 --calls 300 by default
~~~

The 2026-12-14 run (i7-12700H, AC power, `performance` profile; PostgreSQL 16, MySQL 8.4, SQLite), p50 in ms:

| N contacts | Steps, batched | Steps, one by one | Writable CTE | Separate calls |
|---|---|---|---|---|
| 2 | 1.72 / 2.57 / 2.65 | 1.67 / 2.68 / 2.71 | 1.61 | 6.28 / 7.86 / 8.50 |
| 10 | 1.85 / 2.83 / 2.70 | 2.22 / 3.31 / 2.70 | 1.86 | 20.81 / 26.23 / 27.82 |
| 100 | 3.75 / 5.18 / 4.23 | 7.87 / 10.19 / 5.14 | 2.27 | 164.63 / 223.73 / 253.47 |

(PostgreSQL / MySQL / SQLite.) One steps call is 3-4x faster than separate calls at 2 children, about 10x at 10 and 43-60x at
100, and atomic. Batching halves a step's cost at 100 items over a network (PostgreSQL, MySQL); SQLite, in-process,
gains less. The writable CTE matches steps up to 10 children and is 1.65x faster at 100: it parses one JSON value
inside the database, where steps bind 300 values. Full tables: [results/steps-postgres-2026-12-14.md](results/steps-postgres-2026-12-14.md),
[results/steps-mysql-2026-12-14.md](results/steps-mysql-2026-12-14.md), [results/steps-sqlite-2026-12-14.md](results/steps-sqlite-2026-12-14.md).
