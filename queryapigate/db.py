"""queryapigate.db - the store for every persistent thing this app owns: connections, saved queries and their
run history, API keys, roles and the audit log - see BACKLOG #53 for the roadmap.

Two backends behind one interface, picked once per process by config.database_url():

- **SQLite** (the default): queryapigate.db in QUERYAPIGATE_HOME. One sqlite3.Connection per thread
  (threading.local), in WAL mode with a busy_timeout - SQLite's own file locking is what actually makes this
  safe across threads *and* processes on one machine.
- **PostgreSQL** (QUERYAPIGATE_DATABASE_URL): one psycopg2 connection per thread, wrapped by _PgConnection so
  every caller keeps writing the same SQL - `?` placeholders, `row['column']` / `row[0]` access, `rowcount`.
  The few SQLite-only spellings callers use are rewritten once per statement (see _pg_sql()), and the schema
  names a `rowid` column wherever callers order or trim by SQLite's implicit one. This is what lets several
  instances behind a load balancer share one store.

Every compound "read, mutate, write" is a real `transaction()`. SQLite's BEGIN IMMEDIATE takes the database's
single write lock up front, so writers never interleave; on Postgres the same guarantee comes from a
transaction-scoped advisory lock, so both backends give callers identical semantics - a read inside a
transaction can't be invalidated by another writer before that transaction commits.
"""
import contextlib
import functools
import itertools
import json
import os
import re
import sqlite3
import threading
import time

from . import config

SCHEMA_VERSION = 26  # 3: execution_history.status/key_name; 4: saved_queries.published_version;
#                    5: ad-hoc runs in execution_history (query_name/version nullable); 6: instances;
#                    7: administrators and admin_tokens; 8: destinations, exports, server_secrets;
#                    9: descriptions; 10: admin_sessions, sso_logins; 11: write_requests;
#                    12: api_keys.previous_hash/previous_expires_at; 13: usage_counters;
#                    14: audit_log.seq/prev_hash/hash, audit_chain, audit_delivery; 15: config_managed, config_applied;
#                    16: events; 17: workspaces; 18: run_store, run_writer_leases; 19: cdc_sources;
#                    20: query_result_columns; 21: idempotency_keys; 22: query_run_hours;
#                    23: jobs, webhooks, webhook_deliveries; 24: query_run_latency, query_caller_hours;
#                    25: instances.cache_url/cache_server; 26: saved_query_versions.first_published_at
#                    - see _upgrade()

_local = threading.local()
_savepoints = itertools.count(1)  # names for nested transactions' savepoints - see transaction()
_inherited: list[object] = []  # connections a forked child must neither use nor close - see connection()

_SCHEMA = """
CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);

-- Workspaces (ADR 0023): what owns connections, queries, keys, roles, destinations and exports - each name is unique
-- within its workspace. `default` holds everything a store had before schema 17, and can't be removed.
CREATE TABLE IF NOT EXISTS workspaces (
  name TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL   -- description, created_by
);
-- An administrator's role in one workspace (ADR 0023 §3), beside any server-wide role administrators.role gives.
CREATE TABLE IF NOT EXISTS workspace_members (
  workspace TEXT NOT NULL REFERENCES workspaces(name) ON DELETE CASCADE,
  admin_name TEXT NOT NULL,
  role TEXT NOT NULL,          -- owner, admin, developer or auditor (adminroles.py)
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL,  -- added_by
  PRIMARY KEY (workspace, admin_name)
);

CREATE TABLE IF NOT EXISTS connections (
  workspace TEXT NOT NULL DEFAULT 'default',  -- schema 17: every owned table's names are unique per workspace
  name TEXT NOT NULL,
  db TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  details_json TEXT NOT NULL,  -- everything else: password, host, port, user, database, example, ...
  PRIMARY KEY (workspace, name)
);

CREATE TABLE IF NOT EXISTS saved_queries (
  workspace TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  collection TEXT,
  example INTEGER NOT NULL DEFAULT 0,
  published_version INTEGER,  -- the version /q/<name> serves; NULL = not published (schema 4; see _upgrade())
  PRIMARY KEY (workspace, name)
);

CREATE TABLE IF NOT EXISTS saved_query_versions (
  workspace TEXT NOT NULL DEFAULT 'default',
  query_name TEXT NOT NULL,
  version INTEGER NOT NULL,
  uuid TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  last_modified_at TEXT NOT NULL,
  fields_json TEXT NOT NULL,
  first_published_at TEXT,  -- NULL: never live, so a draft; '': live before schema 26 recorded when (_upgrade())
  PRIMARY KEY (workspace, query_name, version),
  FOREIGN KEY (workspace, query_name) REFERENCES saved_queries(workspace, name) ON DELETE CASCADE
);

-- A saved query version's result columns and their types (ADR 0034, schema 20): derived from its SQL and the database
-- when it was described, so kept beside the version, not in its definition - a refresh rewrites it.
CREATE TABLE IF NOT EXISTS query_result_columns (
  workspace TEXT NOT NULL DEFAULT 'default',
  query_name TEXT NOT NULL,
  version INTEGER NOT NULL,
  columns_json TEXT NOT NULL,
  source TEXT NOT NULL,
  described_at TEXT NOT NULL,
  error TEXT,
  PRIMARY KEY (workspace, query_name, version),
  FOREIGN KEY (workspace, query_name, version) REFERENCES saved_query_versions(workspace, query_name, version)
    ON DELETE CASCADE
);

-- One row per run, `entry_json` holding the whole entry verbatim (connection_name/request_id/key_name/
-- status/rows/duration_ms/serialization_ms/error - whichever keys the caller actually gave, exactly as
-- given) rather than structured columns: several UI features (History, Metrics, the "requests per day"
-- chart) distinguish a key being *absent* from being present-but-null, which a JSON blob preserves for
-- free and per-column NULLs cannot. `executed_at` is pulled out as a real column since it's what every
-- ordering/capping query needs.
-- Every run of a saved query, counted by the hour (runcounts.py, schema 22): what a query's figures in the Console are
-- read from - its total, success rate and runs per day - whatever history keeps of it (its newest runs per version, or
-- a sample of them). Kept 400 days. No caller in it: counts only.
CREATE TABLE IF NOT EXISTS query_run_hours (
  workspace TEXT NOT NULL DEFAULT 'default',
  query_name TEXT NOT NULL,
  version INTEGER NOT NULL,
  hour TEXT NOT NULL,                       -- 'YYYY-MM-DD HH' in the server's time zone, as executed_at is
  runs INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  timed INTEGER NOT NULL DEFAULT 0,         -- runs with a duration, which duration_ms adds up
  duration_ms REAL NOT NULL DEFAULT 0,
  max_duration_ms REAL NOT NULL DEFAULT 0,
  counted INTEGER NOT NULL DEFAULT 0,       -- successful runs with a row count, which rows_returned adds up
  rows_returned INTEGER NOT NULL DEFAULT 0,
  last_run TEXT NOT NULL,                   -- the hour's latest executed_at
  PRIMARY KEY (workspace, query_name, version, hour),
  FOREIGN KEY (workspace, query_name, version) REFERENCES saved_query_versions(workspace, query_name, version)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_query_run_hours_hour ON query_run_hours(hour);
-- The same runs by how long each took (runcounts.py, schema 24): per hour, how many fell in each of runcounts.
-- LATENCY_EDGES_MS's buckets - what a query's latency percentiles are estimated from. Kept as query_run_hours is.
CREATE TABLE IF NOT EXISTS query_run_latency (
  workspace TEXT NOT NULL DEFAULT 'default',
  query_name TEXT NOT NULL,
  version INTEGER NOT NULL,
  hour TEXT NOT NULL,
  bucket INTEGER NOT NULL,                  -- an index into runcounts.LATENCY_EDGES_MS; its length: slower than all
  runs INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace, query_name, version, hour, bucket),
  FOREIGN KEY (workspace, query_name, version) REFERENCES saved_query_versions(workspace, query_name, version)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_query_run_latency_hour ON query_run_latency(hour);
-- The same runs by caller - a key's name, or jwt:<subject> - and the door each came through (`source`: rest, mcp,
-- export, or dataplane), per hour (runcounts.py, schema 24): a query's callers and what served it. Kept as
-- query_run_hours is, and erased with the rest of a caller's runs (history.forget()).
CREATE TABLE IF NOT EXISTS query_caller_hours (
  workspace TEXT NOT NULL DEFAULT 'default',
  query_name TEXT NOT NULL,
  version INTEGER NOT NULL,
  hour TEXT NOT NULL,
  caller TEXT NOT NULL,                     -- '' for a run without one: the shared key, the CLI
  source TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  timed INTEGER NOT NULL DEFAULT 0,
  duration_ms REAL NOT NULL DEFAULT 0,
  counted INTEGER NOT NULL DEFAULT 0,
  rows_returned INTEGER NOT NULL DEFAULT 0,
  last_run TEXT NOT NULL,
  PRIMARY KEY (workspace, query_name, version, hour, caller, source),
  FOREIGN KEY (workspace, query_name, version) REFERENCES saved_query_versions(workspace, query_name, version)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_query_caller_hours_hour ON query_caller_hours(hour);
CREATE INDEX IF NOT EXISTS idx_query_caller_hours_caller ON query_caller_hours(caller);

CREATE TABLE IF NOT EXISTS execution_history (
  query_name TEXT,   -- with version: the saved query that ran; both NULL for an ad-hoc run (/execute_sql, MCP's
  version INTEGER,   -- execute_sql), whose SQL and connection are in entry_json (schema 5)
  executed_at TEXT NOT NULL,
  entry_json TEXT NOT NULL,
  status TEXT,    -- copies of entry_json's own status/key_name, as real columns so GET /api/v1/history can filter on
  key_name TEXT,  -- them the same way on both backends (schema 3; see _upgrade())
  workspace TEXT NOT NULL DEFAULT 'default',  -- the workspace the run belongs to, ad hoc or not (schema 17)
  FOREIGN KEY (workspace, query_name, version) REFERENCES saved_query_versions(workspace, query_name, version)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_execution_history_qv ON execution_history(query_name, version, executed_at);
CREATE INDEX IF NOT EXISTS idx_execution_history_time ON execution_history(executed_at);

CREATE TABLE IF NOT EXISTS api_keys (
  workspace TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,  -- authenticate() (apikeys.py) looks a supplied secret up by this column, across every
                              -- workspace; UNIQUE gives it the index that keeps that a single lookup at any key count
  active INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT,           -- checked in Python (apikeys.is_expired()), kept a real column anyway to match
                              -- active/created_at as a plausible future "keys expiring soon" filter target
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL, -- connections, allow_writes, queries, collections, rate_limit, allowed_ips,
                               -- allowed_write_ops, created_from_role, last_used_at - everything else
  previous_hash TEXT,          -- the secret before the last rotation (ADR 0009), accepted until previous_expires_at;
  previous_expires_at TEXT,    -- indexed by _upgrade(), which also adds both to an older store
  PRIMARY KEY (workspace, name)
);

CREATE TABLE IF NOT EXISTS roles (
  workspace TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL, -- connections, allow_writes, queries, collections, rate_limit, allowed_ips,
                               -- allowed_write_ops, example - a role has no hash/active/expires_at/
                               -- created_from_role/last_used_at, so none of those become columns
  PRIMARY KEY (workspace, name)
);

-- Mirrors execution_history's own shape: entry_json holds actor/action/target/changes verbatim, for the
-- same "absent vs. present-but-null" reason execution_history documents. `timestamp` is a real column
-- since it's what every ordering/capping query needs.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  entry_json TEXT NOT NULL,
  seq INTEGER,                 -- the hash chain (auditchain.py, ADR 0012): 1, 2, 3 ... across every instance
  prev_hash TEXT,
  hash TEXT
);
-- The chain's anchor: the newest entry the rolling cap has trimmed, so the first one kept must follow it.
CREATE TABLE IF NOT EXISTS audit_chain (
  name TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL
);
-- Where each SIEM output has delivered up to, and which instance is delivering (ADR 0012).
CREATE TABLE IF NOT EXISTS audit_delivery (
  output TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  lease_until REAL,
  details_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_audit_log_timestamp ON audit_log(timestamp);

-- Every running process using this store, refreshed as it serves requests (instances.py): which are alive, on what
-- version, and whether they share rate limits through Redis. Rows of processes gone for a day are removed.
CREATE TABLE IF NOT EXISTS instances (
  id TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  pid INTEGER NOT NULL,
  role TEXT NOT NULL,
  version TEXT NOT NULL,
  shared_limits INTEGER NOT NULL,
  started_at REAL NOT NULL,
  last_seen REAL NOT NULL,
  cache_url TEXT,              -- QUERYAPIGATE_REDIS_URL, password redacted; NULL: in-process (schema 25)
  cache_server TEXT            -- what that server said it is at start ("Valkey 8.1.12"); NULL: it didn't answer
);
-- Named administrators (admins.py, ADR 0003): the people and pipelines that manage this server, each with a role.
CREATE TABLE IF NOT EXISTS administrators (
  name TEXT PRIMARY KEY,
  role TEXT,                   -- owner, admin, developer or auditor (adminroles.py), server-wide; NULL: none - only
                               -- the roles workspace_members gives them (schema 17)
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL   -- email, created_by, last_seen_at
);

-- An administrator's personal admin tokens - only each one's SHA-256 hash, looked up like an API key's.
CREATE TABLE IF NOT EXISTS admin_tokens (
  id TEXT PRIMARY KEY,         -- public, shown in lists; never the secret
  admin_name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL   -- label, last_used_at
);
CREATE INDEX IF NOT EXISTS idx_admin_tokens_admin ON admin_tokens(admin_name);
-- The Debezium Servers that tell live queries what changed (cdcsources.py, ADR 0033 §11): the connection their changes
-- are about, and the secret their posts are signed with - encrypted as a password is, with the one before a rotation.
CREATE TABLE IF NOT EXISTS cdc_sources (
  workspace TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_received_at TEXT,       -- a verified post's time, moved at most once a minute
  details_json TEXT NOT NULL,  -- connection, server_name, secret, previous_secret, previous_expires_at
  PRIMARY KEY (workspace, name)
);

-- Where exports may write (destinations.py, ADR 0004): a bucket prefix or folder, and the credentials to write there.
CREATE TABLE IF NOT EXISTS destinations (
  workspace TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  details_json TEXT NOT NULL,  -- url, storage, region, endpoint, url_style, use_ssl, account_id, user, password
  PRIMARY KEY (workspace, name)
);

-- Saved exports (exports.py, ADR 0004): a query delivered to a destination, with its incremental watermark and the
-- lease that keeps two runs of one export from overlapping.
CREATE TABLE IF NOT EXISTS exports (
  workspace TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  watermark TEXT,              -- JSON: the largest incremental value delivered so far, or NULL
  lease_until REAL,            -- epoch seconds; a run holds the export until then
  details_json TEXT NOT NULL,  -- query, params, format, destination, path, incremental, mask, skip_empty
  PRIMARY KEY (workspace, name)
);
-- Secrets the server makes for itself, shared by every instance: the key masking's `hash` action is keyed with
-- (masking.py, ADR 0005), unless QUERYAPIGATE_MASK_KEY sets one.
CREATE TABLE IF NOT EXISTS server_secrets (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- What tables and columns mean (descriptions.py, ADR 0006): one row per connection (table_name and column_name
-- empty: its notes), table (column_name empty) or column, names lower case.
CREATE TABLE IF NOT EXISTS descriptions (
  workspace TEXT NOT NULL DEFAULT 'default',  -- its connection's
  connection_name TEXT NOT NULL,
  table_name TEXT NOT NULL,
  column_name TEXT NOT NULL,
  description TEXT NOT NULL,
  source TEXT NOT NULL,        -- written (by a person) or database (imported from its comments)
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (workspace, connection_name, table_name, column_name)
);

-- Console sign-in through SSO (sso.py, ADR 0007): a signed-in administrator's session - only its ID's SHA-256 hash -
-- and the sign-ins started but not finished, each kept ten minutes.
CREATE TABLE IF NOT EXISTS admin_sessions (
  id_hash TEXT PRIMARY KEY,
  admin_name TEXT NOT NULL,
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at REAL NOT NULL,    -- epoch seconds
  details_json TEXT NOT NULL   -- via, issuer, last_seen_at
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin ON admin_sessions(admin_name);
CREATE TABLE IF NOT EXISTS sso_logins (
  state_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,  -- the sign-in is bound to the browser that started it
  nonce TEXT NOT NULL,
  verifier TEXT NOT NULL,      -- PKCE
  return_to TEXT NOT NULL,
  created_at REAL NOT NULL     -- epoch seconds
);

-- Agents' writes over MCP (agentwrites.py, ADR 0008): each one asked for, who approved or rejected it, and what it did.
-- Kept 30 days; the run's history entry and the audit entries outlive it.
CREATE TABLE IF NOT EXISTS write_requests (
  id TEXT PRIMARY KEY,
  query_name TEXT NOT NULL,
  version INTEGER NOT NULL,
  caller TEXT NOT NULL,
  status TEXT NOT NULL,        -- pending, approved, running, done, failed, rejected, expired
  created_at TEXT NOT NULL,
  expires_at REAL NOT NULL,    -- epoch seconds: approve by then, and once approved, run by then
  idempotency_hash TEXT,       -- an insert-only write's idempotency key, hashed with its caller and query
  details_json TEXT NOT NULL,  -- mode, connection, sql, arguments and their hash, the decision, the result
  workspace TEXT NOT NULL DEFAULT 'default'  -- its query's (schema 17)
);
CREATE INDEX IF NOT EXISTS idx_write_requests_status ON write_requests(status);
CREATE INDEX IF NOT EXISTS idx_write_requests_idempotency ON write_requests(idempotency_hash);
-- REST writes sent with an Idempotency-Key (idempotency.py, schema 21): the first answer, replayed to a retry. Kept a
-- day; a row still `running` past its lease was abandoned by a process that stopped.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  workspace TEXT NOT NULL DEFAULT 'default',
  caller TEXT NOT NULL,            -- who sent it: a key is the caller's own, never shared with another
  key_hash TEXT NOT NULL,          -- sha256 of the Idempotency-Key
  fingerprint TEXT NOT NULL,       -- sha256 of the request: the same key with another request is refused
  status TEXT NOT NULL,            -- running, done
  created_at REAL NOT NULL,        -- epoch seconds
  lease_until REAL NOT NULL,       -- running: taken over after this; done: when it's forgotten
  response_json TEXT,              -- done: status, headers and body (base64)
  PRIMARY KEY (workspace, caller, key_hash)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_lease ON idempotency_keys(lease_until);
-- Usage quotas (quotas.py, ADR 0011): calls and rows per caller per day or month, added to in batches.
CREATE TABLE IF NOT EXISTS usage_counters (
  workspace TEXT NOT NULL DEFAULT 'default',  -- the caller's: a key's name is unique only within it
  caller TEXT NOT NULL,        -- a key's name, or jwt:<subject>
  period TEXT NOT NULL,        -- day:YYYY-MM-DD or month:YYYY-MM, in the server's time zone
  calls INTEGER NOT NULL DEFAULT 0,
  rows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace, caller, period)
);
-- What a configuration file manages (configcode.py, ADR 0014): an object it created, changed or named. Pruning only
-- ever deletes these - never what was made in the Console or the API and no file has named.
CREATE TABLE IF NOT EXISTS config_managed (
  workspace TEXT NOT NULL DEFAULT 'default',
  kind TEXT NOT NULL,          -- connections, destinations, queries, roles, api_keys, descriptions, exports
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  file_hash TEXT NOT NULL,     -- SHA-256 of the file that last applied it
  PRIMARY KEY (workspace, kind, name)
);
-- Every configuration file applied, by its hash: QUERYAPIGATE_CONFIG_FILE is applied at startup once per file, by
-- whichever instance starts first.
CREATE TABLE IF NOT EXISTS config_applied (
  file_hash TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL,
  actor TEXT NOT NULL
);
-- The event log (events.py, ADR 0020): what `queryapigate events` streams. A run is written here in the same batch as
-- its history row (history.py) and kept for QUERYAPIGATE_EVENTS_RETENTION_HOURS. AUTOINCREMENT: an id is never handed
-- out twice, even after the newest event is swept - a client holding it would otherwise miss the one that reused it.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,          -- query.run
  source TEXT,                 -- for a run, its front door: rest, mcp, export
  occurred_at TEXT NOT NULL,
  key_name TEXT,               -- these four are what access checks and subscription filters read
  connection_name TEXT,
  query_name TEXT,
  status TEXT,
  payload_json TEXT NOT NULL,  -- the event's data: exactly as sent
  workspace TEXT NOT NULL DEFAULT 'default'  -- the run's (schema 17)
);
CREATE INDEX IF NOT EXISTS idx_events_time ON events(occurred_at);

-- The run store (runstore.py, ADR 0029): where runs, the event log and usage rollups are kept when it isn't this store.
-- No row: here. One row: ClickHouse at `location` (host, port and database - never its credentials), from event id
-- `first_id` on; `history_copied` when `queryapigate runs copy-to-clickhouse` copied this store's history there. Every
-- process checks its QUERYAPIGATE_RUN_STORE_URL against it at startup.
CREATE TABLE IF NOT EXISTS run_store (
  kind TEXT NOT NULL,
  location TEXT NOT NULL,
  first_id INTEGER NOT NULL,
  since TEXT NOT NULL,
  history_copied TEXT
);
-- Blocks of the 4,096 event ids in each millisecond, leased by the processes writing to the run store (ADR 0029 §2):
-- two writers never mint the same id. A lease lapses at expires_at (Unix seconds) unless its holder renews it.
CREATE TABLE IF NOT EXISTS run_writer_leases (
  block_start INTEGER PRIMARY KEY,
  size INTEGER NOT NULL,
  holder TEXT NOT NULL,
  expires_at REAL NOT NULL
);

-- Async jobs (jobs.py, ADR 0035, schema 23): a call to /q/ or /execute_sql sent with `Prefer: respond-async`, run later
-- by a runner thread that claims it under a lease. Its result is kept here, gzipped, for
-- QUERYAPIGATE_JOB_RETENTION_HOURS; the job itself for a week.
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,             -- job_ and 128 random bits
  workspace TEXT NOT NULL DEFAULT 'default',
  caller TEXT NOT NULL,            -- whose it is, as history names a caller: a key, an administrator, jwt:<subject>
  status TEXT NOT NULL,            -- queued, running, succeeded, failed, cancelled
  query_name TEXT,                 -- NULL for ad-hoc SQL
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  lease_until REAL,                -- running: epoch seconds its runner holds it until, renewing as it works
  attempts INTEGER NOT NULL DEFAULT 0,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  details_json TEXT NOT NULL,      -- the call, who made it (resolved again when it runs), rows, error, headers
  result BLOB,                     -- succeeded: the body, gzipped; NULL once forgotten
  result_expires_at REAL           -- epoch seconds
);
CREATE INDEX IF NOT EXISTS idx_jobs_queue ON jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_caller ON jobs(workspace, caller, created_at);
-- Outbound webhooks (webhooks.py, ADR 0035, schema 23): a workspace's subscriptions to its event log, POSTed.
CREATE TABLE IF NOT EXISTS webhooks (
  workspace TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  details_json TEXT NOT NULL,      -- url, types, filters, active, as_key, secret (encrypted), previous secret
  PRIMARY KEY (workspace, name)
);
-- Where each webhook's delivery stands: its cursor - the newest event id it is past - and the lease of the one instance
-- delivering it, as audit_delivery's.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  workspace TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  last_event_id INTEGER NOT NULL,
  lease_until REAL,
  details_json TEXT NOT NULL,      -- instance, attempts, next attempt, last error, counts, since when it has failed
  PRIMARY KEY (workspace, name)
);
"""


# The SQLite execution_history table as schema 5 defines it - what _upgrade() rebuilds an older one into.
_SQLITE_HISTORY_V5 = _SCHEMA[_SCHEMA.index('CREATE TABLE IF NOT EXISTS execution_history ('):]
_SQLITE_HISTORY_V5 = _SQLITE_HISTORY_V5[:_SQLITE_HISTORY_V5.index(');') + 2]

_PG_SCHEMA = """
CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS workspaces (
  name TEXT COLLATE "C" PRIMARY KEY,
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_members (
  workspace TEXT COLLATE "C" NOT NULL REFERENCES workspaces(name) ON DELETE CASCADE,
  admin_name TEXT COLLATE "C" NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL,
  PRIMARY KEY (workspace, admin_name)
);

CREATE TABLE IF NOT EXISTS connections (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  name TEXT COLLATE "C" NOT NULL,
  db TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  details_json TEXT NOT NULL,
  PRIMARY KEY (workspace, name)
);

CREATE TABLE IF NOT EXISTS saved_queries (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  name TEXT COLLATE "C" NOT NULL,
  collection TEXT COLLATE "C",
  example INTEGER NOT NULL DEFAULT 0,
  published_version INTEGER,
  PRIMARY KEY (workspace, name)
);

CREATE TABLE IF NOT EXISTS saved_query_versions (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  query_name TEXT COLLATE "C" NOT NULL,
  version INTEGER NOT NULL,
  uuid TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  last_modified_at TEXT NOT NULL,
  fields_json TEXT NOT NULL,
  first_published_at TEXT,
  PRIMARY KEY (workspace, query_name, version),
  FOREIGN KEY (workspace, query_name) REFERENCES saved_queries(workspace, name) ON DELETE CASCADE
);

-- A saved query version's result columns and their types (ADR 0034, schema 20): derived from its SQL and the database
-- when it was described, so kept beside the version, not in its definition - a refresh rewrites it.
CREATE TABLE IF NOT EXISTS query_result_columns (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  query_name TEXT COLLATE "C" NOT NULL,
  version INTEGER NOT NULL,
  columns_json TEXT NOT NULL,
  source TEXT NOT NULL,
  described_at TEXT NOT NULL,
  error TEXT,
  PRIMARY KEY (workspace, query_name, version)
);
-- Its foreign key to its version is added by _upgrade(): a store older than schema 17 has no versions.workspace yet,
-- and PostgreSQL checks a foreign key's columns as it creates one.
CREATE TABLE IF NOT EXISTS query_run_hours (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  query_name TEXT COLLATE "C" NOT NULL,
  version INTEGER NOT NULL,
  hour TEXT COLLATE "C" NOT NULL,
  runs BIGINT NOT NULL DEFAULT 0,
  errors BIGINT NOT NULL DEFAULT 0,
  timed BIGINT NOT NULL DEFAULT 0,
  duration_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
  max_duration_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
  counted BIGINT NOT NULL DEFAULT 0,
  rows_returned BIGINT NOT NULL DEFAULT 0,
  last_run TEXT NOT NULL,
  PRIMARY KEY (workspace, query_name, version, hour)
);
CREATE INDEX IF NOT EXISTS idx_query_run_hours_hour ON query_run_hours(hour);
CREATE TABLE IF NOT EXISTS query_run_latency (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  query_name TEXT COLLATE "C" NOT NULL,
  version INTEGER NOT NULL,
  hour TEXT COLLATE "C" NOT NULL,
  bucket INTEGER NOT NULL,
  runs BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace, query_name, version, hour, bucket)
);
CREATE INDEX IF NOT EXISTS idx_query_run_latency_hour ON query_run_latency(hour);
CREATE TABLE IF NOT EXISTS query_caller_hours (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  query_name TEXT COLLATE "C" NOT NULL,
  version INTEGER NOT NULL,
  hour TEXT COLLATE "C" NOT NULL,
  caller TEXT COLLATE "C" NOT NULL,
  source TEXT COLLATE "C" NOT NULL,
  runs BIGINT NOT NULL DEFAULT 0,
  errors BIGINT NOT NULL DEFAULT 0,
  timed BIGINT NOT NULL DEFAULT 0,
  duration_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
  counted BIGINT NOT NULL DEFAULT 0,
  rows_returned BIGINT NOT NULL DEFAULT 0,
  last_run TEXT NOT NULL,
  PRIMARY KEY (workspace, query_name, version, hour, caller, source)
);
CREATE INDEX IF NOT EXISTS idx_query_caller_hours_hour ON query_caller_hours(hour);
CREATE INDEX IF NOT EXISTS idx_query_caller_hours_caller ON query_caller_hours(caller);
-- Its foreign key to its version is added by _upgrade(), as query_result_columns' is.

-- `rowid` stands in for SQLite's implicit column of the same name: store.py breaks executed_at ties and trims
-- the oldest runs by it, so the SQL that does so runs unchanged on both backends.
CREATE TABLE IF NOT EXISTS execution_history (
  rowid BIGSERIAL PRIMARY KEY,
  query_name TEXT COLLATE "C",  -- NULL, with version, for an ad-hoc run (schema 5)
  version INTEGER,
  executed_at TEXT NOT NULL,
  entry_json TEXT NOT NULL,
  status TEXT,
  key_name TEXT,
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  FOREIGN KEY (workspace, query_name, version) REFERENCES saved_query_versions(workspace, query_name, version)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_execution_history_qv ON execution_history(query_name, version, executed_at);
CREATE INDEX IF NOT EXISTS idx_execution_history_time ON execution_history(executed_at);

CREATE TABLE IF NOT EXISTS api_keys (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  name TEXT COLLATE "C" NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL,
  previous_hash TEXT,
  previous_expires_at TEXT,
  PRIMARY KEY (workspace, name)
);

CREATE TABLE IF NOT EXISTS roles (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  name TEXT COLLATE "C" NOT NULL,
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL,
  PRIMARY KEY (workspace, name)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  rowid BIGINT GENERATED ALWAYS AS (id) STORED,  -- see execution_history's own rowid
  timestamp TEXT NOT NULL,
  entry_json TEXT NOT NULL,
  seq BIGINT,
  prev_hash TEXT,
  hash TEXT
);
CREATE TABLE IF NOT EXISTS audit_chain (
  name TEXT COLLATE "C" PRIMARY KEY,
  seq BIGINT NOT NULL,
  hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_delivery (
  output TEXT COLLATE "C" PRIMARY KEY,
  last_seq BIGINT NOT NULL DEFAULT 0,
  lease_until DOUBLE PRECISION,
  details_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_audit_log_timestamp ON audit_log(timestamp);

CREATE TABLE IF NOT EXISTS instances (
  id TEXT COLLATE "C" PRIMARY KEY,
  host TEXT NOT NULL,
  pid INTEGER NOT NULL,
  role TEXT NOT NULL,
  version TEXT NOT NULL,
  shared_limits INTEGER NOT NULL,
  started_at DOUBLE PRECISION NOT NULL,
  last_seen DOUBLE PRECISION NOT NULL
);
-- Named administrators (admins.py, ADR 0003): the people and pipelines that manage this server, each with a role.
CREATE TABLE IF NOT EXISTS administrators (
  name TEXT COLLATE "C" PRIMARY KEY,
  role TEXT,                   -- owner, admin, developer or auditor (adminroles.py), server-wide; NULL: none
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL   -- email, created_by, last_seen_at
);

-- An administrator's personal admin tokens - only each one's SHA-256 hash, looked up like an API key's.
CREATE TABLE IF NOT EXISTS admin_tokens (
  id TEXT COLLATE "C" PRIMARY KEY,         -- public, shown in lists; never the secret
  admin_name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL   -- label, last_used_at
);
CREATE INDEX IF NOT EXISTS idx_admin_tokens_admin ON admin_tokens(admin_name);
-- The Debezium Servers that tell live queries what changed (cdcsources.py, ADR 0033 §11): the connection their changes
-- are about, and the secret their posts are signed with - encrypted as a password is, with the one before a rotation.
CREATE TABLE IF NOT EXISTS cdc_sources (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  name TEXT COLLATE "C" NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_received_at TEXT,       -- a verified post's time, moved at most once a minute
  details_json TEXT NOT NULL,  -- connection, server_name, secret, previous_secret, previous_expires_at
  PRIMARY KEY (workspace, name)
);

-- Where exports may write (destinations.py, ADR 0004): a bucket prefix or folder, and the credentials to write there.
CREATE TABLE IF NOT EXISTS destinations (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  name TEXT COLLATE "C" NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  details_json TEXT NOT NULL,  -- url, storage, region, endpoint, url_style, use_ssl, account_id, user, password
  PRIMARY KEY (workspace, name)
);

-- Saved exports (exports.py, ADR 0004): a query delivered to a destination, with its incremental watermark and the
-- lease that keeps two runs of one export from overlapping.
CREATE TABLE IF NOT EXISTS exports (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  name TEXT COLLATE "C" NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  watermark TEXT,              -- JSON: the largest incremental value delivered so far, or NULL
  lease_until DOUBLE PRECISION,            -- epoch seconds; a run holds the export until then
  details_json TEXT NOT NULL,  -- query, params, format, destination, path, incremental, mask, skip_empty
  PRIMARY KEY (workspace, name)
);
-- Secrets the server makes for itself, shared by every instance: the key masking's `hash` action is keyed with
-- (masking.py, ADR 0005), unless QUERYAPIGATE_MASK_KEY sets one.
CREATE TABLE IF NOT EXISTS server_secrets (
  name TEXT COLLATE "C" PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- What tables and columns mean (descriptions.py, ADR 0006): one row per connection (table_name and column_name
-- empty: its notes), table (column_name empty) or column, names lower case.
CREATE TABLE IF NOT EXISTS descriptions (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  connection_name TEXT COLLATE "C" NOT NULL,
  table_name TEXT COLLATE "C" NOT NULL,
  column_name TEXT COLLATE "C" NOT NULL,
  description TEXT NOT NULL,
  source TEXT NOT NULL,        -- written (by a person) or database (imported from its comments)
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (workspace, connection_name, table_name, column_name)
);

-- Console sign-in through SSO (sso.py, ADR 0007): a signed-in administrator's session - only its ID's SHA-256 hash -
-- and the sign-ins started but not finished, each kept ten minutes.
CREATE TABLE IF NOT EXISTS admin_sessions (
  id_hash TEXT COLLATE "C" PRIMARY KEY,
  admin_name TEXT NOT NULL,
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at DOUBLE PRECISION NOT NULL,    -- epoch seconds
  details_json TEXT NOT NULL   -- via, issuer, last_seen_at
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin ON admin_sessions(admin_name);
CREATE TABLE IF NOT EXISTS sso_logins (
  state_hash TEXT COLLATE "C" PRIMARY KEY,
  browser_hash TEXT NOT NULL,  -- the sign-in is bound to the browser that started it
  nonce TEXT NOT NULL,
  verifier TEXT NOT NULL,      -- PKCE
  return_to TEXT NOT NULL,
  created_at DOUBLE PRECISION NOT NULL     -- epoch seconds
);

-- Agents' writes over MCP (agentwrites.py, ADR 0008): each one asked for, who approved or rejected it, and what it did.
-- Kept 30 days; the run's history entry and the audit entries outlive it.
CREATE TABLE IF NOT EXISTS write_requests (
  id TEXT COLLATE "C" PRIMARY KEY,
  query_name TEXT NOT NULL,
  version INTEGER NOT NULL,
  caller TEXT NOT NULL,
  status TEXT NOT NULL,        -- pending, approved, running, done, failed, rejected, expired
  created_at TEXT NOT NULL,
  expires_at DOUBLE PRECISION NOT NULL,    -- epoch seconds: approve by then, and once approved, run by then
  idempotency_hash TEXT,       -- an insert-only write's idempotency key, hashed with its caller and query
  details_json TEXT NOT NULL,  -- mode, connection, sql, arguments and their hash, the decision, the result
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default'
);
CREATE INDEX IF NOT EXISTS idx_write_requests_status ON write_requests(status);
CREATE INDEX IF NOT EXISTS idx_write_requests_idempotency ON write_requests(idempotency_hash);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  caller TEXT COLLATE "C" NOT NULL,
  key_hash TEXT COLLATE "C" NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at DOUBLE PRECISION NOT NULL,
  lease_until DOUBLE PRECISION NOT NULL,
  response_json TEXT,
  PRIMARY KEY (workspace, caller, key_hash)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_lease ON idempotency_keys(lease_until);
CREATE TABLE IF NOT EXISTS usage_counters (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  caller TEXT COLLATE "C" NOT NULL,
  period TEXT COLLATE "C" NOT NULL,
  calls BIGINT NOT NULL DEFAULT 0,
  rows BIGINT NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace, caller, period)
);
CREATE TABLE IF NOT EXISTS config_managed (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  kind TEXT COLLATE "C" NOT NULL,
  name TEXT COLLATE "C" NOT NULL,
  applied_at TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  PRIMARY KEY (workspace, kind, name)
);
CREATE TABLE IF NOT EXISTS config_applied (
  file_hash TEXT COLLATE "C" PRIMARY KEY,
  applied_at TEXT NOT NULL,
  actor TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id BIGSERIAL PRIMARY KEY,
  type TEXT COLLATE "C" NOT NULL,
  source TEXT COLLATE "C",
  occurred_at TEXT NOT NULL,
  key_name TEXT COLLATE "C",
  connection_name TEXT COLLATE "C",
  query_name TEXT COLLATE "C",
  status TEXT,
  payload_json TEXT NOT NULL,
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default'
);
CREATE INDEX IF NOT EXISTS idx_events_time ON events(occurred_at);
CREATE TABLE IF NOT EXISTS run_store (
  kind TEXT COLLATE "C" NOT NULL,
  location TEXT COLLATE "C" NOT NULL,
  first_id BIGINT NOT NULL,
  since TEXT NOT NULL,
  history_copied TEXT
);
CREATE TABLE IF NOT EXISTS run_writer_leases (
  block_start INTEGER PRIMARY KEY,
  size INTEGER NOT NULL,
  holder TEXT COLLATE "C" NOT NULL,
  expires_at DOUBLE PRECISION NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT COLLATE "C" PRIMARY KEY,
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  caller TEXT COLLATE "C" NOT NULL,
  status TEXT COLLATE "C" NOT NULL,
  query_name TEXT COLLATE "C",
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  lease_until DOUBLE PRECISION,
  attempts INTEGER NOT NULL DEFAULT 0,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  details_json TEXT NOT NULL,
  result BYTEA,
  result_expires_at DOUBLE PRECISION
);
CREATE INDEX IF NOT EXISTS idx_jobs_queue ON jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_caller ON jobs(workspace, caller, created_at);
CREATE TABLE IF NOT EXISTS webhooks (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  name TEXT COLLATE "C" NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  details_json TEXT NOT NULL,
  PRIMARY KEY (workspace, name)
);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  workspace TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  name TEXT COLLATE "C" NOT NULL,
  last_event_id BIGINT NOT NULL,
  lease_until DOUBLE PRECISION,
  details_json TEXT NOT NULL,
  PRIMARY KEY (workspace, name)
);
"""
# Text columns use the "C" collation so ORDER BY name sorts byte-wise, exactly as SQLite does - a database's
# default locale collation would otherwise reorder every list the API and UI return.

# Serialises every transaction() on Postgres, as SQLite's single write lock does - see the module docstring.
_PG_LOCK_TIMEOUT = '30s'  # longest a transaction() waits for that lock (or a row lock inside it)
_PG_LOCK_ID = 0x51A6  # "QAG": an arbitrary, fixed advisory-lock key this app owns in its database

_INSERT_OR_IGNORE_RE = re.compile(r'^\s*INSERT\s+OR\s+IGNORE\s+INTO\b', re.I)
_LIMIT_ALL_RE = re.compile(r'\bLIMIT\s+-1\b', re.I)
_PG_TOKEN_RE = re.compile(r"'(?:[^']|'')*'|\"(?:[^\"]|\"\")*\"|--[^\n]*|\?|%")
# After _pg_sql(): an INSERT whose only placeholders are one VALUES row, with nothing after it - (prefix, row)
_PLAIN_INSERT_RE = re.compile(r'^(INSERT INTO [^;%\'"]*? VALUES )(\((?:%s, )*%s\))$')


def is_postgres():
    return config.database_url() is not None


def describe():
    """Where the store lives, for log lines and CLI messages - never with a password in it."""
    url = config.database_url()
    return f'PostgreSQL {config.redact_url(url)}' if url else str(config.db_file())


@functools.lru_cache(maxsize=512)
def _pg_sql(sql):
    """One caller's SQLite-flavoured statement, as Postgres wants it: `?` placeholders become `%s` (outside
    string literals and identifiers only), a literal `%` is doubled for psycopg2, `INSERT OR IGNORE` becomes
    `ON CONFLICT DO NOTHING` and `LIMIT -1` (SQLite's "no limit") becomes `LIMIT ALL`. Callers only ever pass
    this module's own fixed SQL text, so the cache stays small."""
    def token(match):
        text = match.group(0)
        if text == '?':
            return '%s'
        return text.replace('%', '%%')
    out = _PG_TOKEN_RE.sub(token, sql)
    out = _LIMIT_ALL_RE.sub('LIMIT ALL', out)
    if _INSERT_OR_IGNORE_RE.match(out):
        out = _INSERT_OR_IGNORE_RE.sub('INSERT INTO', out, count=1).rstrip().rstrip(';') + ' ON CONFLICT DO NOTHING'
    return out


def _pg_params(params):
    # SQLite stores a Python bool in an INTEGER column as 0/1; Postgres refuses a boolean there.
    return tuple(int(p) if isinstance(p, bool) else p for p in params)


class _PgConnection:
    """The slice of sqlite3.Connection's interface this app's callers use - execute() returning a cursor whose
    rows support both row['column'] and row[0], and executescript() - over a psycopg2 connection in
    autocommit mode (the counterpart of sqlite3's isolation_level=None: no implicit transactions, only the
    explicit ones transaction() opens)."""

    def __init__(self, url):
        import psycopg2
        import psycopg2.extras
        self.raw = psycopg2.connect(url, connect_timeout=config.CONNECT_TIMEOUT)
        self.raw.autocommit = True
        self._cursor_factory = psycopg2.extras.DictCursor

    @property
    def closed(self):
        return bool(self.raw.closed)

    def execute(self, sql, params=()):
        cursor = self.raw.cursor(cursor_factory=self._cursor_factory)
        cursor.execute(_pg_sql(sql), _pg_params(params))
        return cursor

    def executemany(self, sql, seq_of_params):
        """Like sqlite3's: one statement, many parameter sets - sent to the server a page at a time, not one round trip
        each (psycopg2's own executemany() still makes one per set). A plain `INSERT INTO ... VALUES (?, ...)` goes as
        one multi-row INSERT per 1000 sets - for a batch of runs' events, about half the time of statements sent a
        page at a time; anything else (an upsert can't touch the same row twice in one statement) as before."""
        import psycopg2.extras
        sql, params = _pg_sql(sql), [_pg_params(p) for p in seq_of_params]
        with self.raw.cursor() as cursor:
            plain = _PLAIN_INSERT_RE.match(sql)
            if plain:
                psycopg2.extras.execute_values(cursor, plain.group(1) + '%s', params, template=plain.group(2),
                                               page_size=1000)
            else:
                psycopg2.extras.execute_batch(cursor, sql, params, page_size=100)

    def executescript(self, script):
        with self.raw.cursor() as cursor:
            cursor.execute(script)

    def close(self):
        self.raw.close()


_BUSY_SECONDS = 5  # how long a connection waits for another's lock: busy_timeout, and the WAL switch below


def _wal(conn):
    """Put the file in WAL mode (a no-op once it is). Two processes opening a new file at once - `queryapigate serve`
    and `queryapigate events` started together, say - each read it, then each need it to themselves to switch: SQLite
    sees the deadlock and fails one at once with "database is locked", without waiting the busy timeout. The other's
    switch takes milliseconds, so try again until the busy timeout would have run out."""
    deadline = time.monotonic() + _BUSY_SECONDS
    while True:
        try:
            conn.execute('PRAGMA journal_mode=WAL')
            return
        except sqlite3.OperationalError as error:
            if error.sqlite_errorcode & 0xff != sqlite3.SQLITE_BUSY or time.monotonic() >= deadline:
                raise
            time.sleep(0.01)


def private_file(path):
    """Create ``path``, readable by the server's own account alone, when there is no such file: the store and its
    backups hold everyone's runs and hashed keys, and a file made by SQLite is readable by every account of the host
    under the usual umask. The -wal and -shm files take the database's permissions. One that exists keeps its own: its
    operator may have given them."""
    try:
        os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
    except OSError:  # it exists, or can't be made: opening it says which
        pass


def _connect(path):
    private_file(path)
    conn = sqlite3.connect(path, isolation_level=None, timeout=_BUSY_SECONDS)
    try:
        _wal(conn)
    except BaseException:
        conn.close()
        raise
    # NORMAL is SQLite's recommended setting under WAL: still never corrupts the file, but commits no longer
    # fsync - which matters because every saved-query run commits a history row. The trade-off is that a
    # power loss (not a process crash) can lose the last few commits.
    conn.execute('PRAGMA synchronous=NORMAL')
    conn.execute('PRAGMA foreign_keys=ON')
    conn.execute(f'PRAGMA busy_timeout={_BUSY_SECONDS * 1000}')
    conn.row_factory = sqlite3.Row
    return conn


def _target():
    """What this thread's connection must point at: the Postgres URL when one is configured, else the SQLite
    file - re-read on every call so a changed QUERYAPIGATE_HOME/QUERYAPIGATE_DATABASE_URL (as every test makes
    between cases) is followed rather than served by a stale connection.

    Every store access calls this, so it reads the two variables and nothing more: an absolute home (the Docker
    image's /data) maps to its file through a cache, without the os.getcwd() and path work config.db_file() does
    - 3.6-3.8% of a worker's CPU in PERFORMANCE_MYSQL_V1.md. Only a relative or unset home needs the cwd."""
    url = config.database_url()
    if url:
        return 'postgres', url
    raw = os.environ.get('QUERYAPIGATE_HOME') or ''
    if os.path.isabs(raw):
        return _sqlite_target(raw)
    return 'sqlite', str(config.db_file())


@functools.lru_cache(maxsize=32)
def _sqlite_target(home):
    return 'sqlite', str(config._resolved_home(home, '') / 'queryapigate.db')


def _open(target):
    kind, where = target
    return _PgConnection(where) if kind == 'postgres' else _connect(where)


def current_target():
    """The store this thread would use right now - captured by history.py when it queues a run, so the batch
    is later written to that same store even if the configuration has moved on by then."""
    return _target()


def connection(target=None):
    """This thread's connection to the current store (or to ``target``, a current_target() value) - reopened
    automatically if the target has changed since the last call (see _target()), or if a Postgres connection
    was lost (a server restart, a dropped network link): the next call simply connects again instead of
    failing every later request on a dead socket."""
    target = target or _target()
    conn = getattr(_local, 'conn', None)
    if conn is not None and getattr(_local, 'pid', None) != os.getpid():
        # Inherited across a fork (e.g. gunicorn --preload): the parent still owns that socket or file handle.
        # Closing it - or letting it be garbage-collected, which closes it too (psycopg2 sends the server a
        # terminate message on the shared socket) - would end the parent's session, so it is parked, never
        # closed, and replaced with a connection of this process's own.
        _inherited.append(conn)
        conn = _local.conn = None
    if conn is None or getattr(_local, 'target', None) != target or getattr(conn, 'closed', False):
        if conn is not None:
            try:
                conn.close()
            except Exception:  # already gone - nothing to release
                pass
        _local.conn = _open(target)
        _local.target = target
        _local.pid = os.getpid()
    return _local.conn


def close():
    """Close and forget this thread's connection, if any - mainly for tests that want a clean slate without
    relying on the target-change auto-reconnect above."""
    conn = getattr(_local, 'conn', None)
    if conn is not None:
        conn.close()
        _local.conn = None
        _local.target = None


def _create_tables(conn):
    """Run the SQLite schema script (every statement IF NOT EXISTS, so running it again is safe). Processes starting
    at once on a new home each run it: while one creates a table, another's statement can fail with "database schema
    has changed" (SQLITE_SCHEMA), and that process exited. Like _wal(), try again until the busy timeout would have
    run out."""
    deadline = time.monotonic() + _BUSY_SECONDS
    while True:
        try:
            conn.executescript(_SCHEMA)
            return
        except sqlite3.OperationalError as error:
            if error.sqlite_errorcode & 0xff != sqlite3.SQLITE_SCHEMA or time.monotonic() >= deadline:
                raise
            time.sleep(0.01)


def init_schema():
    """Create every table (IF NOT EXISTS) and record the schema version - idempotent, safe to call from
    `queryapigate init` and (as a no-op after the first time) app startup. On Postgres it runs inside
    transaction(), so several instances or workers starting at once can't race each other's CREATE TABLE."""
    if is_postgres():
        with transaction() as conn:
            conn.executescript(_PG_SCHEMA)
            _refuse_newer(conn)
            _upgrade(conn, postgres=True)
            check_shape(conn, postgres=True)
            _record_schema_version(conn)
        return
    conn = connection()
    # Foreign keys off while the store is created or upgraded: schema 17 rebuilds tables other tables refer to, and a
    # DROP TABLE with them on would cascade - deleting every saved query's versions and runs. They're checked whole
    # before the upgrade commits, and on again for everything after it. (A no-op inside a transaction, so it's here.)
    conn.execute('PRAGMA foreign_keys=OFF')
    try:
        _create_tables(conn)
        with transaction() as conn:  # BEGIN IMMEDIATE: another process starting at once can't upgrade alongside
            _refuse_newer(conn)
            _upgrade(conn, postgres=False)
            check_shape(conn, postgres=False)
            _check_foreign_keys(conn)
            _record_schema_version(conn)
    finally:
        connection().execute('PRAGMA foreign_keys=ON')


def backup_sqlite(destination):
    """Copy the SQLite store to `destination` while the server keeps running: SQLite's online backup API, so the
    copy is one consistent point in time and includes what is still in the write-ahead log, which copying the
    file alone can miss. Returns the copy's size in bytes."""
    source = sqlite3.connect(str(config.db_file()))
    private_file(destination)
    target = sqlite3.connect(str(destination))
    try:
        source.backup(target)
    finally:
        target.close()
        source.close()
    return os.path.getsize(destination)


def postgres_schema():
    """The schema the PostgreSQL store's tables are in - public, or the one ?options=-csearch_path names."""
    return connection().execute('SELECT current_schema()').fetchone()[0]


def _columns(conn, table, postgres):
    if postgres:
        return {row[0] for row in conn.execute(
            'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() '
            'AND table_name = ?', (table,)).fetchall()}
    return {row[1] for row in conn.execute(f'PRAGMA table_info({table})').fetchall()}


def _upgrade(conn, postgres):
    """Bring a store an older version of this app created up to SCHEMA_VERSION. CREATE TABLE IF NOT EXISTS
    never alters a table that already exists, so a column added since has to be added here - each step checks
    for itself rather than trusting the recorded version, so it is safe to re-run.

    2: execution_history as one entry_json per run. 0.10 created a columnar placeholder it never wrote to (its
       runs still lived in saved_sql/*.json, imported from there), and no release replaced it - see
       _replace_placeholder_history().
    3: execution_history.status/key_name, backfilled from each row's own entry_json.
    4: saved_queries.published_version. Before it, the newest version was always the one served, so every
       existing query is published at its newest version: an upgrade changes nothing a caller can see.
    5: execution_history.query_name/version nullable, for ad-hoc runs. SQLite can't relax NOT NULL in place, so
       the table is rebuilt - keeping every row's rowid, which is also its live event's id (events.py), so a
       client resuming with Last-Event-ID still finds its place.
    6: the instances table - new, so CREATE TABLE IF NOT EXISTS makes it; nothing to change in place. Additive, as
       every change within a minor line must be (see DEPLOYMENT.md, Rolling upgrades): a 0.14 process still
       running against the upgraded store keeps working.
    7: administrators and admin_tokens (ADR 0003) - new tables, made by CREATE TABLE IF NOT EXISTS; additive.
    8: destinations and exports (ADR 0004), server_secrets (ADR 0005) - new tables, likewise.
    9: descriptions (ADR 0006) - a new table, likewise.
    10: admin_sessions and sso_logins (ADR 0007) - new tables, likewise; an administrator's SSO link lives in its
        details_json, so nothing existing changes.
    11: write_requests (ADR 0008) - a new table, likewise.
    12: api_keys.previous_hash and previous_expires_at (ADR 0009), nullable - a key never rotated has neither - and an
        index on previous_hash, made here rather than in the schema so it can follow the column on an older store.
        Additive: a 0.21 process still running ignores them (so an old secret in its grace period doesn't
        authenticate there - upgrade every instance before rotating a key).
    13: usage_counters (ADR 0011) - a new table, made by CREATE TABLE IF NOT EXISTS; additive.
    14: the audit log's hash chain (ADR 0012): audit_log.seq/prev_hash/hash, and audit_chain and audit_delivery (new
        tables). The entries already stored are chained here, oldest first, as they are - and an audit_chain_started
        entry says from when the chain holds. A 0.24 process still running writes entries without a link; the next
        upgraded write links them in (auditchain.append() chains any it finds), so nothing is lost - but upgrade
        every instance.
    15: config_managed and config_applied (ADR 0014) - new tables, made by CREATE TABLE IF NOT EXISTS; additive.
    16: events (ADR 0020) - a new table, made by CREATE TABLE IF NOT EXISTS. Until now a run's history row id was its
        event id, so the runs still in history from the retention window are copied in under those same ids, and
        the id sequence is seeded above every history row id: a client resuming with an id from before the upgrade
        gets what it missed, nothing twice (_start_event_log()). Additive: a 0.32 process ignores the table.
    17: workspaces (ADR 0023): the workspaces and workspace_members tables, and a `workspace` column on every table a
        workspace owns - everything there is goes into `default`. Each owned name becomes unique per workspace, so
        those tables' primary keys (and the foreign keys naming them) gain the column: SQLite rebuilds each table,
        keeping its rowids; PostgreSQL alters it in place. **Not additive** - the one exception, before 1.x's rule:
        a 0.37 process can't write to an upgraded store (its upserts name the old keys), so every instance is
        stopped before the first 0.38 one starts (_add_workspaces()).
    18: run_store and run_writer_leases (ADR 0029) - new tables, made by CREATE TABLE IF NOT EXISTS; additive. Both
        stay empty unless QUERYAPIGATE_RUN_STORE_URL is set.
    19: cdc_sources (ADR 0033 §11) - a new table, made by CREATE TABLE IF NOT EXISTS; additive: a 0.50 process ignores
        it (and serves only QUERYAPIGATE_CDC_SOURCES's sources at ingest).
    20: query_result_columns (ADR 0034) - a new table, made by CREATE TABLE IF NOT EXISTS; additive: a 0.53 process
        ignores it, and a version it saves is described at its first run on an upgraded one.
    21: idempotency_keys (idempotency.py) - a new table, made by CREATE TABLE IF NOT EXISTS; additive: a 0.53 process
        ignores it, and runs a retried write again, as it always has.
    22: query_run_hours (runcounts.py) - a new table, made by CREATE TABLE IF NOT EXISTS, and seeded from the runs
        history holds (_seed_run_hours()), so a query's figures don't start from nothing. Additive: a 0.54 process
        doesn't count its runs there, so a query's counts miss them until every instance is upgraded.
    23: jobs, webhooks and webhook_deliveries (ADR 0035) - new tables, made by CREATE TABLE IF NOT EXISTS; additive: a
        0.56 process ignores them, answers `Prefer: respond-async` at once (as RFC 7240 lets a server that doesn't
        apply a preference), and delivers no webhook.
    24: query_run_latency and query_caller_hours (runcounts.py) - new tables, made by CREATE TABLE IF NOT EXISTS, and
        not seeded: history keeps too few runs to say a query's percentiles or callers, so both start at the upgrade.
        Additive: a 0.58 process doesn't count its runs there, so they miss its runs until every instance is
        upgraded.
    25: instances.cache_url and cache_server (instances.py) - nullable columns: which Redis-compatible server each
        process keeps its cache and rate limits in. An instance that started before the upgrade has none until it
        restarts.
    26: saved_query_versions.first_published_at - nullable: when a version first went live, NULL while it never has
        (store.is_draft()). Nothing said which older versions had been live, so every one up to the published version
        is taken to have been ('', a time nobody recorded): what a caller can run before the upgrade, it can after.
        Additive: a 0.60 process publishes without recording it; the next change of what is live, made by an upgraded
        one, records it for the version it replaces (store._set_live())."""
    if 'entry_json' not in _columns(conn, 'execution_history', postgres):
        _replace_placeholder_history(conn, postgres)
    if 'status' not in _columns(conn, 'execution_history', postgres):
        conn.execute('ALTER TABLE execution_history ADD COLUMN status TEXT')
        conn.execute('ALTER TABLE execution_history ADD COLUMN key_name TEXT')
        if postgres:
            conn.execute("UPDATE execution_history SET status = entry_json::json->>'status', "
                         "key_name = entry_json::json->>'key_name'")
        else:
            conn.execute("UPDATE execution_history SET status = json_extract(entry_json, '$.status'), "
                         "key_name = json_extract(entry_json, '$.key_name')")
    if 'history_copied' not in _columns(conn, 'run_store', postgres):  # schema 18, as a pre-release build made it
        conn.execute('ALTER TABLE run_store ADD COLUMN history_copied TEXT')
    if 'cache_url' not in _columns(conn, 'instances', postgres):
        conn.execute('ALTER TABLE instances ADD COLUMN cache_url TEXT')
        conn.execute('ALTER TABLE instances ADD COLUMN cache_server TEXT')
    if 'published_version' not in _columns(conn, 'saved_queries', postgres):
        conn.execute('ALTER TABLE saved_queries ADD COLUMN published_version INTEGER')
        conn.execute('UPDATE saved_queries SET published_version = (SELECT MAX(version) FROM saved_query_versions '
                     'WHERE saved_query_versions.query_name = saved_queries.name)')
    if 'previous_hash' not in _columns(conn, 'api_keys', postgres):
        conn.execute('ALTER TABLE api_keys ADD COLUMN previous_hash TEXT')
        conn.execute('ALTER TABLE api_keys ADD COLUMN previous_expires_at TEXT')
    conn.execute('CREATE INDEX IF NOT EXISTS idx_api_keys_previous_hash ON api_keys(previous_hash)')
    if 'seq' not in _columns(conn, 'audit_log', postgres):
        conn.execute('ALTER TABLE audit_log ADD COLUMN seq INTEGER' if not postgres
                     else 'ALTER TABLE audit_log ADD COLUMN seq BIGINT')
        conn.execute('ALTER TABLE audit_log ADD COLUMN prev_hash TEXT')
        conn.execute('ALTER TABLE audit_log ADD COLUMN hash TEXT')
        from . import auditchain
        chained = auditchain.chain_existing(conn)
        auditchain.append(conn, {'timestamp': _now(), 'actor': 'startup', 'via': None,
                                 'action': 'audit_chain_started', 'target': 'audit_log',
                                 'changes': {'entries_chained': chained}}, config.audit_log_limit())
    conn.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_log_seq ON audit_log(seq)')
    if _history_requires_a_query(conn, postgres):
        if postgres:
            conn.execute('ALTER TABLE execution_history ALTER COLUMN query_name DROP NOT NULL')
            conn.execute('ALTER TABLE execution_history ALTER COLUMN version DROP NOT NULL')
        else:
            conn.execute(_SQLITE_HISTORY_V5.replace('execution_history (', 'execution_history_v5 (', 1))
            conn.execute('INSERT INTO execution_history_v5 (rowid, query_name, version, executed_at, entry_json, '
                         'status, key_name) SELECT rowid, query_name, version, executed_at, entry_json, status, '
                         'key_name FROM execution_history')
            conn.execute('DROP TABLE execution_history')
            conn.execute('ALTER TABLE execution_history_v5 RENAME TO execution_history')
            conn.execute('CREATE INDEX IF NOT EXISTS idx_execution_history_qv '
                         'ON execution_history(query_name, version, executed_at)')
            conn.execute('CREATE INDEX IF NOT EXISTS idx_execution_history_time ON execution_history(executed_at)')
    unrecorded = 'first_published_at' not in _columns(conn, 'saved_query_versions', postgres)
    if unrecorded:
        conn.execute('ALTER TABLE saved_query_versions ADD COLUMN first_published_at TEXT')
    _add_workspaces(conn, postgres)
    if unrecorded:
        conn.execute("UPDATE saved_query_versions SET first_published_at = '' WHERE version <= (SELECT "
                     'q.published_version FROM saved_queries AS q WHERE q.workspace = saved_query_versions.workspace '
                     'AND q.name = saved_query_versions.query_name)')
    _start_event_log(conn, postgres)
    if postgres:
        _link_result_columns(conn)
        _link_run_hours(conn)
    _seed_run_hours(conn, postgres)


def _link_result_columns(conn):
    """Schema 20 on PostgreSQL: query_result_columns' foreign key to its version - so its rows go with the version -
    added once versions have their workspace (schema 17). Checks for itself, so it's safe to re-run."""
    # this schema's table: a constraint's name is unique per table, not per database - another schema may have one
    exists = conn.execute("SELECT 1 FROM pg_constraint WHERE conname = 'query_result_columns_version_fk' "
                          "AND conrelid = 'query_result_columns'::regclass").fetchone()
    if exists is None:
        conn.execute('ALTER TABLE query_result_columns ADD CONSTRAINT query_result_columns_version_fk FOREIGN KEY '
                     '(workspace, query_name, version) REFERENCES saved_query_versions(workspace, query_name, version) '
                     'ON DELETE CASCADE')


def _link_run_hours(conn):
    """Schemas 22 and 24 on PostgreSQL: query_run_hours', query_run_latency's and query_caller_hours' foreign keys to
    their version, as _link_result_columns() adds query_result_columns'. Checks for itself, so it's safe to re-run."""
    for table in ('query_run_hours', 'query_run_latency', 'query_caller_hours'):
        exists = conn.execute(f"SELECT 1 FROM pg_constraint WHERE conname = '{table}_version_fk' "
                              f"AND conrelid = '{table}'::regclass").fetchone()
        if exists is None:
            conn.execute(f'ALTER TABLE {table} ADD CONSTRAINT {table}_version_fk FOREIGN KEY '
                         '(workspace, query_name, version) REFERENCES saved_query_versions(workspace, query_name, '
                         'version) ON DELETE CASCADE')


def _seed_run_hours(conn, postgres):
    """Schema 22: count the saved-query runs history already holds into query_run_hours - once, as a store from before
    it is upgraded - so a query's figures start from what history knew rather than from nothing. With a run store
    (ADR 0029) history isn't in this store, and its counts start at the upgrade."""
    row = conn.execute('SELECT version FROM schema_version').fetchone()
    if row is None or row[0] >= 22:
        return
    if postgres:
        number = ("(CASE WHEN jsonb_typeof(entry_json::jsonb->'{0}') = 'number' "
                  "THEN (entry_json::jsonb->>'{0}')::double precision END)")
    else:
        number = ("(CASE WHEN json_type(entry_json, '$.{0}') IN ('integer', 'real') "
                  "THEN json_extract(entry_json, '$.{0}') END)")
    duration, rows = number.format('duration_ms'), number.format('rows')
    hour = "substr(executed_at, 1, 10) || ' ' || substr(executed_at, 12, 2)"
    success = "(status IS NULL OR status <> 'error')"
    conn.execute(
        'INSERT INTO query_run_hours (workspace, query_name, version, hour, runs, errors, timed, duration_ms, '
        'max_duration_ms, counted, rows_returned, last_run) '
        f'SELECT workspace, query_name, version, {hour}, COUNT(*), '
        "SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), "
        f'COUNT({duration}), COALESCE(SUM({duration}), 0), COALESCE(MAX({duration}), 0), '
        f'SUM(CASE WHEN {success} AND {rows} IS NOT NULL THEN 1 ELSE 0 END), '
        f'COALESCE(SUM(CASE WHEN {success} THEN {rows} END), 0), MAX(executed_at) '
        'FROM execution_history WHERE query_name IS NOT NULL '
        f'GROUP BY workspace, query_name, version, {hour} '
        'ON CONFLICT (workspace, query_name, version, hour) DO NOTHING')


# Schema 17 (ADR 0023): the tables a workspace owns, each with the primary key it now has - (workspace, ...) - and the
# foreign keys between them. Run history keeps its rowid key; its foreign key gains the workspace.
_WORKSPACE_KEYS = {
    'connections': ('workspace', 'name'),
    'saved_queries': ('workspace', 'name'),
    'saved_query_versions': ('workspace', 'query_name', 'version'),
    'execution_history': None,
    'api_keys': ('workspace', 'name'),
    'roles': ('workspace', 'name'),
    'destinations': ('workspace', 'name'),
    'exports': ('workspace', 'name'),
    'descriptions': ('workspace', 'connection_name', 'table_name', 'column_name'),
    'usage_counters': ('workspace', 'caller', 'period'),
    'config_managed': ('workspace', 'kind', 'name'),
}
_WORKSPACE_FOREIGN_KEYS = (
    ('saved_query_versions', '(workspace, query_name)', 'saved_queries(workspace, name)'),
    ('execution_history', '(workspace, query_name, version)', 'saved_query_versions(workspace, query_name, version)'),
)
# Tagged with their workspace, their keys unchanged: an id is unique across the server.
_WORKSPACE_TAGGED = ('write_requests', 'events')
DEFAULT_WORKSPACE = 'default'


def _add_workspaces(conn, postgres):
    """Schema 17: each owned table gets its `workspace` column - `default` for every row it has - and the keys that
    go with it; the tagged ones get the column alone. Each table is checked for itself, so this is safe to re-run."""
    # A table missing more than its workspace isn't one this upgrade knows: left as it is, for check_shape() to refuse
    # by name - a rebuild would otherwise make the missing column up, empty.
    expected = expected_columns()
    rekey = [table for table in _WORKSPACE_KEYS
             if expected[table] - _columns(conn, table, postgres) == {'workspace'}]
    if rekey:
        if postgres:
            _pg_add_workspaces(conn, rekey)
        else:
            for table in rekey:
                _sqlite_rebuild(conn, table)
            conn.execute('CREATE INDEX IF NOT EXISTS idx_api_keys_previous_hash ON api_keys(previous_hash)')
    if _role_required(conn, postgres):  # an administrator may have no server-wide role, only workspace ones
        if postgres:
            conn.execute('ALTER TABLE administrators ALTER COLUMN role DROP NOT NULL')
        else:
            _sqlite_rebuild(conn, 'administrators')
    collation = ' COLLATE "C"' if postgres else ''
    for table in _WORKSPACE_TAGGED:
        if 'workspace' not in _columns(conn, table, postgres):
            conn.execute(f"ALTER TABLE {table} ADD COLUMN workspace TEXT{collation} NOT NULL DEFAULT 'default'")
    conn.execute('CREATE INDEX IF NOT EXISTS idx_execution_history_ws ON execution_history(workspace, executed_at)')
    conn.execute('CREATE INDEX IF NOT EXISTS idx_events_ws ON events(workspace, id)')
    conn.execute('CREATE INDEX IF NOT EXISTS idx_workspace_members_admin ON workspace_members(admin_name)')
    conn.execute('INSERT OR IGNORE INTO workspaces (name, created_at, details_json) VALUES (?, ?, ?)',
                 (DEFAULT_WORKSPACE, _now(), json.dumps({'description': 'Everything this server had before workspaces, '
                                                                        'and what is made without naming one'})))


def _role_required(conn, postgres):
    """Whether administrators.role is still NOT NULL, as before schema 17."""
    if postgres:
        row = conn.execute("SELECT is_nullable FROM information_schema.columns WHERE table_schema = current_schema() "
                           "AND table_name = 'administrators' AND column_name = 'role'").fetchone()
        return row is not None and row[0] == 'NO'
    return any(row[1] == 'role' and row[3] for row in conn.execute('PRAGMA table_info(administrators)').fetchall())


def _table_ddl(table, schema=None):
    """One table's CREATE TABLE statement, as this version's schema defines it."""
    schema = _SCHEMA if schema is None else schema
    start = schema.index(f'CREATE TABLE IF NOT EXISTS {table} (')
    return schema[start:schema.index('\n);', start) + 3]


def _sqlite_rebuild(conn, table):
    """Rebuild `table` as this version's schema has it, every row with its rowid - SQLite can't change a primary key
    or a NOT NULL in place. A column the old table hasn't takes its default: `workspace` is `default` for every row.
    Foreign keys are off meanwhile (init_schema()), so dropping the old table cascades nothing; its indexes go with
    it and are made again."""
    new = f'{table}_v17'
    conn.execute(_table_ddl(table).replace(f'CREATE TABLE IF NOT EXISTS {table} (', f'CREATE TABLE {new} (', 1))
    wanted = {row[1] for row in conn.execute(f'PRAGMA table_info({new})').fetchall()}
    columns = [row[1] for row in conn.execute(f'PRAGMA table_info({table})').fetchall() if row[1] in wanted]
    listed = ', '.join(columns)
    conn.execute(f'INSERT INTO {new} (rowid, {listed}) SELECT rowid, {listed} FROM {table}')
    conn.execute(f'DROP TABLE {table}')
    conn.execute(f'ALTER TABLE {new} RENAME TO {table}')
    for statement in re.findall(rf'CREATE (?:UNIQUE )?INDEX IF NOT EXISTS \w+ ON {table}\([^)]*\);', _SCHEMA):
        conn.execute(statement)


def _pg_constraints(conn, table, kind):
    return [row[0] for row in conn.execute(
        'SELECT constraint_name FROM information_schema.table_constraints WHERE table_schema = current_schema() '
        'AND table_name = ? AND constraint_type = ?', (table, kind)).fetchall()]


def _pg_add_workspaces(conn, tables):
    """PostgreSQL alters the tables in place, in one transaction: the column (every row `default`), then the foreign
    keys off, the new primary keys, and the foreign keys back on the new keys."""
    for table in tables:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN workspace TEXT COLLATE \"C\" NOT NULL DEFAULT 'default'")
    for table in _WORKSPACE_KEYS:
        for name in _pg_constraints(conn, table, 'FOREIGN KEY'):
            conn.execute(f'ALTER TABLE {table} DROP CONSTRAINT {name}')
    for table in tables:
        key = _WORKSPACE_KEYS[table]
        if key is None:
            continue
        for name in _pg_constraints(conn, table, 'PRIMARY KEY'):
            conn.execute(f'ALTER TABLE {table} DROP CONSTRAINT {name}')
        conn.execute(f'ALTER TABLE {table} ADD PRIMARY KEY ({", ".join(key)})')
    for table, columns, target in _WORKSPACE_FOREIGN_KEYS:
        conn.execute(f'ALTER TABLE {table} ADD FOREIGN KEY {columns} REFERENCES {target} ON DELETE CASCADE')


def _check_foreign_keys(conn):
    """Refuse to commit an upgrade that left a row pointing at nothing - SQLite checks nothing while they're off."""
    broken = conn.execute('PRAGMA foreign_key_check').fetchall()
    if broken:
        tables = sorted({row[0] for row in broken})
        raise ValueError(f'upgrading {describe()} would leave rows in {", ".join(tables)} that refer to nothing, so it '
                         'was not upgraded. Restore it from a backup, or report this with the store attached.')


def _events_sequence(conn, postgres):
    """The newest id the events table has handed out, or None while it has never handed one out - which is what
    makes _start_event_log() safe to re-run. PostgreSQL's sequence, or SQLite's sqlite_sequence row (AUTOINCREMENT's
    own record, which survives a delete of the newest row)."""
    if postgres:
        name = conn.execute("SELECT pg_get_serial_sequence('events', 'id')").fetchone()[0]
        row = conn.execute(f'SELECT last_value, is_called FROM {name}').fetchone()
        return row[0] if row[1] else None
    row = conn.execute("SELECT seq FROM sqlite_sequence WHERE name = 'events'").fetchone()
    return row[0] if row is not None else None


def _set_events_sequence(conn, postgres, value):
    """Make ``value`` the newest id the events table has handed out: the next is above it."""
    if postgres:
        conn.execute("SELECT setval(pg_get_serial_sequence('events', 'id'), ?, true)", (value,))
    elif conn.execute("SELECT 1 FROM sqlite_sequence WHERE name = 'events'").fetchone():
        conn.execute("UPDATE sqlite_sequence SET seq = ? WHERE name = 'events'", (value,))
    else:
        conn.execute("INSERT INTO sqlite_sequence (name, seq) VALUES ('events', ?)", (value,))


def _start_event_log(conn, postgres):
    """Schema 16 (ADR 0020 §4): continue the event ids clients already hold, rather than start again at 1. Runs only
    while the events table has never handed out an id."""
    if _events_sequence(conn, postgres) is not None:
        return
    newest = conn.execute('SELECT MAX(rowid) FROM execution_history').fetchone()[0]
    if not newest:
        return  # a new store, or one with no runs: no client holds an id, so ids start at 1
    from datetime import datetime, timedelta

    from . import events
    cutoff = (datetime.now() - timedelta(hours=config.events_retention_hours())).strftime('%Y-%m-%d %H:%M:%S')
    for rowid, query_name, version, entry_json in conn.execute(
            'SELECT rowid, query_name, version, entry_json FROM execution_history WHERE executed_at >= ? '
            'ORDER BY rowid', (cutoff,)).fetchall():
        conn.execute(events.INSERT_WITH_ID, (rowid, *events.run_columns(query_name, version, json.loads(entry_json))))
    _set_events_sequence(conn, postgres, newest)


def _now():
    from datetime import datetime
    return datetime.now().strftime('%Y-%m-%d %H:%M:%S')


def _refuse_newer(conn):
    """A store a newer release has upgraded is not this version's to run on: its tables may mean things this code
    doesn't know, and recording this version's number over that release's would hide the mismatch from it."""
    row = conn.execute('SELECT version FROM schema_version').fetchone()
    if row is not None and row[0] > SCHEMA_VERSION:
        raise ValueError(f'the metadata store {describe()} is at schema {row[0]}, from a newer release of '
                         f'QueryAPIGate than this one (schema {SCHEMA_VERSION}). Run that release or a later one; '
                         'downgrading in place is not supported - restore a backup taken before the upgrade instead.')


def _replace_placeholder_history(conn, postgres):
    """Swap 0.10's never-used, columnar execution_history for the current table. Only an empty one is replaced: a
    table with rows in it is not the placeholder, and dropping it would lose them, so startup refuses instead."""
    if conn.execute('SELECT COUNT(*) FROM execution_history').fetchone()[0]:
        raise ValueError(f'the execution_history table in {describe()} has rows but not the shape any release of '
                         'QueryAPIGate wrote (no entry_json column), so it was not upgraded. Back up the store, '
                         'then move that table aside (ALTER TABLE execution_history RENAME TO '
                         'execution_history_old) and start again: a new, empty run history is created.')
    conn.execute('DROP TABLE execution_history')
    if postgres:
        conn.executescript(_PG_SCHEMA)
    else:
        conn.execute(_SQLITE_HISTORY_V5)
        conn.execute('CREATE INDEX IF NOT EXISTS idx_execution_history_qv '
                     'ON execution_history(query_name, version, executed_at)')
        conn.execute('CREATE INDEX IF NOT EXISTS idx_execution_history_time ON execution_history(executed_at)')


@functools.lru_cache(maxsize=1)
def expected_columns():
    """{table: columns} as this version's schema defines them - what check_shape() holds a store to."""
    conn = sqlite3.connect(':memory:')
    try:
        conn.executescript(_SCHEMA)
        tables = [row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table' "
                                                       "AND name NOT LIKE 'sqlite_%'")]
        return {table: {row[1] for row in conn.execute(f'PRAGMA table_info({table})')} for table in tables}
    finally:
        conn.close()


def check_shape(conn, postgres):
    """Refuse to start on a store whose tables, after _upgrade(), still lack a column this version reads or writes -
    one some other tool altered, or a release newer than this one rebuilt - rather than start and then fail on the
    first request that touches it (BACKLOG #65). Extra columns are fine: a newer release's additions are ignored."""
    problems = []
    for table, wanted in sorted(expected_columns().items()):
        missing = wanted - _columns(conn, table, postgres)
        if missing:
            problems.append(f'{table} is missing {", ".join(sorted(missing))}')
    if problems:
        raise ValueError(f'the metadata store {describe()} does not have the shape this version of QueryAPIGate '
                         f'(schema {SCHEMA_VERSION}) needs: {"; ".join(problems)}. Restore it from a backup taken '
                         'before it was changed, or start the release that last ran on it and export what you need '
                         '(`queryapigate collection export`) before moving to a new QUERYAPIGATE_HOME.')


def _history_requires_a_query(conn, postgres):
    """Whether execution_history still predates schema 5 (query_name NOT NULL)."""
    if postgres:
        row = conn.execute("SELECT is_nullable FROM information_schema.columns WHERE table_schema = current_schema() "
                           "AND table_name = 'execution_history' AND column_name = 'query_name'").fetchone()
        return row is not None and row[0] == 'NO'
    return any(row[1] == 'query_name' and row[3] for row in
               conn.execute('PRAGMA table_info(execution_history)').fetchall())


def _record_schema_version(conn):
    row = conn.execute('SELECT version FROM schema_version').fetchone()
    if row is None:
        conn.execute('INSERT INTO schema_version (version) VALUES (?)', (SCHEMA_VERSION,))
    elif row[0] != SCHEMA_VERSION:
        conn.execute('UPDATE schema_version SET version = ?', (SCHEMA_VERSION,))


@contextlib.contextmanager
def transaction(append_only=False, target=None):
    """BEGIN / COMMIT / ROLLBACK around a block of statements, holding the store's write lock for the whole
    block - SQLite's own via BEGIN IMMEDIATE, an advisory lock on Postgres (see the module docstring).

    ``append_only=True`` is for a block that only adds a log row (store.record_execution()): nothing it reads
    can be invalidated by a concurrent writer, so on Postgres it skips the advisory lock - otherwise every
    query run in every instance would queue on that one lock - and commits without waiting for the WAL flush
    (synchronous_commit off), the same durability SQLite's synchronous=NORMAL gives: a crash can lose the last
    few runs' history, never corrupt anything. On SQLite it changes nothing.

    ``target`` (a current_target() value) runs the block against that store instead of the current one.

    **Inside another transaction on the same connection**, a block joins it as a savepoint (ADR 0014): it still
    rolls back on its own if it fails, as it would alone, but commits only with the outer transaction - so a caller
    can make several writes, each through its usual function, all or nothing (configcode.apply())."""
    conn = connection(target) if target else connection()
    postgres = (target[0] == 'postgres') if target else is_postgres()
    if getattr(_local, 'transaction_conn', None) is conn:
        savepoint = f'qag_{next(_savepoints)}'
        queued = len(_local.after_commit)
        conn.execute(f'SAVEPOINT {savepoint}')
        try:
            yield conn
        except BaseException:
            del _local.after_commit[queued:]  # this block's own follow-ups: rolled back with it
            try:
                conn.execute(f'ROLLBACK TO SAVEPOINT {savepoint}')
                conn.execute(f'RELEASE SAVEPOINT {savepoint}')
            except Exception:  # a lost connection: the outer transaction's own rollback reports it
                pass
            raise
        conn.execute(f'RELEASE SAVEPOINT {savepoint}')
        return
    conn.execute('BEGIN' if postgres else 'BEGIN IMMEDIATE')
    _local.transaction_conn = conn
    _local.after_commit = []
    try:
        if postgres and append_only:
            conn.execute('SET LOCAL synchronous_commit TO OFF')
        elif postgres:
            # Bounded: should a session ever hold the lock and stall, writers fail after this long with a clear
            # "lock timeout" error instead of every one of them hanging, and holding a request thread, forever.
            conn.execute(f"SET LOCAL lock_timeout = '{_PG_LOCK_TIMEOUT}'")
            conn.execute('SELECT pg_advisory_xact_lock(?)', (_PG_LOCK_ID,))
        yield conn
        conn.execute('COMMIT')
        if not append_only:
            from . import metacache
            metacache.clear()  # a key, query or connection may just have changed: none is served stale from here
    except BaseException:
        _local.after_commit = []  # rolled back: what was to follow it never happened
        try:
            conn.execute('ROLLBACK')
        except Exception:  # a lost connection has nothing left to roll back; the original error matters more
            if not postgres:
                raise
        raise
    finally:
        _local.transaction_conn = None
    callbacks, _local.after_commit = _local.after_commit, []
    for callback in callbacks:
        callback()


def after_commit(callback):
    """Run `callback` once this thread's transaction commits - now, outside one. For what must follow the store
    rather than run ahead of it: an audit entry's copy in the export file, written after a rollback, would name an
    entry the store doesn't have (store.record_audit())."""
    if in_transaction():
        _local.after_commit.append(callback)
    else:
        callback()


def in_transaction():
    """Whether this thread is inside transaction() - where waiting on another thread's write would wait forever on
    SQLite, whose write lock this one holds (history.flush())."""
    return getattr(_local, 'transaction_conn', None) is not None


def _error_types():
    types = [sqlite3.Error]
    try:
        import psycopg2
        types.append(psycopg2.Error)
    except ImportError:
        pass
    return tuple(types)


# What a failed statement raises on either backend - for the "never let a history/audit write fail the request"
# callers in store.py that used to catch sqlite3.Error alone.
Error = _error_types()


# Every table migrate_sqlite_to_postgres() copies, parents before children (foreign keys), with the columns it
# copies - execution_history's and audit_log's own row ids are left for Postgres to assign, in source order.
# admin_sessions and sso_logins aren't copied: they last hours at most, and signing in again after a move is right.
_MIGRATED_TABLES = (
    ('workspaces', ('name', 'created_at', 'details_json'), 'name'),
    ('workspace_members', ('workspace', 'admin_name', 'role', 'created_at', 'details_json'), 'workspace, admin_name'),
    ('connections', ('workspace', 'name', 'db', 'active', 'created_at', 'updated_at', 'details_json'), 'name'),
    ('saved_queries', ('workspace', 'name', 'collection', 'example', 'published_version'), 'name'),
    ('saved_query_versions', ('workspace', 'query_name', 'version', 'uuid', 'status', 'created_at', 'last_modified_at',
                              'fields_json', 'first_published_at'), 'query_name, version'),
    ('query_result_columns', ('workspace', 'query_name', 'version', 'columns_json', 'source', 'described_at', 'error'),
     'query_name, version'),
    ('query_run_hours', ('workspace', 'query_name', 'version', 'hour', 'runs', 'errors', 'timed', 'duration_ms',
                         'max_duration_ms', 'counted', 'rows_returned', 'last_run'), 'query_name, version, hour'),
    ('query_run_latency', ('workspace', 'query_name', 'version', 'hour', 'bucket', 'runs'),
     'query_name, version, hour, bucket'),
    ('query_caller_hours', ('workspace', 'query_name', 'version', 'hour', 'caller', 'source', 'runs', 'errors', 'timed',
                            'duration_ms', 'counted', 'rows_returned', 'last_run'),
     'query_name, version, hour, caller, source'),
    ('execution_history', ('workspace', 'query_name', 'version', 'executed_at', 'entry_json', 'status',
                           'key_name'), 'rowid'),
    ('api_keys', ('workspace', 'name', 'hash', 'active', 'expires_at', 'created_at', 'details_json', 'previous_hash',
                  'previous_expires_at'), 'name'),
    ('roles', ('workspace', 'name', 'created_at', 'details_json'), 'name'),
    ('audit_log', ('timestamp', 'entry_json', 'seq', 'prev_hash', 'hash'), 'id'),
    ('audit_chain', ('name', 'seq', 'hash'), 'name'),
    ('audit_delivery', ('output', 'last_seq', 'lease_until', 'details_json'), 'output'),
    ('administrators', ('name', 'role', 'active', 'created_at', 'details_json'), 'name'),
    ('admin_tokens', ('id', 'admin_name', 'hash', 'expires_at', 'created_at', 'details_json'), 'id'),
    ('destinations', ('workspace', 'name', 'created_at', 'updated_at', 'details_json'), 'name'),
    ('cdc_sources', ('workspace', 'name', 'created_at', 'updated_at', 'last_received_at', 'details_json'), 'name'),
    ('exports', ('workspace', 'name', 'created_at', 'updated_at', 'watermark', 'lease_until', 'details_json'), 'name'),
    ('server_secrets', ('name', 'value', 'created_at'), 'name'),
    ('descriptions', ('workspace', 'connection_name', 'table_name', 'column_name', 'description', 'source',
                      'updated_at', 'updated_by'), 'workspace, connection_name, table_name, column_name'),
    ('write_requests', ('workspace', 'id', 'query_name', 'version', 'caller', 'status', 'created_at', 'expires_at',
                        'idempotency_hash', 'details_json'), 'created_at, id'),
    ('usage_counters', ('workspace', 'caller', 'period', 'calls', 'rows', 'updated_at'), 'caller, period'),
    ('config_managed', ('workspace', 'kind', 'name', 'applied_at', 'file_hash'), 'kind, name'),
    ('config_applied', ('file_hash', 'applied_at', 'actor'), 'file_hash'),
    # With their ids: an event id is what a client resumes from (ADR 0020 §4)
    ('events', ('workspace', 'id', 'type', 'source', 'occurred_at', 'key_name', 'connection_name', 'query_name',
                'status', 'payload_json'), 'id'),
    # Where runs are kept (ADR 0029); its leases are a running process's, not data
    ('run_store', ('kind', 'location', 'first_id', 'since', 'history_copied'), 'first_id'),
    # Async jobs and webhooks (ADR 0035): a job queued before the move runs after it, a result is still fetched, and
    # each webhook goes on from its cursor - an event id, copied with the events above
    ('jobs', ('id', 'workspace', 'caller', 'status', 'query_name', 'created_at', 'started_at', 'finished_at',
              'lease_until', 'attempts', 'cancel_requested', 'details_json', 'result', 'result_expires_at'),
     'created_at, id'),
    ('webhooks', ('workspace', 'name', 'created_at', 'updated_at', 'details_json'), 'workspace, name'),
    ('webhook_deliveries', ('workspace', 'name', 'last_event_id', 'lease_until', 'details_json'), 'workspace, name'),
)


def migrate_sqlite_to_postgres(sqlite_path):
    """Copy every row of a queryapigate.db into the (empty) Postgres store QUERYAPIGATE_DATABASE_URL names, in
    one transaction: either all of it arrives or none does. Refuses - changing nothing - when the source is
    missing or on an older schema, or when the target already holds any data, so it can never merge two
    stores or overwrite one. The SQLite file is opened read-only and left exactly as it was.
    Returns {table: rows copied}."""
    if not is_postgres():
        raise ValueError('QUERYAPIGATE_DATABASE_URL is not set - there is no PostgreSQL database to migrate to')
    if not os.path.isfile(sqlite_path):
        raise ValueError(f'{sqlite_path} does not exist - nothing to migrate')
    source = sqlite3.connect(f'file:{sqlite_path}?mode=ro', uri=True)
    try:
        source.row_factory = sqlite3.Row
        try:
            version = source.execute('SELECT version FROM schema_version').fetchone()
        except sqlite3.Error:
            version = None
        if version is None or version[0] != SCHEMA_VERSION:
            raise ValueError(f'{sqlite_path} is not a queryapigate.db at schema version {SCHEMA_VERSION} - '
                             'start this version of QueryAPIGate against it once (without '
                             'QUERYAPIGATE_DATABASE_URL) to upgrade it, then migrate')
        init_schema()
        copied = {}
        with transaction() as conn:
            # init_schema() gives every store its `default` workspace: that row alone isn't data
            conn.execute('DELETE FROM workspaces WHERE name = ? AND NOT EXISTS (SELECT 1 FROM workspace_members)',
                         (DEFAULT_WORKSPACE,))
            occupied = [table for table, _, _ in _MIGRATED_TABLES
                        if conn.execute(f'SELECT 1 FROM {table} LIMIT 1').fetchone() is not None]
            if occupied:
                raise ValueError(f'the PostgreSQL database already has data ({", ".join(occupied)}) - migrating '
                                 'only ever fills an empty one, so nothing was copied')
            from psycopg2.extras import execute_values
            for table, columns, order in _MIGRATED_TABLES:
                rows = [tuple(row) for row in source.execute(
                    f'SELECT {", ".join(columns)} FROM {table} ORDER BY {order}')]
                if rows:
                    with conn.raw.cursor() as cursor:
                        execute_values(cursor, f'INSERT INTO {table} ({", ".join(columns)}) VALUES %s', rows,
                                       page_size=1000)
                copied[table] = len(rows)
            # The sequence comes across as SQLite kept it, not as MAX(id): an id handed out and since swept away
            # must not be handed out again.
            seq = source.execute("SELECT seq FROM sqlite_sequence WHERE name = 'events'").fetchone()
            if seq is not None and seq[0]:
                _set_events_sequence(conn, True, seq[0])
        return copied
    finally:
        source.close()
