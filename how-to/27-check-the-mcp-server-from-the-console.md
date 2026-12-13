# How to check whether your MCP server is actually running, from the Console

**Time:** 3 minutes. **You'll end up with:** a quick answer to "is the MCP server up, and what will agents see?" -
without installing an MCP client.

`queryapigate mcp` is a separate process from the server that serves the Console, so the Console can't know about it
on its own. The **MCP server** screen in the sidebar asks on request - and lists the tools a client would see. Above
its tabs, a strip of facts about the server; then three tabs: **Overview**, **Tools** and **Connect a client**. A link
can open one: `/console/mcp?tab=tools`.

## What the MCP screen shows

[![The MCP server screen on its Tools tab: the strip above - the URL clients connect to, the process running with its version, how agents sign in, the row cap, writes - then See as, and the tools a client sees, one opened to its typed arguments and result columns](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/mcp.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/mcp.png)

*The MCP screen's Tools tab, one tool opened.*

**The strip** - where clients connect (`QUERYAPIGATE_MCP_RESOURCE_URL` when set, else this host on
`QUERYAPIGATE_MCP_PORT`, with **Copy**), the process, how agents sign in (an API key, or OAuth as well when it's set up),
how many rows a result holds (`QUERYAPIGATE_MCP_MAX_ROWS`) and whether tools can write (`QUERYAPIGATE_ALLOW_WRITES`).
**Settings →** opens Settings → MCP server, where each value says whether it comes from the environment or the default.

**The process → Check now** - connects to the MCP port on `127.0.0.1` and asks its `/health`. It runs only when you
press the button, never on its own. It says one of:

| | Result |
|---|---|
| No MCP server running | *Not reachable on port 5001* |
| `queryapigate mcp` running | *Running, v0.60.0* - and, when that differs from the Console's server, *the Console runs v...* |
| Something else on that port | *Something else answers on port 5001* |

> These are the values the *Console's* server was started with - start both processes with the same variables (one
> `.env` file for both is easiest), or the check uses the wrong port.

[![The MCP server screen's Overview: agents' calls over the last 24 hours as tiles - calls, failed or refused, rows read, masked results, ad-hoc SQL, write requests - why calls failed, the tools by collection beside the most used, and the agents using each tool](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/mcp-overview.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/mcp-overview.png)

*The Overview.*

**Overview** - the screen opens on it. Over the last **24 hours**, **7 days** or **30 days**: agents' calls as tiles
(calls and by how many agents, failed or refused, rows read, results masking changed, ad-hoc SQL, write requests),
why calls failed or were refused (each error code with its count); the tools by collection, with the roles and keys
each collection is granted to; which collections agents called most, as ranked bars; the published saved queries taken
off MCP (served at `/q/`, hidden from agents); and each tool with how many agents called it - opened, which ones, how
often and when they last called. It reads the tools list, the collections and the agent usage report (**Agents**,
under Observability, has the rest).

**Tools** - what `tools/list` returns: each tool's name, kind (*saved query* or *built in*, and *read-only* or a write
- *writes, approved* or *inserts*), its parameters (required ones starred), description and MCP activity. Click a tool
for what an agent is told of it: its arguments, typed, required or optional, with their descriptions; its result's
columns and their types (once the query has run, so its columns are known); and **Open in API Repository**.

**See as** (for a role that can read keys and roles) shows the tools one agent gets instead of every tool: *An agent
using API key* lists what that key's grants reach - `list_tables`, `describe_table` and `execute_sql` only with a
`connections` grant - and *An agent signed in with role* what an OAuth caller with that role gets. It is in the URL
(`?tab=tools&as=key:partner`), so it can be shared. An inactive or expired key, or one used from an address it
doesn't allow, is refused before it lists anything.

**Connect a client** - four steps: run `queryapigate mcp`; give the agent an identity - its own API key, or sign-in
through your identity provider when OAuth is on (it names the issuer, the scope and the role the agent gets); add the
server to a client - a snippet for **Claude Code** (`claude mcp add --transport http ...`), an **mcpServers JSON** file,
**VS Code** (`.vscode/mcp.json`) or **curl** (a `tools/list` call), with this server's URL and a placeholder where the
key's secret goes; and check it. Clients change how they add a remote server between versions, so if a snippet doesn't
match yours, its own docs say where the URL and header go.

## The same over the API

```bash
curl http://127.0.0.1:5000/api/v1/mcp/status -H 'X-API-Key: demo-key'
# {"reachable": true, "port": 5001, "version": "0.60.0"}

curl http://127.0.0.1:5000/api/v1/mcp/server -H 'X-API-Key: demo-key'
# {"port": 5001, "resource_url": null, "oauth": false, "max_rows": 200, "writes": false, ...}

curl http://127.0.0.1:5000/api/v1/mcp/tools -H 'X-API-Key: demo-key'
# {"items": [{"name": "example_film_lookup", "description": "One film and how it is doing - for a partner integration",
#             "kind": "saved query", "query": "example_film_lookup", "params": ["film_id"],
#             "parameters": [{"name": "film_id", "type": "integer", "required": true, "description": null}],
#             "columns": [...], "read_only": true, "destructive": false, "approval": false}, ...,
#            {"name": "execute_sql", "kind": "ad-hoc", "query": null, ...}]}

curl http://127.0.0.1:5000/api/v1/api-keys/example-partner/mcp-tools -H 'X-API-Key: demo-key'
# the same, as an agent using that key is listed them; /api/v1/roles/<name>/mcp-tools for a role
```

`/mcp/status`, `/mcp/server` and `/mcp/tools` need the `observe` capability; a key's or role's tools need
`access.read`, as reading the key or role does.

## What "reachable" does and doesn't mean

- **Same host only.** The check connects to `127.0.0.1`. If the MCP server runs in another container or on another
  machine, it reports *Not reachable* even when it's fine. In Docker Compose, check it from its own container instead:

  ```bash
  curl http://127.0.0.1:5001/health
  # {"status": "ok", "version": "0.60.0"}
  ```

- **Running, not serving every client.** *Running* means `queryapigate mcp` answers its `/health` on this host - not
  that a client elsewhere can reach the URL in the strip through your network, proxy or TLS.

## Seeing MCP traffic

MCP calls show up where REST ones do:

- **Run history** and the Home screen's live feed, with `"transport": "mcp"`.
- **The MCP process's own `/metrics`** (on its port, no API key - its token, or a client on the same machine), with `method="MCP"` and endpoints `mcp.saved_query`,
  `mcp.execute_sql` and `mcp.list_tables`. The Console's Metrics screen shows the REST server's metrics only - scrape
  both processes to see everything (see [Wire up Prometheus and Grafana](35-wire-up-prometheus-and-grafana.md)).

## Next steps

- [Let an agent explore your schema and run ad-hoc SQL](25-mcp-ad-hoc-tools.md).
- [Read structured MCP results properly](26-mcp-structured-results.md).
