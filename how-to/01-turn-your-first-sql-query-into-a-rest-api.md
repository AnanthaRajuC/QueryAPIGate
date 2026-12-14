# How to turn your first SQL query into a REST API

**Time:** about 10 minutes. **You'll end up with:** a real HTTP endpoint, backed by your own SQL, with
typed/validated parameters - callable with `curl`, from a browser, or from any HTTP client - and no
controller, router or serialization code written by hand.

This guide uses the built-in example database (zero setup - no external database needed) so you can see
the whole flow end to end first. Once you've done this once, [connect your own database](02-connect-a-database.md)
and repeat exactly the same steps against it.

## What you'll need

- QueryAPIGate installed: `pip install "queryapigate[server]"` (or use the Docker image - see
  [README.md](../README.md#install)).
- A terminal, and a browser.

## Step 1: Start a server with real data to query

```bash
QUERYAPIGATE_API_KEY=demo-key queryapigate examples load
# also prints one scoped API key per example scenario - ignore those for now, you're using the admin key
QUERYAPIGATE_API_KEY=demo-key queryapigate serve
# Serving on http://127.0.0.1:5000
```

`examples load` installs a small generated database (`examples` - films, customers, rentals) and some
worked saved queries you can look at later. Setting `QUERYAPIGATE_API_KEY` gives you an admin key
(`demo-key`) to use through this guide - as soon as any API key exists, the server requires one for every
request, so set it before you load anything.

Leave that terminal running. Open a second terminal (or your browser) for everything below.

## Step 2: Open the admin UI and go to API Designer

Open **<http://127.0.0.1:5000/console>**. The first time, it asks for an API key - enter `demo-key`.

In the left sidebar, under **API**, click **API Designer**. This is the "write and run SQL, then save it as
an endpoint" screen - distinct from **API Repository**, which lists endpoints you've already saved.

[![API Designer: the connection picker showing examples and its file examples.db, the Explain, Save as API and Run buttons beside it, the SQL editor holding this guide's query with its :rating parameter highlighted, the Parameters row under it with :rating set to PG as a str, and the Schema tab on the right listing the example tables - address, category, customer, film, payment, rental, staff and store](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-01-api-designer.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-01-api-designer.png)

*API Designer, with the connection picked in step 3 and the query from step 4 typed in.*

## Step 3: Pick a connection and look at what's there

A **connection** is a database this server can query. Every connection is listed on the **Connections** screen
(**Data** in the sidebar, then its **Connections** tab). Right after `examples load` there's one, `examples`: the SQLite file that
step 1 created, marked with an `example` badge. Your own databases join it there once you
[connect them](02-connect-a-database.md).

[![The Connections screen with one connection, examples: type sqlite, database examples.db, status Active, with a New connection button at the top right](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-01-connections.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-01-connections.png)

*The Connections screen, right after `examples load`.*

Back in API Designer, the connection picker at the top left names the connection a run goes to. Click it for
the same connections, grouped by type and searchable by name, host or database. Pick **examples** (it's
picked already when it's the only one).

Click the **Schema** tab on the right side of the screen. It lists every table (`film`, `customer`,
`rental`, `payment`, `category`, ...) - click one to see its columns. This is the same schema QueryAPIGate
itself queries when it validates your SQL; no separate documentation to keep in sync.

## Step 4: Write and run a query

In the SQL editor, replace whatever's there with:

```sql
SELECT film_id, title, rating, rental_rate
FROM film
WHERE rating = :rating
ORDER BY title
```

Click **Run** (or press `Ctrl`+`Enter`). It stops with `No value provided for parameter(s): rating` - and
that's expected. `:rating` is a **bound parameter**: its value arrives with each request, separately from the
SQL, and is never pasted into it. That's the same mechanism
[documentation/API.md](../documentation/API.md#parameter-rules) describes everywhere.

To run it with a value, use the **Parameters** row under the editor: it has a field for every `:name` in the
query. Type `PG` in the `:rating` field - its type, beside it, says `str` - and click **Run** again. (**As JSON**
shows the same values as one JSON object, `{"rating": "PG"}`, if you'd rather type that.) The result grid fills with the `PG` films. That value is only for this run; nothing
here is saved yet.

## Step 5: Save it as a new API

Click **Save as API**, in the toolbar beside **Run**. It opens the **New API** screen with what you tried
already in it: the SQL, `examples` as its connection, and `query_parameters` holding `{"rating": {"type": "str"}}` -
each parameter typed as you ran it. Its sections are tabs - the API, what it runs, parameters, collection and tags,
results - with **Next** at the foot of each. **← API Designer** at the top takes you back with your query as you left it.

[![The New API screen opened from API Designer, its API tab: Filename films_by_rating, Author and the description filled in, Default connection examples; tabs for What it runs, Parameters (1), Collection and tags and Results beside it, and the Summary on the right - GET /q/films_by_rating, examples (sqlite), :rating - with Cancel, Save as draft and Save](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-01-save-as-api.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-01-save-as-api.png)

*New API, filled in from API Designer.*

Fill in:

| Filename | `films_by_rating` |
| Author | your name |
| Description | `Films with a given rating` |
| Collection | leave blank |
| Tags | leave blank |
| `query_parameters` | `{"rating": {"type": "str", "enum": ["G", "PG", "PG-13", "R", "NC-17"], "description": "MPAA rating"}}` |

`query_parameters` starts out holding `{"rating": {"type": "str"}}` - one entry for each parameter in your SQL,
typed but with no rules yet. Replace it with the line above.

That last field is what turns `:rating` from "any text someone sends" into a validated, documented
parameter - a request with a rating outside that list gets rejected with a clear error before your SQL ever
runs. See [How to use bound parameters safely](06-use-bound-parameters-safely.md) for every available rule
(`min`/`max`, `pattern`, `default`, `required`, and more).

Click **Save**. A toast confirms it, and the query count on the **API Repository** tab increments - your
query is now a real, versioned, saved endpoint.

## Step 6: Call your new endpoint

```bash
curl 'http://127.0.0.1:5000/q/films_by_rating?rating=PG' -H 'X-API-Key: demo-key'
```

You should get back a real JSON array of films. Try an invalid value to see the validation you just
configured actually enforced:

```bash
curl 'http://127.0.0.1:5000/q/films_by_rating?rating=NOT-A-RATING' -H 'X-API-Key: demo-key'
# {"error": "Invalid parameters: rating must be one of: G, PG, PG-13, R, NC-17",
#  "code": "param_invalid", "errors": {"rating": "must be one of: G, PG, PG-13, R, NC-17"}, "request_id": "..."}
```

Other formats work the same way, no extra code:

```bash
curl 'http://127.0.0.1:5000/q/films_by_rating?rating=PG&format=csv' -H 'X-API-Key: demo-key'
curl 'http://127.0.0.1:5000/q/films_by_rating?rating=PG&format=yaml' -H 'X-API-Key: demo-key'
```

## What just happened

You wrote one `SELECT` statement and ended up with an endpoint that has: typed/validated parameters,
pagination (`?page`/`?page_size`), eight output formats (json/ndjson/csv/tsv/xml/yaml/xlsx/parquet), a version history (save
it again under the same name and this becomes version 2, with version 1 still callable), and a run history
visible in **API Repository**'s **History** tab for this query - all without writing a controller, a
repository layer, or a serializer.

Nothing here required the admin key specifically except *saving* the query - once it's saved, you'd
normally hand out a narrower, purpose-built key to whoever actually calls it. That's the next thing worth
doing before this goes anywhere near production:

## Next steps

- [Connect your own database](02-connect-a-database.md) instead of the example one.
- [Use bound parameters safely](06-use-bound-parameters-safely.md) - every validation rule available, not
  just `enum`.
- [Set up your first scoped API key](13-set-up-a-scoped-api-key.md) - stop handing out the admin key.
- [Cache a saved query's response](08-cache-a-saved-query.md) - if `films_by_rating` gets called a lot and
  the data doesn't change every second.
