# ADR 0035: Async jobs and outbound webhooks: a long query answered later, and events pushed to a URL

- **Status:** Accepted (2026-12-05) - both phases built together, each experimental. Built as decided below, with
  the differences in "As built".
- **Date:** 2026-12-01
- **Backlog:** #108. Closes the last gap of #107's check against common API practice, and the use case parked on
  2026-11-10: a call starts work in the backend, and its result reaches the user's app when it's ready.

## Context

Every call to QueryAPIGate is answered in the request that made it:

- **`/q/<name>`** runs the query and answers with the rows, within `QUERYAPIGATE_QUERY_TIMEOUT` (30 seconds by
  default). A query that needs ten minutes - a month-end report, a large aggregation on a warehouse - can't be called
  at all: raising the timeout for one query raises it for every caller, and holds a request thread, an HTTP connection
  and every proxy between them open for those ten minutes. A dropped connection loses the result.
- **The event log** (`events`, ADR 0020) records every run, and `GET /events` and `queryapigate events` stream it over
  Server-Sent Events. A client has to hold a connection open to hear anything. A backend - a CRM, a ticketing system,
  a serverless function - can't: it wants a POST when something happens. BACKLOG #30 and #59 both left "webhook push
  delivery (signed, retried, dead-lettered)" as "the natural next consumer of this table".

So, today:

- a long query is impossible, or a timeout raised for everyone;
- "tell me when it's done" means polling, or an open SSE stream;
- an outside system learns of a run only by polling `GET /api/v1/history`.

API gateways and data APIs answer these the same two ways, and the HTTP standards name them:

- **Async requests:** `Prefer: respond-async` (RFC 7240) asks for `202 Accepted` and a `Location` to poll
  (RFC 9110 15.3.3), instead of waiting.
- **Webhooks:** a signed POST per event, retried until acknowledged. The Standard Webhooks specification
  (standardwebhooks.com) fixes the headers and signature so receivers can use existing libraries.

What exists to build on:

- **Leases.** Exports (ADR 0004) take a per-run lease in the store, so one instance runs it and a crashed run is
  taken over. Audit streaming (ADR 0012) keeps a per-output cursor and lease, and delivers at least once.
- **The event log**, with per-caller visibility and subscription filters (`events.parse_filters()`), in the store or
  in ClickHouse (ADR 0029).
- **Secrets at rest:** a stored secret is encrypted the way a connection password is (`store.py`), and shown once.
- **Governance:** `run_saved()` applies grants, masking, limits, quotas and history for every front door. A job must
  go through it too, not around it.

## Decision

Two features in one design, because each is half of the answer: **async jobs** run a call later, and **webhooks** say
when it's done. Each works alone too, so they ship in that order, each experimental (section 8).

### 1. Async jobs: `Prefer: respond-async`

A call to `/q/<name>` or `/execute_sql` that sends `Prefer: respond-async` isn't run in the request:

```http
POST /q/month_end_report HTTP/1.1
Prefer: respond-async
X-API-Key: ...

{"params": {"month": "2026-11"}, "format": "parquet"}
```

```http
HTTP/1.1 202 Accepted
Location: /api/v1/jobs/job_8f2c1a9e
Preference-Applied: respond-async

{"id": "job_8f2c1a9e", "status": "queued", "query": "month_end_report", "created_at": "..."}
```

- **Everything a synchronous call checks is checked before the 202:**
  - the caller's grants and the query's reach;
  - the parameters, against their rules;
  - the body size;
  - rate limits and quotas, so a job counts as a call when it's accepted.

  A call that would be refused is refused the same way, synchronously. Only the running is deferred.
- **Pages don't apply.** A job runs the whole result, as `?stream=true` does (`QUERYAPIGATE_STREAM_MAX_ROWS` caps it),
  in the format asked for. `page`, `page_size` and `cursor` with `respond-async` are `400 invalid_paging`.
- **Without the header** nothing changes. A server with jobs off (section 8) ignores the preference, as RFC 7240
  allows, and answers synchronously - with no `Preference-Applied`, so the client can tell.
- **Writes** may run as jobs, under the same rules as the synchronous call (grants, `allowed_write_ops`, the read-only
  guard). `Idempotency-Key` applies at submission: a retried submit gets the same job back, not a second job.
- **The data plane** forwards a call with `Prefer: respond-async`; Python owns jobs.

### 2. Running a job

- **The queue is the store:** a `jobs` table. Each row holds:
  - workspace, `id`, the caller (key or user name), and the call - query, version, connection, values, format, SQL
    for an ad-hoc one;
  - `status`: `queued`, `running`, `succeeded`, `failed` or `cancelled`;
  - the times, a lease, and the result or the error.
- **Who runs it:** a runner thread in each `queryapigate serve` process - on by default when jobs are on - claims
  `queued` jobs under a lease, oldest first. It runs at most `QUERYAPIGATE_JOB_WORKERS` at a time per process
  (default 2), so jobs never take the request threads.

  A lease outlives a crashed runner only until it expires; then the job is retried once, and failed on a second
  crash. A write job that may have committed before the crash is **not** retried: it is failed with
  `job_interrupted`, saying it may have run.
- **As whom:** the job runs as its caller **as they are when it starts**: their key or role is resolved again, and
  their grants, masking and limits apply. A key revoked or expired while the job waited fails it
  (`unauthorized`) - a queue isn't a way to outlive a revocation.
- **Through the same path:** `run_saved()` or the ad-hoc path, with `transport: "job"`. So history, masking,
  `max_concurrent`, the query's own limits, live-query signals for a write, and tracing all apply as they do for a
  call.
- **Its own time limit:** `QUERYAPIGATE_JOB_TIMEOUT` (default 1 hour), separate from `QUERYAPIGATE_QUERY_TIMEOUT`.
  That's the reason jobs exist. A key's own `query_timeout` still bounds its jobs, and the request may ask for less.
- **Limits on the queue:** a caller has at most `QUERYAPIGATE_JOB_MAX_QUEUED` jobs queued or running (default 10).
  Beyond that, `429 too_many_jobs`. A job also holds a `max_concurrent` slot while it runs, like any query.

### 3. The job resource

| Route | What |
|---|---|
| `GET /api/v1/jobs/{id}` | Status, times, the call (never parameter values for another caller), rows, and `result_url` once succeeded, or the error (`{error, code}`) once failed. `Retry-After` while queued or running. |
| `GET /api/v1/jobs/{id}/result` | The result, in the format asked for, with the headers a synchronous call sends (`X-Row-Count`, `Content-Disposition`). Compressed like any response. |
| `DELETE /api/v1/jobs/{id}` | Cancel: a queued job never runs. A running one is stopped at its next row (see "As built"). A write already committed stays committed. |
| `GET /api/v1/jobs` | The caller's jobs, newest first, cursor-paged, filtered by `status` and `query`. |

- **A job, and its result, are its caller's.** Another key, or another user, gets `404 job_not_found`, the same as for
  a job that never existed. Administrators with `jobs.read` see every job's status in their workspace - never its
  rows, and never its parameter values, which can be personal data. With `jobs.cancel` they may cancel one.
- **Results are kept in the store,** compressed, for `QUERYAPIGATE_JOB_RETENTION_HOURS` (default 24), up to
  `QUERYAPIGATE_JOB_RESULT_MAX_BYTES` (default 64 MiB compressed).
  - A result larger than that fails the job with `job_result_too_large`, naming an export - a destination in object
    storage - as the way to deliver it (ADR 0004).
  - Results don't go to the run store: they're data, not history.
  - A forgotten result is `410 job_result_expired`; the job's record stays a week.
- **IDs are unguessable** (`job_` and 128 random bits), though ownership, not secrecy, is what protects them.

### 4. Hearing that a job finished

When a job ends, a `job.finished` event goes to the event log, with the job's id, status, query, row count and
`result_url` - never its rows. So, with nothing more built:

- **an app** holding an SSE stream (`/events?type=job.finished`) hears it - a key sees its own events, so a user's app
  sees its own jobs;
- **a webhook** (section 5) can POST it to a backend.

That is the parked use case, end to end:

1. a user's app calls a query with `Prefer: respond-async`;
2. the job runs, up to an hour;
3. the app's open stream - or the app's backend, through a webhook - hears `job.finished`;
4. it fetches `result_url` with its own credentials.

No rows travel through an event or a webhook, so masking and grants are applied once, at the fetch.

### 5. Outbound webhooks

A webhook is a subscription to the event log, delivered by POST:

```json
{"name": "crm-sync", "url": "https://crm.example.com/hooks/queryapigate",
 "types": ["job.finished", "query.run"], "filters": {"query": "new_signups", "status": "success"},
 "active": true}
```

- **What it receives:** events of its workspace, of the `types` it names. Each type is a kind of event the log
  already has or gains:
  - `query.run`;
  - `job.finished`;
  - `write_request.created` - an agent's write waiting for approval (ADR 0008);
  - `live.changed` - a live query's result changed (ADR 0033), naming the query, never its rows.

  The `filters` are the event stream's (`query`, `connection`, `status`, `kind`), narrowing never widening. It sees
  what a key with the webhook's `as_key` grants would see on `/events` - its own runs - or, without `as_key`, every
  event of the workspace, which needs `webhooks.write` (owners and admins) to set up.
- **The request**, per the Standard Webhooks specification:
  - one event per POST, its body the event as the stream sends it (`{"id", "type", "occurred_at", "data"}`);
  - `webhook-id` (the event's id, constant across retries, so a receiver drops a repeat);
  - `webhook-timestamp`;
  - `webhook-signature: v1,<base64 HMAC-SHA256 of id.timestamp.body>`.
- **The signing secret** is made by the server (`whsec_` + 32 random bytes), shown once, and stored encrypted like a
  connection password. Rotating it signs with both the old and the new secret for 24 hours (space-separated
  signatures, as the spec allows), so a receiver can roll over without dropping one.
- **Delivery,** like audit streaming:
  - each webhook has a cursor, the last event id acknowledged, and a lease, in the store - one instance delivers it at
    a time, in event order;
  - a 2xx within 10 seconds acknowledges;
  - anything else, a timeout or a connection error is retried with backoff - 10 s, 1 min, 10 min, 1 h, then every
    6 h - while the event is still in the log (`QUERYAPIGATE_EVENTS_RETENTION_HOURS`).

  At least once, in order, per webhook. An event that ages out of the log before delivery is counted as **dropped**
  (`/metrics`, and the webhook's `dropped` count), never silently.
- **A failing webhook** - nothing acknowledged for 24 hours - is marked `failing`, raises a new `webhook_failing`
  alert, and keeps retrying at the slowest pace until fixed or switched off. Its last error (status, or the
  connection's reason; never the response body) is on its resource: `GET /api/v1/webhooks/{name}`.
  `POST .../test` sends a `webhook.test` event at once.
- **Throughput:** one request at a time per webhook keeps order. A receiver that takes 100 ms caps a webhook at
  about 10 events a second. For every run of a busy server, the run store or `/events` is the tool. `query.run`
  without a `query` filter is allowed, and the Console says so.

### 6. Where a webhook may point: SSRF

A webhook makes the server send requests to a URL an administrator chose. That's the server-side request forgery
case OWASP's API7 is about, aimed at the server's own network: a cloud metadata endpoint, an internal admin port, the
database itself.

- **`https://` only.** `http://` is refused, except to `localhost` with `QUERYAPIGATE_WEBHOOK_ALLOW_HTTP=1`, for
  development.
- **The address is checked when the request is made,** not only when the webhook is saved - DNS can change. The host
  is resolved, and the request goes to the address checked, so it can't be rebound between the check and the
  connect. Loopback, private (RFC 1918, RFC 4193), link-local - which includes `169.254.169.254`, the cloud metadata
  service - CGNAT, multicast and unspecified addresses are refused, unless the host is listed in
  `QUERYAPIGATE_WEBHOOK_ALLOWED_HOSTS` (for a receiver inside the network, on purpose).
- **No redirects followed.** A 3xx is a failed delivery, not a new destination.
- **Through a proxy** when `HTTPS_PROXY` is set - the usual egress control.
- **Nothing comes back:** the response body is read up to 4 KiB and discarded, and only its status is kept.

### 7. Governance

- **New capabilities:**
  - `webhooks.read` / `webhooks.write` - owners and admins, developers read;
  - `jobs.read` / `jobs.cancel` - owners and admins.

  Creating, changing, rotating and deleting a webhook is audited.
- **Configuration as code:** webhooks are a kind (`webhooks`), with the secret as a `${VAR}` reference or written by
  the server. Jobs are not: they're runs, not configuration.
- **Workspaces:** a webhook, a job and a job's result belong to one workspace (ADR 0023) and never see another's
  events.
- **Data protection:**
  - a job keeps its parameter values and its result for the retention window - DATA_PROTECTION.md gains both;
  - a webhook keeps its URL and secret;
  - `history forget` (the right to erasure) also deletes the caller's jobs.

### 8. Rollout

- **Phase 1, async jobs:** sections 1 to 4, with `job.finished` on the event stream. `QUERYAPIGATE_JOBS=1` turns them
  on - off by default while experimental, since it starts runner threads and stores results.
- **Phase 2, webhooks:** sections 5 and 6, `QUERYAPIGATE_WEBHOOKS=1`. Phase 1 is useful without it: an app polls or
  listens on SSE.
- **Both experimental** (`experimental.py`) until they meet the graduation terms in CHANGELOG.md: tested in CI end to
  end - a job on every engine, webhooks against a real receiver, the SSRF rules against a resolver that lies - a
  security review, and a release without changing shape.
- **Console:** a Jobs page (the caller's and, for administrators, everyone's) and a Webhooks page under Delivery,
  beside exports.
- **Not in this ADR:**
  - jobs over MCP - the MCP specification's own long-running "tasks" are still a draft; when stable, they map onto
    jobs;
  - jobs scheduled by the server itself - exports keep their clock outside;
  - rows in webhooks.

## Alternatives considered

- **Raise the timeout instead.** It holds a connection, a thread and every proxy for the whole run, and loses the
  result when anything between drops it. Proxies and load balancers often cap a request at 60 to 120 seconds anyway.
  Rejected.
- **`?async=true` instead of `Prefer: respond-async`.** Simpler to type, but non-standard. Generated clients and
  HTTP libraries already know RFC 7240, and the header stays out of the query's parameters, which every other
  argument on `/q/` competes with. A preference the server may ignore is the honest shape. Chosen: the header.
- **Results in object storage only.** Every job would need a destination configured, and the caller would need
  access to the bucket, or a signed URL that outlives the caller's grants. Keeping results in the store, capped,
  keeps the fetch under the same grants as the call. Exports remain the way to deliver large results. Chosen: the
  store, capped.
- **A separate job queue** (Redis streams, Celery, a broker). One more moving part to run and secure. The store
  already does leases for exports and audit delivery, at the rates jobs come at (a few a second, not thousands).
  Rejected for now; the `jobs` table keeps the door open.
- **Rows in webhook payloads.** Simpler for a receiver, but rows would travel to a URL outside the grants that
  produced them, unmasked by anything the receiver's own credentials would apply, and be retried and logged by
  systems this server doesn't control. Rejected: an event says what happened; the data is fetched with credentials.
- **Webhooks on alerts** (Slack, PagerDuty). BACKLOG keeps alert notification to Alertmanager and Grafana, from
  `/metrics` or `/api/v1/alerts`. A webhook on `query.run` with `status: error` covers the simple case. Not added.

## Consequences

- **Good:**
  - a query that takes minutes can be an API;
  - an app learns its job is done without polling;
  - an outside system is told of runs, approvals and changes without holding a connection;
  - both use the standards client libraries already speak (RFC 7240, Standard Webhooks).
- **Cost:**
  - three new tables (`jobs`, `webhooks`, `webhook_deliveries`) and a schema version;
  - runner and delivery threads in every server process;
  - a new outbound-network surface, with its SSRF rules to keep right;
  - results held in the store for a day - storage, and data at rest to account for.
- **Risk:**
  - **A queue fills the store.** It's capped per caller, results are capped in size and kept 24 hours, and
    `/metrics` gains the queue's depth and age.
  - **A receiver too slow to keep up.** Lag is visible, events past retention are counted as dropped, and a failing
    webhook alerts.
  - **The SSRF rules are where a mistake would hurt most.** They're tested against a resolver that answers a private
    address on the second lookup, and reviewed before either phase graduates.

## Decisions (2026-12-05)

1. **Phase order:** both together, each experimental and off by default.
2. **Results:** in the store, capped at 64 MiB compressed; larger ones fail and point at exports.
3. **Event types:** all four - `query.run`, `job.finished`, `write_request.created`, `live.changed`.
4. **Private network targets:** refused unless the host is allowlisted.

## As built

- **Job routes** are their own blueprint (`jobs.py`), not the Management API's: every caller - a key, a user, an
  administrator - reaches their own jobs there; `jobs.read` and `jobs.cancel` are checked in the routes.
- **A job replays the call** through the same view (`run_named_query()`, `execute_sql_endpoint()`) in a request
  context of its own, with the saved query's version pinned to the one checked at submission. A read streams (JSON
  as NDJSON, joined into an array as it's stored); a write runs as the paged call does, a page as large as the server
  allows - the stream path is read-only.
- **Formats:** `json`, `ndjson`, `csv`, `tsv` and `parquet` - the streamable ones, and JSON. XML, YAML and XLSX are
  `400 invalid_format` as a job.
- **Cancelling a running job stops it at its next row,** not mid-statement: the renewer thread sees the request (a
  column, so on any instance) and the runner closes the stream, which ends the statement. The engines have no
  interrupt callable from another thread, so a statement that hasn't produced a row runs until it does or its time
  limit ends it.
- **A signed-in user's token** isn't checked again when the job starts - its expiry was checked at submission; their
  role is looked up again from the stored claims. A key is matched by its creation time too, so a new key given a
  deleted key's name doesn't inherit its jobs.
- **`job.finished`'s `status`** is the job's (`succeeded`, `failed`, `cancelled`); the stream's `status` filter reads
  it as `success` or `error`.
- **Webhook drops** are decided by the deliverer: an event of its types still undelivered within ten minutes of
  leaving the log is skipped and counted. On PostgreSQL only events older than five seconds are delivered, so the
  cursor never passes an id whose transaction hasn't committed yet.
- **Configuration as code:** a webhook's `secret` may be left out of a file - the server makes one, seen by rotating
  it - or given as a `${VAR}`.

