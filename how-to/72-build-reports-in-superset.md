# How to build reports in Superset from your saved queries

**Time:** 30 minutes, with Docker. **You'll end up with:** charts, a filtered dashboard and a scheduled email in
Apache Superset, all read from QueryAPIGate's APIs. Superset holds one read-only key and no database password.

How it works: Superset talks to databases, not to REST APIs, so DuckDB stands between them. Superset sends DuckDB SQL,
DuckDB fetches a saved query's whole result as Parquet, and works out the chart's totals from it. Dates arrive as
dates and decimals as exact decimals. Nothing changes in QueryAPIGate.

Every command and result below was run against
[`deploy/superset`](https://github.com/AnanthaRajuC/QueryAPIGate/tree/main/deploy/superset), with Superset 6.1.0.
To add this to a Superset you already run, read the steps, then [In your own Superset](#in-your-own-superset).

## Step 1: Start it

```bash
docker compose -f deploy/superset/docker-compose.yml up --build -d --wait
```

The first run builds two images; after that it takes about 45 seconds. It starts:

| Service | What it is |
|---|---|
| `postgres` | `shop`, a database of 50,000 orders from January to September 2026. Also Superset's own tables. |
| `queryapigate` | The REST API on <http://127.0.0.1:5000>, configured from [`queryapigate.yaml`](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/deploy/superset/queryapigate.yaml). |
| `superset`, `superset-worker` | Superset on <http://127.0.0.1:8088> (`admin` / `admin`), and the worker that sends scheduled reports. |
| `redis` | Superset's chart cache, and the queue for its reports. |
| `mailbox` | Catches the emails, and shows them on <http://127.0.0.1:8025>. |

QueryAPIGate serves two APIs in the `reports` collection: `orders_report`, every order between two days, and
`revenue_by_month`, totals worked out by PostgreSQL. Superset's key may run those two and nothing else: it names no
connection, so it can't send SQL of its own.

```bash
curl 'http://127.0.0.1:5000/q/revenue_by_month?page_size=1' -H 'X-API-Key: superset-example-key'
```
```json
[{"month":"2026-01-01","region":"East","category":"Books","orders":456,"revenue":23246.65}]
```

## Step 2: Connect Superset

In Superset, **Settings > Database Connections > + Database**. Under *Supported databases* choose **DuckDB**, then
**Connect this database with a SQLAlchemy URI string instead**:

- **Display Name:** `QueryAPIGate`
- **SQLAlchemy URI:** `duckdb:///:memory:`

**Test connection**, then **Connect**. There is no address or key to type:
[`superset_config.py`](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/deploy/superset/superset/superset_config.py)
gives both to DuckDB each time Superset opens it.

## Step 3: A saved query as a dataset

In **SQL > SQL Lab**, pick the `QueryAPIGate` database and run:

```sql
SELECT * FROM read_parquet('http://queryapigate:5000/q/revenue_by_month?stream=true&format=parquet')
```

136 rows come back. The table icon beside **Limit** is **Save or Overwrite Dataset**: name it `revenue_by_month` and
**Save & Explore**. It's now a dataset like any other, ready for a chart: a bar chart with `month` across, `SUM` of
`revenue`, and `category` as the dimension.

**Keep `stream=true`.** It asks for every row. Without it the API answers with one page, 10 rows unless you ask for
more, and a chart would total those 10 without saying so.

The Console writes this line for any of your queries: **Integrations > Connect an app > Apache Superset**.

## Step 4: A dashboard's filters as the API's parameters

`orders_report` takes `since`, `until` and `region`. Save this as a second dataset, `orders_report`:

```sql
SELECT * FROM read_parquet('http://queryapigate:5000/q/orders_report?stream=true&format=parquet&since={{ (from_dttm or "2026-01-01")[:10] }}&until={{ (to_dttm or "2026-12-31")[:10] }}{% set regions = filter_values("region") %}{% if regions | length == 1 %}&region={{ regions[0] | urlencode }}{% endif %}')
```

Make a table chart from it (`region`, `SUM` of `total`, `COUNT(*)`), put both charts on a dashboard, and add a filter
on `region`. With no filter, the API sends 50,000 rows. With *West* picked, it sends 6,250, and with West and a time
range of March (`2026-03-01` to `2026-04-01`), 823. The totals were the same as PostgreSQL's each time.

The March table counts 797 orders, not 823, and 797 is right. Superset's time range leaves out its end date, but the
API's `until` includes it, so the 26 West orders of 1 April are sent too and Superset drops them.

Superset still applies its own filter to what arrives, so the parameters only save work; they can't make a chart
wrong. Two details keep it that way:

- **`| urlencode` on every filter value.** Superset puts the value straight into the SQL. Without it, a value with a
  quote in it can add SQL of its own. With it, the same value reaches the API as text, and is refused with a `400`.
- **`length == 1`.** The API takes one region. With two picked, nothing is passed, and Superset filters all the rows.

## Step 5: A report by email

**Settings > Alerts & Reports**, the **Reports** tab, **+ Report**. Choose the table chart as the content, **CSV** as
the format, a schedule, and an address such as `reports@example.com`. With a schedule of every minute, the mail is at
<http://127.0.0.1:8025> within two:

```csv
region,revenue,orders
North,1123162.5,18750
East,749292.5,12500
South,748942.5,12500
West,375722.5,6250
```

A report sent as text has the same table in the mail itself. **PNG and PDF reports need a browser** in the worker's
image, which this example leaves out: see
[Superset's guide](https://superset.apache.org/docs/configuration/alerts-reports/).

If QueryAPIGate refuses the call, no mail is sent, and the report's log says *Error*. A chart's data is kept for five
minutes here, though, so a report that runs inside them sends what was kept.

## Step 6: See what Superset read

```bash
curl 'http://127.0.0.1:5000/api/v1/history?key=superset&limit=2' -H 'X-API-Key: superset-example-admin'
```

Each call is a run under the `superset` key, with its rows and time. The Console shows the same in the key's usage and
each query's Metrics tab. They're all Superset's calls: the person looking at the dashboard is known to Superset, not
to QueryAPIGate.

## In your own Superset

1. **Install DuckDB in every Superset container**, the workers included: `duckdb`, `duckdb-engine`, and DuckDB's
   `httpfs` extension, as the example's
   [`Dockerfile`](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/deploy/superset/superset/Dockerfile) does.
2. **Copy the first part of `superset_config.py`** into yours, with `QUERYAPIGATE_URL` and `QUERYAPIGATE_KEY` in the
   containers' environment. If you already set `DB_CONNECTION_MUTATOR`, `FEATURE_FLAGS` or
   `DISALLOWED_SQL_FUNCTIONS`, merge them. It applies to every DuckDB database in that Superset.
3. **Make a key for Superset alone**, for a collection of report APIs:

   ```bash
   curl -X POST https://api.example.com/api/v1/api-keys -H 'X-API-Key: <admin key>' -H 'Content-Type: application/json' \
       -d '{"name": "superset", "connections": [], "collections": ["reports"], "allowed_ips": ["10.0.4.0/28"]}'
   ```

Two of those lines are what makes it safe:

- **DuckDB is locked to QueryAPIGate's address.** An ordinary DuckDB connection can read any file Superset can: here,
  `SELECT * FROM read_text('/etc/passwd')` from SQL Lab printed the server's file until these settings were added.
- **`allowed_ips` names Superset's own addresses.** DuckDB can show the key to someone who writes SQL. The config
  blocks the plain ways to ask, but not every way, so treat the key as known to anyone with SQL Lab on this database.
  With `allowed_ips`, a copied key gets a `401` from anywhere else. Behind a proxy, set `QUERYAPIGATE_TRUST_PROXY` too
  ([Restrict a key to IP addresses](18-restrict-a-key-to-ips.md)).

## Good to know

- **Total in the database when you can.** Every chart not in Superset's cache fetches the API's whole answer. On one
  laptop, a chart over all 50,000 orders took 0.5 s, and one over `revenue_by_month`'s 136 rows 0.2 s.
- **Keep Superset's chart cache on** (`DATA_CACHE_CONFIG`). A streamed answer isn't kept by a query's own `cache_ttl`.
- **No `max_rows` on this key**, and mind `QUERYAPIGATE_STREAM_MAX_ROWS`. Both cut a long answer short, and a chart
  totals what it got: with `max_rows: 1000`, 50,000 orders counted as 1,000.
- **A `rate_limit` needs room.** DuckDB makes two calls for each chart, a `HEAD` and a `GET`. A chart over the limit
  shows a `429` error.
- **Hide personal columns with a mask** on the key or the query: Superset gets them already masked
  ([Hide personal data](45-hide-personal-data-from-a-partner-or-an-ai-agent.md)).
- **A query that writes, or has steps, can't be a dataset**: neither can be streamed.
- **Don't use Shillelagh for this**, the connector for web APIs that comes with Superset. It reads one page: 10 rows,
  or at most 1,000. It also keeps answers by address alone, so one key can be shown another key's data.

## When something else fits better

- **Analysts who explore the database freely** need Superset connected to the database itself. This is for reports on
  the data you chose to publish.
- **Millions of rows per chart:** [deliver the query to a bucket](44-deliver-a-daily-file-to-a-partners-bucket.md)
  nightly as Parquet, and let Superset read the files.

## Clean up

```bash
docker compose -f deploy/superset/docker-compose.yml down -v
```

*Verified on 2026-12-15 with Superset 6.1.0, DuckDB 1.5.6 and PostgreSQL 16: chart totals equal to PostgreSQL's with
and without filters, CSV and text reports sent by Superset's scheduler, a report refused while the key was off, files
and other addresses refused to SQL Lab, and the key refused from an address outside `allowed_ips`. PNG and PDF reports
weren't run.*
