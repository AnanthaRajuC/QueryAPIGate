# How to run a slow query as a job, and have your backend told when it's done

**Time:** 20 minutes, with Docker and Python 3. **You'll end up with:** a month-end report that takes longer than a
request should, called as an API anyway - the call answers at once with a job, the report runs in the background, and
your backend gets a signed POST when it's ready and fetches the CSV.

> **Experimental** - async jobs and webhooks are new and may change in any minor release
> ([ADR 0035](../documentation/adr/0035-async-jobs-and-webhooks.md),
> [what experimental means](../CHANGELOG.md#versioning-and-compatibility)).

How it works: the app sends the call it already makes, `POST /q/month_end_report`, with one more header -
`Prefer: respond-async`. Everything a normal call checks is checked at once - the key's grants, the parameters, rate
limits - and the answer is `202 Accepted` with a job to poll. The query runs on a background thread as the same key,
through the same masks and limits. When it ends, a `job.finished` event is written, and a webhook POSTs it to your
backend, signed per [Standard Webhooks](https://www.standardwebhooks.com). The full reference is
[Async jobs](../documentation/API.md#async-jobs) and [Webhooks](../documentation/API.md#webhooks).

## Step 1: A database with a slow report

A test PostgreSQL with a year of orders; the report sleeps a few seconds so the wait is easy to see:

```bash
docker run -d --name report-db -p 5434:5432 -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=shop postgres:16
sleep 5
docker exec -i report-db psql -U postgres -d shop <<'SQL'
CREATE TABLE orders (id serial PRIMARY KEY, placed_at timestamptz NOT NULL, region text NOT NULL, total numeric(10, 2));
INSERT INTO orders (placed_at, region, total)
SELECT timestamptz '2026-01-01' + (random() * 334) * interval '1 day',
       (ARRAY['north', 'south', 'east', 'west'])[1 + (i % 4)], round((random() * 200)::numeric, 2)
FROM generate_series(1, 50000) AS i;
SQL
```

## Step 2: QueryAPIGate, with jobs and webhooks on

```bash
export QUERYAPIGATE_HOME=~/report-demo QUERYAPIGATE_API_KEY=admin-secret
export QUERYAPIGATE_JOBS=1 QUERYAPIGATE_WEBHOOKS=1 QUERYAPIGATE_WEBHOOK_ALLOW_HTTP=1
queryapigate serve
```

`QUERYAPIGATE_WEBHOOK_ALLOW_HTTP=1` lets a webhook point at `http://localhost`, for this guide only; in production a
webhook must be `https://` to a public address. The log says `Experimental: Async jobs ...` and
`Experimental: Webhooks ...` at startup.

## Step 3: The report, and a key for the app

In another terminal:

```bash
curl -s -X POST localhost:5000/api/v1/connections -H 'X-API-Key: admin-secret' -H 'Content-Type: application/json' \
    -d '{"name": "shop", "db": "postgres", "host": "127.0.0.1", "port": 5434, "user": "postgres",
         "password": "pw", "database": "shop"}'
curl -s -X POST localhost:5000/api/v1/queries -H 'X-API-Key: admin-secret' -H 'Content-Type: application/json' \
    -d '{"name": "month_end_report", "description": "Orders and revenue by region for one month",
         "connection_name": "shop", "publish": true,
         "sql": "SELECT region, count(*) AS orders, sum(total) AS revenue FROM orders CROSS JOIN (SELECT pg_sleep(8)) AS slow WHERE to_char(placed_at, '\''YYYY-MM'\'') = :month GROUP BY region ORDER BY region",
         "parameters": {"month": {"type": "str", "pattern": "^[0-9]{4}-[0-9]{2}$"}}}'
curl -s -X POST localhost:5000/api/v1/api-keys -H 'X-API-Key: admin-secret' -H 'Content-Type: application/json' \
    -d '{"name": "reports-app", "connections": [], "queries": ["month_end_report"]}'
```

Keep the `secret` from the last response: it's the app's key. `pg_sleep(8)`, run once, stands in for a report that
takes minutes; nothing about the query is specific to jobs - a key that may call `/q/month_end_report` may call it as a job.

## Step 4: A receiver for the webhook

Your backend's endpoint. This one, in Python's standard library, checks the signature and fetches the result; a real
one can use a [Standard Webhooks library](https://github.com/standard-webhooks/standard-webhooks/tree/main/libraries)
for the check. Save it as `receiver.py`:

```python
import base64, hashlib, hmac, json, os, time, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

SECRET = base64.b64decode(os.environ['WEBHOOK_SECRET'].removeprefix('whsec_'))
APP_KEY = os.environ['APP_KEY']


class Receiver(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers['Content-Length']))
        msg_id, stamp = self.headers['webhook-id'], self.headers['webhook-timestamp']
        expected = base64.b64encode(hmac.new(SECRET, f'{msg_id}.{stamp}.'.encode() + body, hashlib.sha256).digest())
        given = [sig.split(',', 1)[1].encode() for sig in self.headers['webhook-signature'].split()]
        if abs(time.time() - int(stamp)) > 300 or not any(hmac.compare_digest(expected, s) for s in given):
            self.send_response(401)
            self.end_headers()
            return
        self.send_response(204)
        self.end_headers()
        event = json.loads(body)
        print(event['type'], json.dumps(event['data']), flush=True)
        data = event['data']
        if event['type'] == 'job.finished' and data['status'] == 'succeeded':
            req = urllib.request.Request(f"http://localhost:5000{data['result_url']}", headers={'X-API-Key': APP_KEY})
            with urllib.request.urlopen(req) as answer:
                print(answer.read().decode(), end='', flush=True)


HTTPServer(('127.0.0.1', 8765), Receiver).serve_forever()
```

It answers `204` before it does the work: a webhook gets 10 seconds to be acknowledged, and a backend's real work
belongs on its own queue. A repeated `webhook-id` is the same event again - delivery is at least once, so a real
receiver keeps the ids it has handled.

## Step 5: The webhook

```bash
curl -s -X POST localhost:5000/api/v1/webhooks -H 'X-API-Key: admin-secret' -H 'Content-Type: application/json' \
    -d '{"name": "reports", "url": "http://localhost:8765/", "types": ["job.finished"],
         "filters": {"query": "month_end_report"}}'
```

```json
{"name": "reports", "url": "http://localhost:8765/", "types": ["job.finished"], "filters": {"query": "month_end_report"},
 "active": true, "secret": "whsec_...", "delivery": {"delivered": 0, "dropped": 0, "failing": false, ...}, ...}
```

**The secret is shown only this once.** Start the receiver with it and the app's key:

```bash
WEBHOOK_SECRET='whsec_...' APP_KEY='<the app key>' python3 receiver.py
```

Then check the two can talk: `POST /api/v1/webhooks/reports/test` sends a `webhook.test` event at once and answers
with the status it got.

```bash
curl -s -X POST localhost:5000/api/v1/webhooks/reports/test -H 'X-API-Key: admin-secret'
```

```json
{"status": 204, "error": null, "delivered": true}
```

## Step 6: Call the report as a job

```bash
curl -si -X POST localhost:5000/q/month_end_report -H 'X-API-Key: <the app key>' -H 'Prefer: respond-async' \
    -H 'Content-Type: application/json' -d '{"params": {"month": "2026-11"}, "format": "csv"}'
```

```http
HTTP/1.1 202 ACCEPTED
Location: /api/v1/jobs/job_5d0c...
Preference-Applied: respond-async
Retry-After: 2

{"id": "job_5d0c...", "status": "queued", "query": "month_end_report", "kind": "saved", "format": "csv", ...}
```

The answer is at once. A call that would be refused is refused here, not later - try `"month": "November"` and you get
the same `400` the synchronous call gives. About eight seconds later the receiver prints:

```
job.finished {"type": "job.finished", "source": "job", "occurred_at": "...", "kind": "saved", "query": "month_end_report", "version": 1, "connection_name": "shop", "job": "job_5d0c...", "status": "succeeded", "rows": 4, "result_url": "/api/v1/jobs/job_5d0c.../result"}
region,orders,revenue
east,1110,113630.43
north,1078,112566.80
south,1096,108913.27
west,1134,114053.41
```

An app that has no backend to receive a webhook polls instead: `GET /api/v1/jobs/<id>` with its key, every
`Retry-After` seconds, until `status` is `succeeded` (`result_url` is then set) or `failed` (with an `error` and its
`code`). Or it holds the event stream open: `GET /events?type=job.finished` with its key hears its own jobs end.

## Going to production

- **Set `QUERYAPIGATE_ENCRYPTION_KEY`**, so webhook secrets are stored encrypted, as connection passwords are.
- **A webhook must be `https://` to a public address.** A name that resolves to a private, loopback or link-local
  address is refused, every time it's resolved, and the connection goes to the address checked. A receiver inside
  your network is listed in `QUERYAPIGATE_WEBHOOK_ALLOWED_HOSTS`; behind an egress proxy, `HTTPS_PROXY` is honoured.
- **Rotate the secret** with `POST /api/v1/webhooks/reports/rotate`: both secrets sign for a day (`grace_minutes`), so
  the receiver can move to the new one at any point in it.
- **A receiver that's down** gets each event again after 10 s, 1 min, 10 min, 1 h, then every 6 h, in order; after 24
  hours without an acknowledgement the webhook is `failing` and raises the `webhook_failing` alert. Its state is on
  `GET /api/v1/webhooks/reports` (`delivery`).
- **Size the job workers.** Each `queryapigate serve` runs `QUERYAPIGATE_JOB_WORKERS` jobs at a time (default 2), off
  the request threads; a caller may have `QUERYAPIGATE_JOB_MAX_QUEUED` (10) waiting. A job's time limit is
  `QUERYAPIGATE_JOB_TIMEOUT` (an hour), and its result is kept `QUERYAPIGATE_JOB_RETENTION_HOURS` (24), up to 64 MiB
  gzipped - larger, deliver it with an [export](../documentation/API.md#exports-to-object-storage).
- **Watch it** on `/metrics`: `queryapigate_jobs{status="queued"}` and `queryapigate_jobs_oldest_queued_seconds` say
  the workers can't keep up.

## Clean up

```bash
docker rm -fv report-db
rm -rf ~/report-demo
```

*Verified on 2026-12-05 with PostgreSQL 16 and Python 3.12 for the receiver: the `202` at once, the bad month refused
before any job, the `webhook.test` delivered, and the `job.finished` POST a second after the 8-second report ended,
its signature checked and its CSV fetched with the app's key.*
