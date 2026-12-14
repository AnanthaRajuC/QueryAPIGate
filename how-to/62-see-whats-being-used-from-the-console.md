# How to see what's being used, from the Console

**Time:** 10 minutes. **You'll end up with:** a clear read on which keys, connections, queries and tools are
actually in use - which ones are busy, which are granted but never touched - without wiring up any external
monitoring.

There are two kinds of usage view in the Console, and it helps to know which you're looking at:

- **Activity over the last 30 days** - drawn from the run log, so it survives restarts. This is the sparklines and
  the per-key usage history below.
- **Live counts since this server process started** - in-memory, reset on restart. This is the "Usage" column on
  each table, the Metrics screen, and `/metrics`.

## 1. Activity sparklines: who's busy, who's idle

Five Console tables now carry a small 30-day **activity sparkline** per row - a GitHub-style graph of runs per day:

| Screen | One sparkline per… | Shows |
|---|---|---|
| **Access → API keys** | key | how much each key is used (and links to its details) |
| **Access → Roles** | role | the combined activity of the keys created from that role |
| **Data → Connections** | connection | traffic to each database |
| **Data → Caching** | cached query | which `cache_ttl` queries actually get hit |
| **MCP server** | tool | a saved-query tool's **MCP** calls (built-in tools show "—") |

A drawn line means traffic; a **flat baseline means "granted but never used in 30 days"** - often the most useful
thing on the screen, because it points at access you can take away. Hover any sparkline for the totals (for example
*"example-reporting: 28 runs over 30 days · 3 failed · peak 3/day"*).

[![The Connections screen: each connection with its type, host, database, status, usage and a 30-day activity sparkline](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/connections.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/connections.png)

*Data → Connections - one sparkline per connection.*

## 2. A key in full: the Details screen

On **Access → API keys**, each row has a **Details** link. It opens a page built entirely from that key's own
activity:

[![A key's Details page: its limits, then tabs for the APIs, databases and tables it reaches and its usage history, open on the APIs with their sparklines](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-21-key-details.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-21-key-details.png)

*A key's Details.*

- at the top, its limits and when it was **last used**;
- **APIs it can reach**: the saved queries, how each is granted, and a per-API sparkline scoped to this key, so you
  can see which of its granted APIs it actually calls;
- **Databases it can reach** and **Tables it can reach**: the connections and tables behind them, and its masking;
- **Usage history**: every call, with when, what, rows, duration and result. Filter it to one saved query or to
  ad-hoc SQL, to the calls that failed, or to the last hour, day, week or month.

Clicking a query there opens its SQL. This is the fastest way to answer "what has this partner's key been doing?"

## 3. Who's using how much: usage quotas

**Usage quotas** (ADR 0011) count calls and rows per caller, per day and per month, in the store - so they're
durable like the sparklines. `GET /api/v1/usage/quotas` is what the Console reads:

```bash
curl http://127.0.0.1:5000/api/v1/usage/quotas -H 'X-API-Key: demo-key'
```

```json
{"items": [
  {"caller": "example-dashboard", "per": "month", "period": "2026-10", "calls": 24, "rows": 8013, ...},
  {"caller": "example-executive", "per": "month", "period": "2026-10", "calls": 19, "rows": 6937, ...},
  ...]}
```

These are the numbers a key's quota is measured against ([Give a partner a quota and a concurrency
cap](52-give-a-partner-a-quota-and-a-concurrency-cap.md)).

## 4. Every API together: the Metrics screen

**Observability → Metrics** shows every API in the workspace the way a query's own Metrics tab shows one: tabs down the
left for Performance (latency percentiles p50 to p99), Availability, Activity (runs by hour or day, and by API), APIs,
Callers and Served by, over the last 24 hours, 7, 30 or 90 days, or a range of your own - Custom, or drag across a
chart to zoom in. These come from the durable count of every run, kept 400 days, so a restart loses nothing; on
PostgreSQL they add up every instance's runs. `GET /api/v1/metrics` backs it.

[![The Metrics screen's APIs tab: each API's runs, share, failures, availability, average time, p95, rows a run and last run over the last 24 hours, sortable and filterable, beside tabs for Performance, Availability, Activity, Callers, Served by and Live](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/metrics.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/metrics.png)

*Observability → Metrics → APIs.*

Its **Live** tab is different: request volume, error rate and connection pool across the whole server, from in-memory
counters - the same ones `/metrics` exposes in Prometheus format - so they count **only since this process started**,
and a restart resets them. That's why a freshly restarted server shows low "Usage" numbers on the key and connection
tables even when the 30-day sparklines are full: the sparklines read the durable run log, the Usage column reads these
live counters.

[![The Metrics screen's Live tab: stat tiles for requests, error rate, active queries, pool and rate limiting, and bars for requests by status and queries by connection - counted since this process started](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/metrics-live.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/metrics-live.png)

*Observability → Metrics → Live.*

For dashboards and alerting over time, scrape `/metrics` - [Wire up Prometheus and
Grafana](35-wire-up-prometheus-and-grafana.md).

## 5. What agents did: the Agents screen

**Observability → Agents** is the usage view for AI clients: what each agent called over MCP, in the recent window -
who it signs in as, its calls and rows, and why its calls failed, split by kind. An agent opens to its calls across
the window, the tools it used, its SQL, each failure explained, its writes and its latest calls.
`GET /api/v1/usage/agents` backs it:

[![The Agents screen: tiles totalling the window, each agent with who it signs in as, its calls, rows and failures, one opened to its Overview with a chart of its calls across the window](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-47-agents.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-47-agents.png)

*Observability → Agents.*

```bash
curl http://127.0.0.1:5000/api/v1/usage/agents -H 'X-API-Key: demo-key'
# {"since": "...", "until": "...", "sample_rate": 1.0, "truncated": false, "items": [...]}
```

For the data dictionary agents see, and more on this screen, see [Tell agents what your data means, and see what
they did](47-tell-agents-what-your-data-means-and-see-what-they-did.md).

## 6. The run log behind all of it

Every view above the sparklines and histories is the run log, read different ways. Query it directly, filtered by
key, query, status, kind or a time window:

```bash
curl 'http://127.0.0.1:5000/api/v1/history?key=example-reporting&limit=3' -H 'X-API-Key: demo-key'
```

```json
{"items": [
  {"query": "example_top_films", "kind": "saved", "executed_at": "2026-10-19 05:51:56",
   "connection_name": "examples", "transport": "rest", "status": "success", "rows": 613, "duration_ms": 748},
  ...],
 "next_cursor": null}
```

For a *live* feed rather than history, the **Home** screen's requests panel updates in real time as queries run (over
`/events`), and you can build your own - [Build a client that watches queries run](28-build-a-client-that-watches-queries-run.md).

## Next steps

- [Wire up Prometheus and Grafana](35-wire-up-prometheus-and-grafana.md) - the live counters as dashboards and alerts.
- [Read the audit log](20-read-the-audit-log.md) - not *what ran*, but *who changed the configuration*.
- [Send the audit log to your SIEM](53-send-the-audit-log-to-your-siem.md) - ship the record off the box.
