# How to get the exact CLI command for a saved query

**Time:** 2 minutes. **You'll end up with:** a ready-to-run `queryapigate export` command for one saved query - its
name, parameters and a dated output path filled in - copied from the Console instead of written by hand.

## Step 1: Open the query's CLI command

**API Repository → (the query) → Connect → CLI export**. For `example_rentals_since` from the
[example APIs](05-try-the-built-in-example-apis.md):

```bash
queryapigate export 'example_rentals_since' \
  --param 'since=2000-01-01' \
  --format csv \
  --out '/exports/example_rentals_since_{date}.csv'
```

The copy button at its top right puts it on the clipboard.

[![example_rentals_since in API Repository with Connect open on CLI export: queryapigate export 'example_rentals_since' --param 'since=2000-01-01' --format csv --out '/exports/example_rentals_since_{date}.csv'](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-31-cli-tab.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-31-cli-tab.png)

*Connect → CLI export for `example_rentals_since`.*

How each line is built:

- **`--param`** - one per parameter the call needs: every required one, and an optional one with an `example` or a
  `default`. Its value is the parameter's own example, default or first allowed value (`since` above), or a number's
  minimum; a required text parameter with none of those shows a placeholder such as `'title=YOUR_TITLE'`, and the
  section reminds you to replace it.
  Parameters filled from a signed-in user's token (`from_claim`) are left out - there's no token on the command line.
- **`--format csv`** - change it to `tsv`, `ndjson` or `parquet` if you prefer.
- **`--out`** - `/exports/<name>_{date}.csv`; `{date}` becomes today's date (`YYYY-MM-DD`) when it runs.

The section is for the **published** version. On a draft or an older version it says so instead - `queryapigate export`
always runs the published one.

## Step 2: Run it where the store is

The command needs no server and no API key, but it does need the store: run it on the machine (or in the container)
where `QUERYAPIGATE_HOME` - or `QUERYAPIGATE_DATABASE_URL` - points at the same data the server uses:

```bash
QUERYAPIGATE_HOME=/srv/queryapigate queryapigate export 'example_rentals_since' \
  --param 'since=2026-10-01' --format csv --out '/exports/example_rentals_since_{date}.csv'
# Wrote 604 rows to /exports/example_rentals_since_2026-10-04.csv
```

In Docker: `docker compose exec queryapigate queryapigate export ...` (and choose an `--out` inside a mounted volume,
so the file outlives the container).

## The same, for curl

**curl**, beside it under **Connect**, gives the equivalent HTTP request - the same parameters, against `/q/<name>` with an API
key - in any format; **Code** gives it in Python, JavaScript or Java. For an export, add `stream=true` so the whole result comes back in one response instead of a page:

```bash
curl 'http://127.0.0.1:5000/q/example_rentals_since?since=2026-10-01&stream=true&format=csv' \
  -H 'X-API-Key: <a key that can run it>' -o rentals.csv
```

Use the CLI on the server's own machine (cron, systemd); use curl from anywhere else, with a scoped key.

## Next steps

- [Run a scheduled export with cron, systemd or a Kubernetes CronJob](30-schedule-an-export.md) - what to do with this
  command next, and how failures are reported.
- [Export a large result without running out of memory](09-stream-a-large-export.md).
