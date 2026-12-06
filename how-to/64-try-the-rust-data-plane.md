# How to try the Rust data plane in front of `/q/`

**Time:** 10 minutes. **You'll end up with:** the data plane on your public port, serving your saved-query reads
itself, Python behind it doing everything else, and a way to see which calls it served.

The data plane is a second process, `queryapigate-dataplane`, in the Docker image beside Python. For the calls it
serves, it measured 3 to 9 times the calls a second per core of Python on its own, with p99 2 to 20 times lower
([Performance, v5](../documentation/PERFORMANCE_V5.md)). It is **stable** since 0.58
([ADR 0030](../documentation/adr/0030-shipping-the-data-plane.md)): its settings, the chart's values and
`X-QAG-Served-By` are under the compatibility promise, and a call it serves is answered as Python would answer it.
Which calls it serves may grow in a later release. It isn't in the PyPI package, and it isn't for a deployment that
needs FIPS 140 - its cryptography isn't a validated module. Its limits are in
[DEPLOYMENT.md](../documentation/DEPLOYMENT.md#a-rust-data-plane-in-front-of-q).

## What it serves, and what it leaves to Python

**On a server with OpenTelemetry tracing (`OTEL_EXPORTER_OTLP_ENDPOINT`) set, it serves nothing,** and none with
`QUERYAPIGATE_RATE_LIMIT` unless Redis is set too (below): it forwards every call. Otherwise it serves a call itself
when all of these hold, and forwards it to Python, unchanged, when any doesn't:

- a `GET` or `POST` to `/q/<name>`, answered as JSON (no `?format=`, no streaming);
- with a **scoped API key** in the `default` workspace, with no quota or `max_concurrent` of its own, and a rate limit
  only with Redis (below). Its own `query_timeout` and `max_rows` are applied as Python applies them. Administrators,
  signed-in users, MCP and other workspaces always go to Python;
- on a **PostgreSQL or MySQL** connection, for a read-only saved query with bound parameters (no `{name}` text
  placeholders, no `embed` parameters, and its own `max_concurrent`, `rate_limit` or `cache_ttl` only with Redis,
  below). The connection's password may be
  stored encrypted, which needs the same `QUERYAPIGATE_ENCRYPTION_KEY` as Python's, or as a `${VAR}` reference, read
  from the data plane's own environment under its own `QUERYAPIGATE_SECRET_ENV_VARS`, as Python reads it. A connection
  with a credentials source or a provider's reference (`${file:...}`, `${vault:...}`) stays with Python. Its TLS
  settings are followed as Python's driver follows them (below);
- behind trusted proxies (`QUERYAPIGATE_TRUST_PROXY`), with `X-Forwarded-For` and `X-Forwarded-Proto` it reads exactly
  as Python does: one line each, no quotes or empty items, `http` or `https`. A proxy's ordinary headers are;
- and Python has answered the **same call with the same key once already**. That first call gives the data plane its
  plan: the SQL to send, the masking to apply, and digests of the key, query and connection rows it was made from.
  Every later call reads those rows again and is served only while they're unchanged.

A parameter's rules are applied as Python applies them, a `pattern` included when it uses plain syntax (literals,
classes, `\d \w \s`, groups, `|`, quantifiers, `^` and a final `$`; no flags, lookaround or back-references) and the
value is printable ASCII. A value it doesn't match, or another pattern or value, goes to Python, which answers it as
before. A [list parameter](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/API.md#list-parameters)
is served too, from a JSON array or the name repeated in the query string, each item checked by the same rules. MySQL and MariaDB `BIT(n)` columns, the `bit(1)` booleans JPA and Hibernate map among them, are served as
the integers Python returns (`1`, `0`), so they need no `CAST`.

A connection's **TLS settings** are followed as libpq and mysql-connector follow them, so the data plane opens a
connection over TLS exactly when Python does, and checks what Python checks:

- **PostgreSQL:** `sslmode` `disable`, `prefer` (the default: TLS when the server offers it, and a plain connection
  if it doesn't or the handshake fails), `require`, `verify-ca` and `verify-full`; `sslrootcert` (which makes
  `require` and `prefer` verify the chain too, as in libpq), `sslcrl`, and a client certificate in `sslcert` and
  `sslkey`. A certificate is verified against `sslrootcert` only, never the public roots. Left to Python:
  `sslmode=allow`, `sslrootcert=system`, a verifying mode with no root certificate, and any connection that libpq
  would take TLS settings for from elsewhere - a `PGSSL*` variable (or `PGSERVICE`) in either side's environment, or a
  file in `~/.postgresql/` (`root.crt`, `root.crl`, `postgresql.crt`, `postgresql.key`) standing in for a setting the
  connection leaves out. The two may run in different containers, so only the connection's own settings are trusted
  to mean the same on both sides: set them on the connection.
- **MySQL and MariaDB:** TLS when the server offers it, unverified, as mysql-connector does by default;
  `ssl_disabled`; `ssl_ca` (which makes TLS required, though, as in mysql-connector, it verifies nothing alone), and a
  client certificate in `ssl_cert` and `ssl_key`. A connection with `ssl_verify_cert` or `ssl_verify_identity` stays
  with Python for now.

The certificate and key files are read from the data plane's own filesystem, at the paths the connection gives, so
mount them where Python's are. The data plane also needs a writable temporary directory (`TMPDIR`, else `/tmp`) for
the private sockets its PostgreSQL TLS goes through; the Helm chart mounts one. A client certificate must be X.509 v3 (rustls refuses v1, which `openssl x509 -req`
makes without `-extfile`); a connection with one is reported as one the data plane can't open, and stays with
Python.

Everything else - the Console, the Management API, writes, MCP, `/events`, `/metrics` - passes through to Python as if
the data plane weren't there. Every run the data plane serves is still recorded in run history, the event log and
`/metrics`.

### Rate limits, with Redis

With `QUERYAPIGATE_REDIS_URL` set, the data plane serves keys with a `rate_limit` and servers with
`QUERYAPIGATE_RATE_LIMIT` too ([ADR 0032](../documentation/adr/0032-dataplane-rate-limits.md)), and saved queries with
their own `rate_limit` or `max_concurrent`. It counts them in Python's own buckets and concurrency slots in Redis, with
Python's scripts, so a key or a query has one budget whichever process takes its call, across every pod. Its 429s are
Python's, header for header (`query_rate_limited` and `query_busy` for a query's own), and they count in `/metrics` and
the rate-limit alerts as Python's do. A query's `max_concurrent` also caps how many of the data plane's connections it
can hold at once: a slow query capped at 2 leaves the rest of the pool to the others. Without Redis or a cap, each
query may hold half of a connection's pool at most (`QUERYAPIGATE_QUERY_SHARE`, below), so a slow one's
calls wait for each other, not every other query's.

It serves saved queries with a `cache_ttl` from Python's own response cache in Redis
([ADR 0036](../documentation/adr/0036-dataplane-response-cache-and-pool-shares.md)): the same entries, under the same keys,
so an answer either process stored serves both, and a hit, a miss and a `304` are Python's, header for header. A hit
costs one Redis round trip and no database call; a miss, one more round trip to store it. Hits and misses count in
`/metrics` as Python's do, and live queries' changes make an entry a miss here too.

- **Without Redis, limited calls stay Python's.** Each process would otherwise count its own budget.
- **If Redis fails,** the data plane forwards limited calls to Python for 5 seconds at a time. Python counts them
  in Redis, or in its own memory with its *Rate limits are counted per instance* alert. A limit is never lifted.
- **It reads `redis://`, `rediss://` and `unix://` URLs without a query string or fragment.** For any other, limited
  calls stay Python's. It verifies a `rediss://` server's certificate and host name against the system's CAs.
- **Its Redis user can be one that only counts limits and keeps cached answers:** the scripts, and the commands they
  run, on `qag:ratelimit:*` and `qag:running:*`, and the cache's on `qag:cache:*` and `qag:cache-generations`. For
  example: `ACL SETUSER dataplane on >secret ~qag:ratelimit:* ~qag:running:* ~qag:cache:* ~qag:cache-generations
  +evalsha +script|load +time +hmget +hset +expire +zremrangebyscore +zcard +zadd +zrem +hgetall +multi +exec`, and
  `+select` if the URL names a database other than 0. Without the cache's keys and commands, a cached query's calls
  go to Python. Python's user needs more: it also keeps quotas there, and lists and clears the cache.
- **Each limit counted is one Redis round trip a call:** about 50 µs on loopback, measured, plus the network's own
  round trip to Redis. A limited key still served 4.4 times Python's calls a second per core
  ([measured](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/benchmarks/results/dataplane-rate-limits-2026-11-01/README.md)).

## 1. With the Helm chart

One value: each API server pod gets a second container from the same image, which takes the pod's port, and Python
moves to the pod's loopback. The chart makes the secret the two share, and keeps it across upgrades.

```yaml
dataplane:
  enabled: true
  resources:
    requests: {cpu: 500m, memory: 64Mi}
    limits: {cpu: "2", memory: 256Mi}   # about 2 CPUs a pod without a run store - see "What to watch for"
```

```bash
helm upgrade --install qag oci://ghcr.io/anantharajuc/charts/queryapigate -f values.yaml
kubectl logs deploy/qag-queryapigate -c dataplane   # queryapigate-dataplane 0.57.0: listening on 0.0.0.0:5000, ...
```

Behind the chart's ingress it serves as above: the chart sets `QUERYAPIGATE_TRUST_PROXY=1`, and the data plane reads
the controller's `X-Forwarded-For` as Python does. With `helm template` or Argo CD, which can't see a Secret already in
the cluster, give your own: `dataplane.existingSecret`, with the secret (at least 16 characters) under `dataplane.key`.

## 2. With Docker

Two containers from the same image, the second sharing the first one's network: Python on `127.0.0.1:5001`, the data
plane on port 5000. Both need the same secret, settings and store.

```bash
export QUERYAPIGATE_DATAPLANE_SECRET="$(openssl rand -hex 32)"   # at least 16 characters; the same for both
IMAGE=ghcr.io/anantharajuc/queryapigate:0.57.0
docker run -d --name qag -p 5000:5000 -v qag-data:/data --env-file qag.env \
    -e QUERYAPIGATE_DATAPLANE_SECRET -e QUERYAPIGATE_BIND=127.0.0.1:5001 "$IMAGE"
docker run -d --name qag-dataplane --network container:qag -v qag-data:/data --env-file qag.env \
    -e QUERYAPIGATE_DATAPLANE_SECRET -e QUERYAPIGATE_DATAPLANE_LISTEN=0.0.0.0:5000 "$IMAGE" queryapigate-dataplane
```

`qag.env` holds your other settings, as before. The port is published on the first container, and the image's health
check reaches both: in the shared network, port 5000 is the data plane, which passes `/health` to Python. In Compose,
the second service takes `network_mode: service:<the first>`; for the scale-out example, add
[`deploy/scale-out/docker-compose.dataplane.yml`](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/deploy/scale-out/docker-compose.dataplane.yml):

```bash
docker compose -f docker-compose.yml -f docker-compose.dataplane.yml up -d
```

On an older Docker Compose, check what an overlay gives each service with `docker compose -f docker-compose.yml -f
docker-compose.dataplane.yml config` before starting it. Two things went wrong on one in testing:

- **A healthcheck an overlay redefines may not replace the base file's.** Python moved to port 5001 but its check
  still called 5000, so it stayed `unhealthy` and the data plane, waiting on it, never started. Keep a service's
  healthcheck in one file (the example files do).
- **A `${VAR:?message}` whose message has a dash in it** was read as the text after the dash: the data plane got that
  text as its `QUERYAPIGATE_ENCRYPTION_KEY`, couldn't decrypt the connection's password and forwarded every call.
  Keep such messages free of dashes (the example files' are). Its log now says so at startup (section 3).

## 3. See it serving

Call the same saved query a few times with a scoped key:

```bash
for id in 7 8 9; do curl -s -H "X-API-Key: $KEY" "http://localhost:5000/q/customer?id=$id"; sleep 1; done
```

The answers are byte for byte what Python would send. Python answers the first, which gives the data plane its plan,
and calls go on reaching Python until it has recorded the key's use, within one flush interval
(`QUERYAPIGATE_HISTORY_FLUSH_INTERVAL`, 1 s). After that they show up in the **data plane's** log, not Python's: an
`Executing on ...` line and the request line, in Python's format. Their runs appear in run history and the Console's
live feed within a flush interval, and `/metrics` counts them as Python would.

If a call you expect to be served keeps going to Python, the logs say why, once each:

- **The data plane's**, at startup: how many of the active PostgreSQL and MySQL connections it can serve, and why not
  for each of the others - `Connection 'shop' is left to Python: its password can't be decrypted with the data plane's
  QUERYAPIGATE_ENCRYPTION_KEY`, a `${VAR}` that isn't set or allowed in its environment, TLS settings it can't follow
  as Python does. The same, at
  the first call, for a connection added later, and for one it can't open (a wrong password, a host it can't reach).
- **Python's**, at the first call it keeps: `Saved query 'orders' (version 3) is served by Python, not the data plane:
  it has a cache_ttl, and no Redis holds the response cache`, or its caller, a text placeholder, `record_parameters`,
  and so on.

`/metrics` counts both sides: `queryapigate_dataplane_served_total{connection}` the calls the data plane answered,
`queryapigate_dataplane_kept_total{query,reason}` the ones it asked Python for a plan for and didn't get. To see
which path answered a call, set `QUERYAPIGATE_DATAPLANE_SERVED_HEADER=on` on the data plane: its own answers then
carry `X-QAG-Served-By: dataplane`. A data plane from another release than Python's serves nothing, and Python logs
why once: in the image, both come from one build.

## Its settings

| Setting | Default | What it does |
|---|---|---|
| `QUERYAPIGATE_DATAPLANE_SECRET` | none: required | Shared with Python. Without it, Python gives no plans and the data plane can't start |
| `QUERYAPIGATE_DATAPLANE_LISTEN` | `127.0.0.1:5000` | Where clients connect |
| `QUERYAPIGATE_DATAPLANE_UPSTREAM` | `http://127.0.0.1:5001` | The Python server |
| `QUERYAPIGATE_DATAPLANE_THREADS` | the CPUs it may use | Tokio worker threads; a container's CPU limit counts |
| `QUERYAPIGATE_DATAPLANE_POOL_SIZE` | 16 | Connections per database it serves from, on top of Python's pool |
| `QUERYAPIGATE_QUERY_SHARE` | 0.5 | How much of that pool one saved query may hold at once: its further calls wait for one of its own connections, so a slow query can't starve the rest. `1` turns it off |
| `QUERYAPIGATE_DATAPLANE_SERVED_HEADER` | off | `on`: a call it answers itself carries `X-QAG-Served-By: dataplane`. Off, its answers are Python's to the byte |
| `QUERYAPIGATE_BIND` | `0.0.0.0:5000` in the image | Where the image's gunicorn listens: `127.0.0.1:5001` behind the data plane |

It also reads Python's own settings that change an answer or a log line, and applies them as Python does:
`QUERYAPIGATE_API_KEY`, `QUERYAPIGATE_ENCRYPTION_KEY`, `QUERYAPIGATE_MASK_KEY`, `QUERYAPIGATE_QUERY_TIMEOUT`,
`QUERYAPIGATE_MAX_PAGE_SIZE`, `QUERYAPIGATE_METADATA_CACHE_TTL`, `QUERYAPIGATE_HISTORY_FLUSH_INTERVAL`,
`QUERYAPIGATE_LOG_REQUESTS`, `QUERYAPIGATE_ACCESS_LOG`, `QUERYAPIGATE_JSON_LOGS`, `QUERYAPIGATE_SLOW_QUERY_THRESHOLD`,
`QUERYAPIGATE_HISTORY_ADHOC_SQL`, `QUERYAPIGATE_TRUST_PROXY`, `QUERYAPIGATE_HSTS_MAX_AGE`,
`QUERYAPIGATE_RATE_LIMIT`, `QUERYAPIGATE_REDIS_URL` and `QUERYAPIGATE_SECRET_ENV_VARS`. The metadata cache is
where much of its speed comes from: with `QUERYAPIGATE_METADATA_CACHE_TTL=5`, a call reuses the key, query and
connection rows it read in the last 5 seconds instead of reading the store, and a revoked key keeps working for up to 5
seconds, as it does on Python alone. With several pods, each caches on its own.

## 4. Built from the repository

Without the image: you need Rust (`dataplane/rust-toolchain.toml` names the version, and `rustup` installs it), and
the same environment, user and store for both processes.

```bash
git clone https://github.com/AnanthaRajuC/QueryAPIGate && cd QueryAPIGate
cargo build --release --manifest-path dataplane/Cargo.toml
QUERYAPIGATE_BIND=127.0.0.1:5001 gunicorn --workers 1 --worker-class gthread \
    -c python:queryapigate.gunicorn_conf 'queryapigate.app:create_app()' &
QUERYAPIGATE_DATAPLANE_LISTEN=0.0.0.0:5000 dataplane/target/release/queryapigate-dataplane
```

Build it from the same commit as the Python you run: Python serves plans only to a data plane of its own release.
Keep `127.0.0.1:5001` unreachable from outside the host: a request that reaches Python directly skips the data plane,
which is harmless, but the data plane should be the only way in.

## To stop using it

In the chart, `dataplane.enabled: false`. With Docker, stop the second container and start the first without
`QUERYAPIGATE_BIND`. Nothing is stored on the data plane's side: plans live in its memory only.

## What to watch for

- **Runs it can't record are dropped and counted** in `queryapigate_history_runs_total{outcome="dropped"}`. One Python
  worker records about 17,000 runs a second, and a data plane serves about 9,000 calls a second per CPU. Without a run
  store, keep a pod's data plane near 2 CPUs and add pods past that - held to 2, it recorded every one of 9.8 million
  runs at 16,400 calls a second
  ([measured](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/benchmarks/results/dataplane-image-2026-10-30/README.md)); with one
  ([guide 65](65-keep-runs-in-clickhouse.md)), the data plane writes its runs there itself and there's no such limit.
  More workers per pod would lift it too, but `/metrics` is kept per worker, so a scrape would see one of them.
- **The run history and event log grow with its rate.** The event log keeps every run for
  `QUERYAPIGATE_EVENTS_RETENTION_HOURS`; at tens of thousands of calls a second, that is more than a SQLite store
  should hold. Shorten it, or keep runs in ClickHouse.
- **More database connections:** each data plane opens up to `QUERYAPIGATE_DATAPLANE_POOL_SIZE` to each database it
  serves from, beside Python's pool. Count them per pod against the database's limit.
- **Writes and other forwarded calls pay one extra hop:** about 0.35 ms at p50 on the benchmark laptop.
