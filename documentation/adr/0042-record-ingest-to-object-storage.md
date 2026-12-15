# ADR 0042: Record ingest: posted records, saved to object storage

- **Status:** Proposed (2026-12-15)
- **Date:** 2026-12-15
- **Backlog:** #115.
- **Builds on:** destinations and their credentials ([ADR 0004](0004-exports-to-object-storage.md),
  `destinations.py`), the field rules a list of objects already has ([ADR 0040](0040-multi-query-transactions.md),
  `params.py`), store leases (`exports.py`), and typed columns ([ADR 0034](0034-typed-result-columns.md)).

## Context

A team has an app whose users post records at high volume: events, readings, clicks, form entries. They want
QueryAPIGate to check each post and save the records to their own object storage, here SeaweedFS, which speaks the S3
protocol.

QueryAPIGate already reads files from SeaweedFS, writes exports to it, and queries Iceberg tables on it through Trino.
Nothing takes a post and saves it there.

**What works today, with no new code,** is to go through a database: a saved write query inserts the records into
PostgreSQL, and an incremental export writes the new rows to SeaweedFS as Parquet. On one laptop (see
[Measurements](#measurements)) that took 1,493 posts a second with one record each, or 576 posts a second with 100
records each, which is 57,600 records a second. An incremental export then moved 713,054 rows in 7.8 seconds. **It
remains the right answer for most teams,** because a record can be read back, corrected and deleted as soon as it is
saved.

It stops fitting when the database is only a stop on the way:

- it grows with every record, so someone has to prune it;
- every record is written twice;
- an export that follows a serial id can skip a row that committed late, unless its SQL leaves a settling time.

**The obvious design doesn't work.** One object per post reached about 2,850 posts a second at best, and it leaves
millions of tiny files. Reading about 29,000 of them back failed here with a connection error. So records have to be
batched, and that raises the question this ADR is mostly about: **when may the server answer "saved"?**

## Decision

Add a **dataset**: a named place that records are posted to, with rules for each field and a destination. A post is
answered only once its records are in object storage. A background step then turns the small batches into Parquet.

```
 POST /ingest/datasets/clicks
        |  check the key, the limits and every field
        v
 wait for this process's next batch, at most 50 ms
        |  one PUT for the whole batch
        v
 <destination>/clicks/_landing/...ndjson  -->  202, "saved"
        |  about once a minute: compaction, under a lease
        v
 <destination>/clicks/data/date=2026-12-15/hour=09/<id>.parquet  -->  read by DuckDB, Trino, Spark
```

### 1. The dataset

```json
{
  "name": "clicks",
  "destination": "seaweed",
  "fields": {
    "event_id": {"type": "str", "max_length": 64},
    "page": {"type": "str", "max_length": 500},
    "duration_ms": {"type": "int", "min": 0, "required": false},
    "user_id": {"type": "str", "from_claim": "sub"}
  },
  "id_field": "event_id",
  "max_records": 1000
}
```

- **`fields`** take the rules a saved query's list of objects takes: `type`, `required`, `enum`, `min`, `max`,
  `max_length`, `pattern`. A field that isn't declared is refused. Names starting with `_` are reserved.
- **`from_claim`** fills a field from the signed-in user's token. A caller who sends that field is refused, so one user
  can't post as another. An object's fields don't support this today, so it is new work in `params.py`.
- **`destination`** is an existing destination with an `s3://` address. SeaweedFS is one through its `endpoint`.
- **`id_field`** is optional and is used to drop repeats (section 4).
- **The server adds** `_received_at` (UTC), `_key` (the key or user that posted) and `_batch`.
- **Fields can be added, not changed.** A new field must be optional, and older files read it as null. Changing a type
  or removing a field would leave files that don't read together, so that needs a new dataset.

A dataset is a workspace object, managed at `/api/v1/datasets`, in the Console, and in configuration files as
`datasets`. Changes to it are audited. Deleting one stops posts, compacts what is waiting, and leaves every data file
where it is.

### 2. Posting

`POST /ingest/datasets/<name>`, with an API key or a token like any other call. The caller's workspace is the
dataset's.

- **The body** is one record or an array as `application/json`, or one record per line as `application/x-ndjson`. At
  most `max_records` records (1,000 by default, 10,000 at most) and 1 MiB, inside the server's
  `QUERYAPIGATE_MAX_REQUEST_BYTES`.
- **All or nothing.** One invalid record refuses the post with a `400` that names the record and the field, as
  `records[3].duration_ms`.

| Answer | Meaning |
|---|---|
| `202 {"accepted": 100, "batch": "..."}` | The records are in object storage. They can be queried after the next compaction. |
| `400`, `413` | Nothing was saved. Fix the post. |
| `401`, `403`, `404` | Nothing was saved. |
| `429`, with `Retry-After` | Over the caller's rate limit. Nothing was saved. |
| `503 ingest_unavailable`, with `Retry-After` | Storage didn't confirm the batch. **It may still have been saved.** Send it again. |

It is `202` rather than `201` because the records are safe but can't be read yet.

### 3. When a post is saved

**A post is answered after the batch holding it is in object storage, never before.**

Each server process collects the records waiting for a dataset and writes them as one object. An idle dataset is
written at once. A busy one is written at most every 50 ms (`QUERYAPIGATE_INGEST_WINDOW_MS`), or as soon as 8 MiB is
waiting. Every request in the batch is then answered.

- **The server keeps nothing.** If it is killed, each post it had answered is already in storage, and the clients of
  the rest get an error and retry. No disk or volume is needed, so it runs the same on Kubernetes with `emptyDir`.
- **A failed write is retried once** under the same object name, so the retry can't make a second copy. After that the
  batch is refused with `503`.
- **If storage is down, posts are refused** within a few seconds. The S3 client's defaults took 5.1 seconds to give up
  here, and a 1-second connection timeout with one retry took 0.9 seconds. Clients have to keep their records and try
  again.
- **If too much is waiting,** new posts get `503` instead of filling memory.

**"Saved" means what the storage makes it mean.** SeaweedFS keeps one copy unless replication is set, and forces each
write to disk only where `fs.configure -fsync` says so. That setting cost about 1 ms a write here. The guide must tell
people to set both for the dataset's prefix, because QueryAPIGate can't see whether they are set.

### 4. Delivery: at least once

A client that gets no answer, or a `503`, has to send again, and the first attempt may have been saved. So a record can
be stored twice, but an acknowledged one isn't lost by the server.

- **With `id_field`,** compaction keeps the first record for each id within the file it writes.
- **Repeats that land in different files stay.** A reader who needs exactly one uses `QUALIFY row_number() OVER
  (PARTITION BY event_id ORDER BY _received_at) = 1`. The Console offers a saved query that does this.
- **`Idempotency-Key` is refused here** with a `400` that points to `id_field`. Honouring it takes a store row per
  post, which would make the store the limit. Ignoring it silently would mislead the client.

### 5. Compaction

A thread in each server process looks for waiting batches about once a minute (`QUERYAPIGATE_INGEST_COMPACT_SECONDS`).
A lease in the store lets one process work on a dataset at a time:

1. Finish the open plan, if an earlier process left one.
2. List waiting objects from one hour of receipt, up to 5,000 objects or 256 MiB, and **record a plan in the store**:
   exactly these inputs, and the one output name.
3. If the output already exists, an earlier process wrote it: go to step 5. An S3 object appears complete or not at
   all, so existing means finished.
4. Read the inputs and write the Parquet file. If an input is missing, write nothing, keep the plan and raise an alert.
5. Mark the plan written, delete its inputs, and close it. Repeat until nothing waits.

The fixed plan is what makes a crash safe. Whoever takes over uses the same inputs and the same output name, so the
records can't end up in two files. A slow process that has lost its lease can at worst write the same rows to the same
name again. An object that arrives late is in no plan yet, so the next one takes it, and nothing needs a settling time.

Inputs are read into a temporary local file. The Parquet file is written by the DuckDB writer exports use, which is
locked to the destination's prefix.

**One plan covers one hour,** so a busy dataset gets about 60 files an hour. Merging those into larger ones, or into an
Iceberg table, is left to Trino or Spark.

### 6. Reading it back

A DuckDB files connection on the dataset's `data/` folder, and saved queries over it, as with any Parquet today. Grants,
masking and limits apply as usual. Records appear one to two minutes after they are posted. An app that must read its
own write straight away should post to a database instead.

### 7. Who may post, and what is recorded

- **A new grant, `datasets`,** lists the datasets a key or role may post to. It is empty by default. `allow_writes`
  doesn't include it: permission to change a database isn't permission to fill a bucket, and the reverse.
- **New capabilities** `datasets.read` (everyone with a role) and `datasets.write` (owners and admins).
  [ADR 0041](0041-administrator-data-scopes.md) would need a scope rule for these operations.
- **A post counts as one call** for rate limits and quotas. Row quotas measure what is delivered, so they don't count
  posted records.
- **Accepted posts are not in run history.** A row per post would cost more than the ingest itself. `_key` and `_batch`
  in the data say who posted what, and the metrics hold the totals.
- **Metrics:** posts and records by dataset and outcome, time to save, objects waiting, and the age of the oldest. An
  `ingest_backlog` alert fires when that age passes 15 minutes.

### 8. Personal data

Records in files are harder to erase than rows in a table, and the guide must say so before anyone starts:

- `queryapigate history forget` doesn't reach them. Erasing one person means rewriting every file that holds them.
- **Masking applies when data is read through QueryAPIGate,** not to the files. Anyone with bucket access sees all of
  it.
- **Retention is the bucket's lifecycle rule,** on `data/` only. A rule that also covered `_landing/` could delete
  records before they are compacted.
- Encryption at rest is the bucket's. Compaction's temporary file is on the server's disk until the plan closes.

A team that must erase on request should use a database, or an Iceberg table that supports deletes.
[DATA_PROTECTION.md](../DATA_PROTECTION.md) and [THREAT_MODEL.md](../THREAT_MODEL.md) gain entries for all of this.

### 9. Security

- **Object names are made only from server values:** the dataset's checked name, the time and a random id. Nothing from
  a post is ever part of a name. This matters because the S3 client that writes batches isn't locked to the prefix the
  way DuckDB is.
- **The body is never copied through.** Records are parsed, checked and written out again, so a post can't slip in extra
  lines or fields.
- **Filling the bucket is the main abuse.** The limits are the rate limit, `max_records`, the body size, each field's
  `max_length`, and the bucket's own quota. The Console should warn about a text field without a `max_length`.
- **The credentials should be narrow:** read, write, list and delete under this one prefix.

### 10. Phases

All of it is experimental and off unless `QUERYAPIGATE_INGEST=1`.

1. **Post, save, compact,** in Python, with the API, configuration files, metrics and a guide. CI runs it against
   SeaweedFS, and kills a process at every step of compaction.
2. **The Console:** a Datasets page with the backlog, a sample post and the read query.
3. **The data plane.** A request that waits costs a whole thread in Python and almost nothing in Rust. This is where
   high volume at one record per post would come from. It is worth building only if phase 1 proves the shape.

It graduates after a security review, the crash tests, a load test on separate machines, and a release without changing
shape.

## Measurements

One laptop **on battery**, with the server, SeaweedFS 4.48 and the load generator all on it. 8 seconds a cell. These
are good for comparing the designs with each other, not for sizing. The prototype was a throwaway route in the real
app, using its real authentication and field rules, with 4 processes.

| What the server does before it answers | Clients | Records per post | Posts/s | p50 | p99 |
|---|---|---|---|---|---|
| Nothing saved (the ceiling) | 32 | 1 | 3,337 | 9 ms | 15 ms |
| Appends to its own disk, with fsync | 32 | 1 | 2,115 | 10 ms | 29 ms |
| **Writes the batch to SeaweedFS** | 32 | 1 | 2,001 | 15 ms | 23 ms |
| Writes a small Parquet file to SeaweedFS | 32 | 1 | 1,757 | 17 ms | 30 ms |
| Appends to its own disk, with fsync | 32 | 100 | 1,785 | 17 ms | 30 ms |
| **Writes the batch to SeaweedFS** | 32 | 100 | 1,222 | 19 ms | 52 ms |
| Appends to its own disk, with fsync | 256 | 1 | 3,726 | 67 ms | 107 ms |
| **Writes the batch to SeaweedFS** | 256 | 1 | 3,012 | 79 ms | 147 ms |
| **The same, at most every 50 ms** | 256 | 1 | 3,046 | 73 ms | 148 ms |
| The same, at most every 200 ms | 256 | 1 | 906 | 221 ms | 454 ms |

The 32-client rows ran 8 threads a process, the 256-client rows 64.

- **Waiting for SeaweedFS costs 5% to 32%** of the posts a local disk could take. That is the price of keeping nothing
  on the server.
- **Python is the limit.** Saving nothing at all reached 3,337 posts a second.
- **Records per post matter most.** 1,222 posts of 100 records is 122,200 records a second, about 60 times as many as
  one record per post.
- **A request that waits holds a thread.** With the 50 ms window and only 32 threads, arithmetic gives a limit of
  roughly 500 posts a second (not measured). A server that takes single-record posts needs more threads than usual.

Compaction, one process, separate script:

| Waiting objects | Records | List | Read | Write | Delete | Total |
|---|---|---|---|---|---|---|
| 1,200 | 18,000 | 0.08 s | 1.87 s | 0.05 s | 0.50 s | 2.5 s |
| 4,800 | 72,000 | 0.27 s | 7.49 s | 0.15 s | 2.16 s | 10.1 s |
| 1,200 | 1,200,000 | 0.08 s | 2.15 s | 0.93 s | 0.53 s | 3.7 s |

The number of objects sets the time, not the number of records. That is the reason for the 50 ms window: 4 processes
writing every 50 ms make at most 4,800 objects a minute, which took 10 seconds to compact. Without a window, 4
processes at about 10 ms a write could make five times that, and one compactor would barely keep up. At the measured
rate, one dataset outgrows its compactor at about 6 such servers. After that the window has to be longer.

## Alternatives considered

- **Append to the server's disk, answer, and upload later.** The fastest option, and it keeps accepting while storage is
  down. But a lost server takes acknowledged records with it. Every instance would need a persistent volume, which the
  Helm chart gives only in SQLite mode, and scaling down would need draining. Rejected as the default. It could return
  as a choice for teams who want to accept through an outage.
- **Write small Parquet files directly, with no landing step.** Records could be queried at once and no S3 client is
  needed, because DuckDB writes them. It took 12% fewer posts at one record each, and a busy dataset would still need
  merging, now with readers looking at the files being merged. Rejected, though a close second.
- **PostgreSQL as the queue.** This is today's route, and it stays the recommendation for most teams. Building it in
  would put the load on the store every other request depends on.
- **Redis Streams.** Redis is optional here, and its usual once-a-second sync can lose the last second of records.
- **Kafka, NATS or Redpanda.** Built for this, and the better choice for a team that already runs one or needs replay
  and several consumers. Requiring a broker for one feature is too much for everyone else.
- **Write to Iceberg directly.** It would solve merging and deletes. It also needs a catalogue and a commit per batch,
  and native Iceberg is planned for after 1.0 (#83).
- **One object per post.** Slower per record, and unreadable at volume.
- **Presigned uploads straight to the bucket.** Right for files (#109). For records, nothing would check the fields.

## Consequences

- An app can post records straight to a team's own object storage, checked and attributed, with no database to grow and
  no state on the server.
- **Clients have to retry, and may create repeats.** This is the part people will get wrong, so the guide starts there.
- **Records are visible after a minute or two,** not at once.
- **Storage is now on the request path.** When it is slow, posts are slow. When it is down, posts are refused.
- **A new dependency in use:** batches are written with `boto3`, which the Docker image already includes. A `pip`
  install needs the `aws` extra as well as `duckdb`.
- **New in the store:** a table of datasets, a table of plans, and a schema version. No row is added per
  post.
- **The gain over PostgreSQL is moderate until phase 3.** In rough runs on the same laptop it was about a third more
  posts at one record each, and twice as many at 100. The stronger reason is not having a database in the middle.

## Open questions

1. **What is the peak,** in posts a second and records per post, and can the app batch? Below roughly 1,000 posts a
   second, or with batching, today's PostgreSQL route is enough. This decides whether to build phase 1 at all.
2. **Refuse posts while storage is down** (proposed), or also offer the local-disk mode, with its risk of loss?
3. **All or nothing per post** (proposed), or save the valid records and report the rest, as #109 wants for phones?
4. **More field types.** `timestamp`, `date` and `decimal` would give better Parquet than text. Proposed for phase 1, if
   the parameter rules can gain them without changing saved queries.
5. **Quotas on records or bytes posted,** beside calls. Proposed: after phase 1.
6. **Gzipped bodies.** Useful for phones and already in #109. The size limit has to apply to the unpacked body.
7. **Compaction in the serving processes** (proposed), or also as a separate command, so its memory and CPU don't
   compete with requests?
