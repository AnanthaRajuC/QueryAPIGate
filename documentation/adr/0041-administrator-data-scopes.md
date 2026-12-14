# ADR 0041: Administrator data scopes: an administrator limited to some connections and tables

- **Status:** Proposed (2026-12-14)
- **Date:** 2026-12-14
- **Backlog:** #114.
- **Builds on:** named administrators and their roles ([ADR 0003](0003-named-administrators.md), `adminroles.py`),
  workspaces ([ADR 0023](0023-workspaces.md)), and the grants API keys and roles already carry: `connections` and
  `allowed_tables` (`apikeys.py`, `tableguard.py`).

## Context

An administrator's reach over data is all or nothing within a workspace. `admins.permission_for()` gives every data
role (owner, admin, developer) `connections=ALL_CONNECTIONS`, `queries=ALL_QUERIES` and `allowed_tables=None` in each
workspace where they hold the role. So a developer who should build APIs on the `orders` database can also run
`SELECT * FROM salaries` on `hr`, and browse its schema, if both connections are in the same workspace.

People ask for IAM-style control: this person works on these databases and these tables, and nothing else. Today
the only ways to get it are:

- **A workspace per boundary.** Put `orders` in a workspace of its own and give the developer a role only there. It
  works, but it splits a team's work (keys, collections, queries) across workspaces to draw a data line. A workspace
  is meant to be a team, not a permission.
- **The database's own users.** Give each connection a database user that can read only some tables. This limits
  everyone who uses that connection, API keys included, not one person.

API keys and roles already have the finer grants: `connections` lists the connections a key may use, and
`allowed_tables` is checked on every statement it runs (joins, subqueries and CTEs included, [guide
16](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/16-restrict-a-key-to-tables.md)). The runtime paths (`/execute_sql`, `/q/`, schema browsing,
`find`, streams, MCP tools) already read `g.permission.connections` and `g.permission.allowed_tables`. They don't
limit administrators for two reasons:

1. **`admin` short-circuits reach.** `apikeys.can_use()`, `can_use_query()`, `can_use_collection()` and
   `can_write_query()` all return `True` when `permission.admin` is set, whatever the grant fields say.
2. **The Management API checks capabilities, not data.** `adminroles.authorize()` checks whether the role holds
   `connections.read`, `queries.write` and so on. No `/api/v1` route asks which connection the call touches. A
   developer can read any connection's schema, validate and plan-check SQL against it, and save a query on it.

So the runtime is ready to enforce a scope. The Management API is where the work is, and where the risk is: one
route that forgets the check is a way around the scope.

## Decision

### 1. A data scope, per administrator and workspace

A **data scope** limits what an administrator reaches in one workspace:

```json
{
  "connections": ["orders", "catalogue"],
  "tables": ["orders", "order_lines", "products"],
  "writes": false
}
```

- **`connections`**: the connections they may use, by name. A connection added to the workspace later is **not** in
  the scope until someone adds it: deny by default, the way a key's list works.
- **`tables`**: optional. When set, every statement they run is checked as a key's `allowed_tables` is, with the same
  parser, the same refusals (`403 table_not_allowed`) and the same limits (H2 and generic JDBC can't be checked, so a
  scope with `tables` can't use them). Null: every table those connections can see.
- **`writes`**: optional, default `true` for a role that may write. `false` makes them read-only on those
  connections, whatever their role allows.

It is stored per administrator and workspace, in a new table `admin_data_scopes (admin, workspace, details_json)`
(next schema version). It applies to the role they hold there, whether that role comes from a membership or is
server-wide. Without a row, nothing changes: an administrator is unscoped, as today.

**Owners can't be scoped.** A server-wide owner manages administrators and could lift their own scope, and a
workspace's owner manages its members. A scope can be set on the `admin`, `developer` and `auditor` roles, and
setting an administrator's role to owner while they have a scope is refused (`409 scope_on_owner`). The shared
admin key (break-glass) and an open server are never scoped.

### 2. Reach comes from the grant fields, never from `admin`

`can_use()`, `can_use_query()`, `can_use_collection()` and `can_write_query()` stop short-circuiting on
`permission.admin`. Reach comes only from `connections`, `queries`, `collections` and `allow_writes`:

- **An unscoped administrator** keeps exactly today's reach, because `permission_for()` already gives them
  `ALL_CONNECTIONS` and `ALL_QUERIES`, as the shared key and the async-job rebuild in `jobs.py` do. A test pins this:
  every way of building an administrator's Permission yields full reach unless a scope row exists.
- **A scoped administrator** gets `connections` = the scope's list, `queries` = `{}`, `collections` = none,
  `allowed_tables` = the scope's tables, and `allow_writes` = the role's writes and the scope's `writes`. A saved query
  is theirs to run when its connection is in the scope (`can_run_saved()`'s existing connection rule).

`admin` keeps its other meanings, which are about being an administrator and not about data: drafts can be run by
version, errors keep `detail`, and a `from_claim` query runs without a token. Each of those still passes the reach
check first.

The rebuild of a caller's Permission for an async job (`jobs.py`) and for a live query's re-runs reads the scope
again at run time, so a scope narrowed after a job was queued applies to the job.

### 3. Every Management API operation declares how a scope applies to it

`adminroles.OPERATIONS` maps each `/api/v1` operation to a capability, and `tests/test_adminroles.py` fails while
one is missing. A second map, `SCOPE_RULES`, gives each operation one of four rules. Its test fails the same way, so
a new route can't ship without a decision about scopes.

| Rule | Meaning | Operations (examples) |
|---|---|---|
| `checked` | Refused with `403 connection_out_of_scope` when the connection it names (or its query's connection) is outside the scope | `connection_schema`, `generate_queries`, `test_connection`, `create_query`, `add_version`, `update_version`, `publish`, `validate_query`, `check_plan`, `version_flow`, `run_export`, `create_export`, `approve_write_request`, `get_cache_entry`, `create_cdc_source` |
| `filtered` | Answers only for what is in the scope: other connections, and the queries, history, cache entries, exports and write requests on them, are left out as if they didn't exist | `list_connections`, `get_connection` (404 outside), `list_queries`, `get_query`, `query_history`, `query_metrics`, `search_history`, `list_cache_entries`, `list_exports`, `list_write_requests`, `run_metrics`, `list_descriptions` |
| `refused` | Refused outright for a scoped administrator, whatever the connection (`403 scoped_administrator`) | `create_connection`, `update_connection`, `delete_connection`, `connection_databases`, `config_apply`, `config_diff`, `config_export`, `load_examples`, `import_collection`, `import_spring_repository`, `rekey` |
| `unscoped` | Touches no data | `me`, own tokens, `list_workspaces`, `list_audit`*, `list_alerts`, `mcp_status`, `list_destinations` |

\* The audit log names actors and objects, not rows, so a scoped auditor still sees it. Whether a scoped
administrator should see every audit entry is open question 3.

The `refused` rules are what keeps a scope a scope:

- **Changing a connection** could point an in-scope name at another database or a broader database user, so a
  scoped administrator can't create, change or delete connections, even with `connections.write`.
- **Applying a configuration file** can change anything, so it is refused.
- **Imports** create queries on whichever connections the file names, so they are refused rather than half applied.

### 4. A scoped administrator grants only what they reach

An admin with `access.write` creates API keys and roles. A key can carry more than its creator may touch, so a
scoped admin could mint a key for `hr` and call it. When the caller is scoped, `create_api_key`, `update_api_key`,
`create_role` and `update_role` refuse a grant that reaches beyond the scope
(`403 grant_beyond_scope`, naming what is beyond it):

- `connections` must be a list within the scope, not `"*"`.
- `allowed_tables` must be set, and within the scope's `tables`, when the scope has `tables`.
- `queries` and `collections` may name only queries on in-scope connections.
- `allow_writes` and write grants need the scope's `writes`.

A key or role they didn't create can still be read (`access.read`). Changing one that already reaches beyond their
scope is refused (`grant_beyond_scope`), so they can't edit a broader key into something else either.

### 5. Saved SQL is checked against the scope's tables when it is saved

A scoped developer can't run SQL on a table outside their scope, but a query they publish is run by its callers with
the callers' grants, so they could publish `SELECT * FROM salaries` for a broader key to call. When the scope has
`tables`, `create_query`, `add_version` and `update_version` parse the SQL with the same checker and refuse a table
outside the scope (`403 table_not_allowed`), as running it would.

### 6. Who sets a scope

- **A server owner** sets any administrator's scope in any workspace, except an owner's.
- **A workspace's owner** sets the scopes of that workspace's members whose role there comes from a membership. They
  can't scope a server-wide role, and they can't scope themselves.

The API:

```text
GET    /api/v1/administrators/{name}/data-scopes                -> {"items": [{"workspace", "connections", "tables", "writes", "set_by", "set_at"}]}
PUT    /api/v1/administrators/{name}/data-scopes/{workspace}    -> the scope, created or replaced (If-Match, as other PUTs)
DELETE /api/v1/administrators/{name}/data-scopes/{workspace}    -> 204, unscoped again
```

`GET /api/v1/administrators` adds `data_scopes: {workspace: {...}}`, and `/api/v1/me` adds the caller's own scope
in the workspace they act in, so the Console can hide what they can't use. Each change is audited:
`set_admin_data_scope` and `remove_admin_data_scope`, recording the scope before and after. A scope that names a
connection which doesn't exist is accepted, as a key's grant is, and the Console marks it.

### 7. Console

- **New administrator's Data access tab** (already built, read-only) becomes editable: per workspace, *every
  connection* or a list of them, optional tables (picked from the schema), and read-only. The summary says
  "Scoped: 2 connections, 3 tables" and cautions about a scope with no connections.
- **Administrators table:** a *scoped* chip beside the role, and the details drawer lists each scope.
- **Workspaces → Members:** a member's row shows their scope, and a workspace owner can edit it.
- **Access map:** administrators can be shown beside keys and roles, reaching what their scope allows.
- **A scoped administrator's own Console:** connection pickers, SQL Studio, the API Repository and the Access map
  list only what is in scope. An `/api/v1/me` scope drives this, and the server enforces it regardless.

### 8. In phases, experimental

1. **Server:** the scope table and API, `permission_for()`, reach without the `admin` short-circuit, `SCOPE_RULES` and
   its test, the grant and saved-SQL rules. MCP and REST alike, since both build the same Permission.
2. **Console:** the editable Data access tab, the chip, and the scoped administrator's own Console.
3. **Later:** masking rules on a scope (open question 6), and scopes by connection tag rather than by name.

It ships as the experimental feature `admin_data_scopes` (`experimental.py`). It graduates only after a security
review, the usual condition for anything that guards access, and after CI covers each `SCOPE_RULES` rule against a
real server.

## Consequences

- A developer, admin or auditor can be limited to some connections and tables, and made read-only, without a
  workspace per boundary or a database user per person.
- **The reach checks get simpler and stricter.** `admin` no longer means "reaches everything", so a new kind of
  administrator Permission with forgotten fields reaches nothing, rather than everything.
- **Every new `/api/v1` route needs a scope rule**, enforced by a test, as capabilities already are.
- **A scoped administrator can do less than their role says.** They can't change connections or apply configuration
  files, and a key they create can't reach beyond them. The Console has to say why a button is missing.
- **Some cost per request.** Scoped administrators' statements are parsed for tables, as table-limited keys' already
  are. Unscoped administrators pay nothing new: the scope lookup joins the memberships read `permission_for()` already
  makes, and is cached with it.
- **Not a database permission.** Tables are checked by parsing SQL. What the parser can't see (a function or view
  that reads another table, a procedure) is limited only by the connection's database user, as for keys today. The
  documentation says so where it describes scopes.
- The data plane is unaffected: it never serves administrators (`dataplane.eligible_caller()`).

## Alternatives considered

- **Workspaces only (today).** No new code, and the boundary is already enforced everywhere. But it makes a workspace
  a permission rather than a team. A developer working on two of a team's five databases would need a workspace of
  their own, and the team's keys and collections would be split to match.
- **Custom administrator roles** (a role as any set of capabilities). This answers a different question: *what* an
  administrator may do, not *where*. Worth doing, separately. A scope works with either.
- **An administrator as a set of API keys.** Give each person a key carrying `connections` and `allowed_tables` for
  data, and keep the admin token for management. Nothing new on the server, but a person then holds two
  credentials, the audit log splits their actions under two names, and the Management API side (schemas, saving
  queries, minting keys) stays unscoped, which is where the gap is.
- **Pass-through database credentials** (each administrator runs SQL as their own database user). This is the
  strongest limit, because the database enforces it. But it needs a credential per person per connection, breaks
  pooling, and does nothing for the Management API. It could come later as a connection option, beside scopes.
- **Scopes on memberships only.** That is simpler, since the scope lives on the membership row. But server-wide
  developers and auditors, the common case on a one-team server, could not be scoped.

## Open questions

1. **Saved queries outside the scope:** hidden entirely (proposed, `filtered`), or listed by name with their SQL
   hidden, so a scoped developer knows an API exists before duplicating it?
2. **A scope across every workspace** for a server-wide role, so the server-wide case needs one scope rather than one
   per workspace. Connection names differ between workspaces, so it would be by name pattern or tag.
3. **The audit log and run history:** filtered to in-scope connections, or kept whole? History holds statement text
   and parameters, which can be personal data, so filtering is proposed for history. The audit log is kept whole for
   now.
4. **Write approvals** (ADR 0008): may a scoped administrator approve an agent's write on an in-scope connection when
   the scope is read-only? Proposed: no. Approving is writing.
5. **Webhooks and CDC sources** that name no connection directly: classify them through the queries and connections
   they reference, or refuse them while scoped?
6. **Masking on a scope**, so a scoped developer sees `customers.email` masked as a key with masking rules does. The
   `mask` field exists on Permission, so it is cheap to add, but it changes what a developer sees while debugging.
