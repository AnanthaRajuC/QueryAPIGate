# A tour of the Console

The Console is at `/console` on every QueryAPIGate server - nothing separate to install. Each screen below, with what
it's for; click one for the full size. The [README](https://github.com/AnanthaRajuC/QueryAPIGate#readme) has the
SQL editor, the demo video and the architecture.

<p align="center">
  <a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/home.png">
    <img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/home.png"
         alt="Home: a banner under the title naming the most pressing alert and how many calls failed in the last 5 minutes; seven live tiles (requests a second, errors, latency p95, rate limited, served from cache, active queries with the pool under it, and the server's uptime with when it started); a data flow from callers through the gateway to the busiest APIs, the response cache of those that are cached, with its hit share, and the databases they read, each with its engine and queries a second, with dots travelling the lines; throughput and latency charts over the last 2 minutes; the busiest APIs beside the server's health; links with counts to connections, APIs, API keys and roles; the latest requests, with the keys near their rate limits and recent activity beside them" width="820">
  </a>
  <br>
  <sub>Home, live: its health in a sentence, the traffic as it comes in - rates, a data flow and charts - the busiest APIs, the server's health, what is configured, and the latest requests, with the keys near their limits beside them.</sub>
</p>

<table>
<tr>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/sign-in.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/sign-in.png" alt="The Console's sign-in page: on the left a deep green panel with the QueryAPIGate mark and wordmark, the tagline Turn SQL into governed data access, three points (saved queries as REST endpoints, the same queries as MCP tools for AI agents, keys, roles, masking and a tamper-evident audit log) and this server's version and health; on the right the heading Sign in to the Console, a field for an admin token or API key with a show button, a Sign in button, a note that the token is kept for this tab only and where tokens come from, and links to the API reference and the documentation">
</a>
<br><sub>Signed out, a tab sees only the sign-in page - Sign in with SSO when it's set up, or an admin token</sub>
</td>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/sign-in-dark.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/sign-in-dark.png" alt="The same sign-in page in the dark theme">
</a>
<br><sub>The same page in the dark theme, following the operating system's</sub>
</td>
</tr>
</table>

<p align="center">
  <a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/mcp.png">
    <img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/mcp.png"
         alt="The MCP server screen on its Tools tab: above the tabs, a strip with the URL clients connect to, the process checked and running with its version, how agents sign in, the row cap and writes; below, a See as choice and your saved queries listed as tools an AI agent can call over MCP, each with its kind, read-only, its parameters (required ones starred), description and a 30-day MCP-activity column - one opened to its typed arguments and result columns, with Open in API Repository" width="820">
  </a>
  <br>
  <sub>MCP server: your saved queries as governed tools for AI agents - seen as any key or role would see them, each opened to what an agent is told, with the same identity, masking and audit as every other caller.</sub>
</p>

<p align="center">
  <a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/workspaces.png">
    <img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/workspaces.png"
         alt="The Workspaces screen: three workspaces - catalogue, default (this tab's) and payments - with their descriptions, member counts and Work here, edit and remove actions; below, the members of payments, bea as owner and dmitri as developer, each role changeable, and a form to add a member. The sidebar's workspace switcher sits under the wordmark" width="820">
  </a>
  <br>
  <sub>Workspaces: teams on one server, each running its own connections, queries and keys - with the switcher under the wordmark, and each workspace's members.</sub>
</p>

<table>
<tr>
<td width="25%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/connections.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/connections.png" alt="Connections screen with All/Active/Inactive/Deleted tabs, listing ClickHouse, MySQL, PostgreSQL and SQLite connections with their status, each connection's live usage (queries run, failures, average latency), a 30-day activity sparkline per connection, and Query, edit and delete actions">
</a>
<br><sub>Manage connections across every supported database, with live usage per connection</sub>
</td>
<td width="25%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/saved-queries.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/saved-queries.png" alt="The API Repository: one collection's saved queries, headed by its name, query count and a menu with its keys, Postman export and Rename, beside the selected query's one-line header, its connection, author and tags, a strip of run figures with a seven-day sparkline, the Run, SQL, History, Metrics, Access, Flow, Cache, Limits, Lifecycle and Connect tabs, and the GET /q/ request row">
</a>
<br><sub>Every saved query becomes a documented REST endpoint - grouped into collections</sub>
</td>
<td width="25%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/api-keys.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/api-keys.png" alt="API keys screen showing keys created from roles and scoped to a collection (shown as a dashed name/ tag), an expiring partner key, per-key rate limits, each key's last-used time and live usage, and a 30-day activity sparkline per key">
</a>
<br><sub>Per-key permissions: connections, specific saved queries, expiry, rate limits - and what each key has actually done</sub>
</td>
<td width="25%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/roles.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/roles.png" alt="Roles screen listing reusable permission templates - connections, read/write access, rate limit and IP allowlisting - with a 30-day activity sparkline for the keys created from each role and a New key from this shortcut">
</a>
<br><sub>Named roles: a reusable grant template, copied onto a key once at creation</sub>
</td>
</tr>
</table>

<table>
<tr>
<td width="33%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/saved-query-history.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/saved-query-history.png" alt="A saved query's History tab: every run with its time, calling API key, rows, duration and request ID, with a status filter and search box">
</a>
<br><sub>Run history per saved query: who called it, how long it took, and the request ID to find it in the logs</sub>
</td>
<td width="33%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/audit-log.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/audit-log.png" alt="Audit log screen: whether the hash chain is intact, tiles for what to look at first, filters for window, area, action, sign-in and person, and every administrative change grouped by day - one opened to its fields before and after">
</a>
<br><sub>A tamper-evident audit log of every configuration change, filterable by area, action, actor and target</sub>
</td>
<td width="33%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/metrics.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/metrics.png" alt="Metrics screen for every API in the workspace over the last 24 hours: tabs down the left for Performance, Availability, Activity, APIs, Callers, Served by and Live, a 24h, 7d, 30d, 90d and Custom range picker, and the APIs tab's sortable table of each API's runs, share, failures, availability, average time, p95, rows a run and last run">
</a>
<br><sub>Every API's latency percentiles, availability and runs over any range - from every run counted, no Prometheus required</sub>
</td>
</tr>
</table>

<table>
<tr>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/saved-query-flow.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/saved-query-flow.png" alt="A saved query's Flow Diagram tab in full view, the query's name and tabs in the top bar: a board of same-size boxes on a dotted grid, each lane's colour down its boxes' edge, left to right - its roles, with a dashed line to each key made from them and a solid one to signed-in users; who calls it (API keys, signed-in users, an agent, administrators), each with its runs in the last 24 hours; its REST endpoint and MCP tool with theirs; what applies on the way, dashed and labelled off when it isn't applied (authentication, rate limits, IP allow-list, masking); the API itself with its runs and p95; its response cache with its hit share, the line into it labelled with its TTL; the database it reads, the line into it labelled with its dialect; and its tables. Curved lines join the lanes, with dots travelling them as runs come in. Zoom, Fit, Grid, Live and exit full view buttons sit at the board's bottom right, and a minimap of the whole flow, the part in view framed, at its bottom left; beside it, the Inspector, which can be hidden to a rail, shows the rate limits box picked: applied to this API, its details, then lists that fold under their titles with a count - the query's own limits for every caller, and each caller's rate limit - the boxes it is joined to and Open in API Keys">
</a>
<br><sub>A query's Flow, in full view: everything the API touches, from the roles and keys that can call it to the tables it reads - the last 24 hours on every box, its runs live along the lines, and the box picked in the Inspector</sub>
</td>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/api-catalog.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/api-catalog.png" alt="API Catalog: every saved query as a row of one wide table - identifier, an eye under Details that opens its flow in a popup, status, description, tags, collection and who it is granted to, and more columns to the right - with a search box, Filters, a Columns chooser, Download CSV and Download JSON, and a summary row under the columns">
</a>
<br><sub>API Catalog: every API in one searchable table, with the columns you choose, each one's flow a click away, and a CSV or JSON of what is shown</sub>
</td>
</tr>
</table>

<table>
<tr>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/api-catalog-filters.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/api-catalog-filters.png" alt="API Catalog's Filters open: Status set to Published (3) and Collection to examples-reporting (3), with Connection, Type, Tag, MCP, Checks, Last used and Examples beside them, each option counting the APIs it would leave, and Clear filters; under the toolbar the two filters set as removable chips, and the table down to 3 of 13 APIs">
</a>
<br><sub>API Catalog's Filters: status, collection, connection, tag, MCP, checks and last use - each option counted, the filters set as chips and kept in the URL, to share a filtered catalog</sub>
</td>
<td width="50%"></td>
</tr>
</table>

<table>
<tr>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/api-templates.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/api-templates.png" alt="API templates, the Events kind of fourteen: six cards - event feed, entity timeline, event counts, latest per entity, async report and live status - each with the path a call takes on top (a poller or an app, the API, a cache, a job, a webhook, the database), a line on what it is, its features as chips and a Use template button; above them, tabs for Templates, Example scenarios and Recent, a filter box, and segments for All, Read, Events, For agents and Delivery">
</a>
<br><sub>API templates: common shapes of an API, each built from a table of yours - events among them, with an async job or a live query - or a whole example scenario, loaded on its own</sub>
</td>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/api-template-search.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/api-template-search.png" alt="Using the Search with optional filters template: numbered tabs - where it reads (examples, rental, with film joined to it by its foreign key), what a caller may filter on, what it answers and its order - the filters tab open, its columns grouped by table, film's category among them; beside them, the SQL they make, a JOIN and each filter written (:category IS NULL OR film.category = :category), its optional typed parameters, the cursor it pages by, and Open in New API">
</a>
<br><sub>A template, used: pick the table, join its related ones, make a few choices, see the SQL and parameters - and New API opens filled in</sub>
</td>
</tr>
</table>

<table>
<tr>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/api-designer-build.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/api-designer-build.png" alt="The API Designer in Build: rows for From (rental, with film joined by its foreign key), Show (Totals, grouped by film.category: a count of rows and the sum of rental.amount), Filters (film.rating, which the caller may give), Order (count, largest first) and Limit; under them, the SQL it writes - SELECT film.category, COUNT(*) AS count, SUM(rental.amount) AS sum_amount ... WHERE (:rating IS NULL OR film.rating = :rating) GROUP BY film.category ORDER BY count DESC - with Edit as SQL, and the :rating parameter below">
</a>
<br><sub>API Designer, Build: a query from choices instead of SQL - joins, totals, filters a caller gives, order and limit - run and saved as any other</sub>
</td>
</tr>
</table>

<table>
<tr>
<td width="33%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/new-collection.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/new-collection.png" alt="The New collection screen: a name, with the collections that exist as chips to add to instead; its queries picked from a table - each with its description, connection, the collection it is in now and whether it is published - with a search box, All, In no collection and Chosen filters and a box to choose all shown; Who can call it, listing the API keys and roles to grant it, one key and one role ticked; who gains or loses access from the move; and a summary beside them of the name, queries, connections, the collections they leave and who it is granted to">
</a>
<br><sub>New collection: pick its queries from a searchable table and grant it to keys and roles in the same step</sub>
</td>
<td width="33%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/collections-move.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/collections-move.png" alt="The Move to a collection drawer: choosing a collection previews which API keys will gain access to the query and which will lose it, and which roles will include it">
</a>
<br><sub>Collections: grant a key a whole group of queries - and see exactly which keys gain or lose access before a query moves</sub>
</td>
<td width="33%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/caching.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/caching.png" alt="Caching screen: response cache backend, entry count, hit rate, hits and misses, and the list of saved queries with a cache_ttl set, each with a 30-day activity sparkline">
</a>
<br><sub>Caching: live hit rate for the response cache backing every saved query's <code>cache_ttl</code></sub>
</td>
</tr>
</table>

<table>
<tr>
<td width="33%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/saved-query-columns.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/saved-query-columns.png" alt="A saved query's SQL tab, its sections down the left - Parameters, Result columns, Query, Query plan, Query flow - and Result columns open: each column with its type, the database's own name for it, whether it may be null and its description - SQLite expressions left unknown - and a Describe again button">
</a>
<br><sub>Typed result columns: each column's type, known before the query runs - what <code>/openapi.json</code> and MCP tell callers (experimental)</sub>
</td>
<td width="33%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/query-limits.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/query-limits.png" alt="A saved query's Limits tab, its sections down the left - This query, Per caller, Traffic - and This query open: its own limits for every caller - 4 runs at once, a rate limit of 600 a minute with a burst of 20, presets, and the limits read back in words - with the query's head showing Cached 60s and Limited">
</a>
<br><sub>A query's own limits, for every caller: runs at once and a rate limit with its burst, read back in words</sub>
</td>
<td width="33%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/security-posture.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/security-posture.png" alt="Security posture: a score and grade, then the checks to fix - personal data a saved query returns unmasked, the shared admin key, no server-wide rate limit, keys that never expire - each with what it found and what to change, a database account to check yourself, and the passing checks folded away">
</a>
<br><sub>Security posture: what could be safer, check by check, with what it found and what to change - and a score</sub>
</td>
</tr>
</table>

<table>
<tr>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/query-lifecycle.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/query-lifecycle.png" alt="A saved query's Lifecycle tab, its sections down the left - Versions, Retire, Who calls it - and Retire open: Deprecated ticked, since today, a sunset 90 days away with when it stops answering, example_revenue_by_category to use instead, and the Deprecation, Sunset and Link headers every answer would carry">
</a>
<br><sub>Retiring a query: a sunset and a successor, and the headers its callers will get - worked out as you type</sub>
</td>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/query-connect.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/query-connect.png" alt="A saved query's Connect tab, its sections down the left - Endpoint, curl, Code, CLI export, MCP - and Endpoint open: GET and its URL with Copy URL, how to sign in, the formats, paging, a table of its parameters with their types and examples, the headers worth reading, and the OpenAPI command for a client generator">
</a>
<br><sub>A query's endpoint, described: URL, parameters, formats, paging and headers - then curl, code, the CLI and MCP</sub>
</td>
</tr>
</table>

<table>
<tr>
<td width="100%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/saved-query-flow-sql.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/saved-query-flow-sql.png" alt="A saved query's SQL tab with Query flow open: lanes left to right - Tables, rental and film, each with the columns the query reads from it; Joins and parameters, the join of rental and film on f.film_id = r.film_id, and the parameters top_n and category, each with its type and where it is used (WHERE rank &lt;= :top_n, WHERE f.category = :category); The query, with its shape - subquery, filters, groups, window, sorts; and Result columns, each with its type and where it comes from (from film.title) or what computes it (= COUNT(*)). The category result column is pointed at: it, the query, the join and film are lit, film's category column highlighted, and the rest dimmed">
</a>
<br><sub>Query flow: the tables and the columns read from each, the joins and where each parameter is used, and every result column traced back to its source - point at one to light the way it is made</sub>
</td>
</tr>
</table>

<table>
<tr>
<td width="33%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/alerts.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/alerts.png" alt="Alerts screen with a tab per check and its count - key expiry, unused keys, failing connections, query errors, slow queries, rate limits, delivery, agents, sign-in, open access, audit log, secrets, instances and run history - a severity row, search and an Affects filter, and a table grouped by severity: a critical failing connection and warnings for the shared admin key being used, an expiring key, keys over their rate limit, a failing query and a write awaiting approval, each with its check, what it affects, since when, and buttons to open it or dismiss it">
</a>
<br><sub>Alerts: failing connections, expiring keys, failing or slow queries, rate limits being hit - each with what to do, clearing by itself once fixed</sub>
</td>
<td width="33%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/access-map.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/access-map.png" alt="Access map: every saved query against every API key, showing whether each key reaches it through a named query, a collection or a whole connection, with filters by connection, database and reach">
</a>
<br><sub>Access map: which key can call which query, and why - one grid instead of reading every grant</sub>
</td>
<td width="33%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/settings.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/settings.png" alt="Settings, General tab: a tab per area with counts, a filter and an All / Changed switch, then Storage, Startup, Configuration file and Drivers - each setting's name, variable and description beside its value, the home folder tagged Set by env">
</a>
<br><sub>Settings: the server's effective configuration, read-only, a tab per area - what was changed is tagged and can be shown alone</sub>
</td>
</tr>
</table>

<table>
<tr>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/integrations.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/integrations.png" alt="Integrations, Data sources tab: a card per database in its brand colours - PostgreSQL, MySQL and MariaDB, MongoDB, ClickHouse, SQLite, DuckDB, Trino, H2 and JDBC - each with the connections already made to it, Add another or Connect, and a guide; tabs above for what is connected, connecting an app, AI agents, events, delivery, sign-in, secrets, scale and monitoring">
</a>
<br><sub>Integrations: what the gateway is connected to and what it can be, each with a form that writes the settings and a guide</sub>
</td>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/integrations-connect-app.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/integrations-connect-app.png" alt="Integrations, Connect an app tab: the server address and a published query at the top, then what to paste - a curl command, the same call in Python, JavaScript or Java, the MCP command for Claude Code, Cursor or VS Code, openapi.json for Postman and typed clients, and a Prometheus scrape config - each with its parameters filled in and YOUR_API_KEY to replace">
</a>
<br><sub>Connect an app: a published query as code to paste - curl, Python, JavaScript, Java, an AI client, Postman or Prometheus</sub>
</td>
</tr>
</table>

<table>
<tr>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/help.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/help.png" alt="Help: the how-to guides browsed inside the Console, with an On this page list of the guide's sections">
</a>
<br><sub>Help: the docs and how-to guides for the version you run, inside the Console</sub>
</td>
<td width="50%">
<a href="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/home-dark.png">
<img src="https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/home-dark.png" alt="Home in the dark theme, with the font size and light/dark switches in the top right corner">
</a>
<br><sub>Light or dark, three font sizes - switched from the top right corner</sub>
</td>
</tr>
</table>
