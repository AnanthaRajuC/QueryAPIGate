# How to give your team their own admin access

**Time:** 15 minutes. **You'll end up with:** everyone who manages QueryAPIGate signing in as themselves, with a role
that fits what they do; CI on a token of its own; an audit log that says who changed what; and the shared
`QUERYAPIGATE_API_KEY` retired to a break-glass key - or removed.

Until now, managing the server meant holding `QUERYAPIGATE_API_KEY`: everyone could do everything, and the audit log
said `admin` for every change. Named administrators change that ([ADR 0003](../documentation/adr/0003-named-administrators.md)).
Data callers - scoped API keys, signed-in app users - aren't affected.

Every command and response below was run against a real server.

## Step 1: Create the first owner

On the machine (or in the container) where the store is - no running server and no key needed:

```bash
queryapigate admins create alice --role owner --email alice@corp.com --label laptop
```

```
Created administrator alice (owner).
Admin token tok_7c663440dc14 for alice (expires 2027-01-03) - store it now, it cannot be shown again:
  qagadm_9-2fLdbDffa6PaOdzKttS2U6j01oA9DiUoCawF3i8CE
Use it as the X-API-Key header, or paste it into the Console's key box.
```

In Docker: `docker compose exec queryapigate queryapigate admins create alice --role owner`. Tokens expire after 90
days unless you pass `--expires YYYY-MM-DD` (or `never`, for automation that rotates its own).

Alice signs in by pasting the token into the Console's sign-in page, the first thing a tab without one sees - the
account button at the foot of the sidebar then says **alice**, *Owner · this tab*, and **Sign out** in its menu ends
that - or by sending it as `X-API-Key`:

```bash
curl http://127.0.0.1:5000/api/v1/me -H 'X-API-Key: qagadm_9-2f...'
# {"name": "alice", "role": "owner", "via": "token", "capabilities": ["access.read", ...], "data_access": true}
```

## Step 2: Give each person a role

| Role | For | May |
|---|---|---|
| `owner` | whoever runs the server | everything, including administrators |
| `admin` | the platform team | connections, API keys and roles, queries, cache, settings - not administrators |
| `developer` | people who write the APIs | saved queries and collections, SQL on every connection - no keys, no connection changes |
| `auditor` | security, compliance | read everything that describes the server (audit log, history, keys, connections) - no SQL at all |

In the Console: **Access → Administrators → New administrator** opens a screen of its own, in tabs: their account,
a server-wide role (or none - *workspaces only*), a role in each [workspace](60-give-each-team-its-own-workspace.md),
what those roles let them do area by area, the databases they can run SQL on, and their first token - 90 days by
default, its label and expiry yours to set. The token is shown once - hand it over the way you'd hand over a password.
Or with the API:

[![The New administrator screen on its What they can do tab: grace, with no server-wide role, an auditor in catalogue and a developer in payments - a table of areas (Run SQL, saved queries, connections, API keys and roles, exports, webhooks, cache, approvals, audit log, configuration file, settings, administrators, workspaces, re-encrypt secrets) and what each role allows there; the summary beside it says she runs SQL in payments only](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-43-new-administrator.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-43-new-administrator.png)

*New administrator: what their roles let them do, workspace by workspace.*

**Data access** lists the connections each of their workspaces holds that they can run SQL on. An administrator's data
role reaches every connection of a workspace it's held in - there is no per-connection or per-table limit for an
administrator. To keep someone to some databases, put those connections in a workspace of their own and give them a
role there alone (or narrow what each connection's database user can read). API keys and roles - for apps and
partners - can be limited to connections ([guide 13](13-set-up-a-scoped-api-key.md)) and tables ([guide 16](16-restrict-a-key-to-tables.md)).

[![The New administrator screen on its Data access tab: in payments, orders-db and any connection added later, every table its database user can read; a note on keeping someone to some databases](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-43-new-administrator-data.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-43-new-administrator-data.png)

*New administrator → Data access.*

[![The Administrators screen: alice (Owner), bob (Developer) and carol (Auditor), and three example members with only a workspace role in example-stores - each with a ring of their initial, their email, their role, their workspaces, Active, when they were created and last seen, a token count, and Tokens and more actions, with a New administrator button](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-43-administrators.png)](https://raw.githubusercontent.com/AnanthaRajuC/QueryAPIGate/main/documentation/screenshots/guide-43-administrators.png)

*Access → Administrators - a role each, their workspaces, and their own tokens. A name opens their details and activity.*

```bash
curl -X POST http://127.0.0.1:5000/api/v1/administrators -H 'X-API-Key: qagadm_9-2f...' \
  -H 'Content-Type: application/json' -d '{"name": "bob", "role": "developer", "email": "bob@corp.com"}'
curl -X POST http://127.0.0.1:5000/api/v1/administrators/bob/tokens -H 'X-API-Key: qagadm_9-2f...' \
  -H 'Content-Type: application/json' -d '{"label": "laptop", "expires_at": "2027-01-03"}'
# {"id": "tok_2cfa12f4a781", "admin": "bob", "label": "laptop", "expires_at": "2027-01-03", ...,
#  "secret": "qagadm_WfBE..."}
```

What Bob's role allows is enforced by the server, whatever he uses to call it:

```bash
curl -X POST http://127.0.0.1:5000/api/v1/api-keys -H 'X-API-Key: qagadm_WfBE...' \
  -H 'Content-Type: application/json' -d '{"name": "partner", "connections": []}'
# 403 {"error": "The developer role may not create, change and delete API keys and roles",
#      "code": "role_forbidden", "capability": "access.write", "role": "developer", ...}
```

Bob can organise queries into collections, but not in a way that gives a key new reach: moving a query into the
collection a partner's key holds is refused (`role_forbidden`, naming the key) - deciding who can call what is an
owner's or admin's job. Publishing new versions of the queries partners already call is his.

In the Console, Bob simply doesn't see API keys, Roles, Settings or the buttons that change connections. He does see
**Administrators**, showing his own account: every administrator issues and revokes **their own** tokens (a second
laptop, a lost one), whatever their role. Someone else's tokens take an owner.

## Step 3: Move automation to its own token

A pipeline is an administrator too - give it the narrowest role that works, and a token with an expiry you'll
notice:

```bash
curl -X POST http://127.0.0.1:5000/api/v1/administrators -H 'X-API-Key: qagadm_9-2f...' \
  -H 'Content-Type: application/json' -d '{"name": "ci-deploy", "role": "developer"}'
curl -X POST http://127.0.0.1:5000/api/v1/administrators/ci-deploy/tokens -H 'X-API-Key: qagadm_9-2f...' \
  -H 'Content-Type: application/json' -d '{"label": "github-actions", "expires_at": "2027-04-01"}'
```

Store the `secret` in your CI's secret store and use it wherever the shared key was. A job that publishes saved
queries (say, from a collection bundle) needs `developer`; one that also manages API keys needs `admin`.

## Step 4: Read who did what

Every change now names the person and how they signed in:

```bash
curl 'http://127.0.0.1:5000/api/v1/audit' -H 'X-API-Key: qagadm_9-2f...'
```

```json
{"actor": "bob",   "via": "token", "action": "issue_admin_token", "target": "bob"}
{"actor": "alice", "via": "token", "action": "issue_admin_token", "target": "ci-deploy"}
{"actor": "alice", "via": "token", "action": "create_admin",      "target": "ci-deploy"}
```

`via` is `token` (their own), `break-glass` (the shared key), `cli` (a command on the server) or `open`.

## Step 5: Retire the shared key

`QUERYAPIGATE_API_KEY` keeps working - as an owner - so nothing broke when you upgraded. Once an active owner exists,
it is the **break-glass key**: each use is logged,

```
WARNING queryapigate: The shared QUERYAPIGATE_API_KEY (break-glass key) was used for GET /api/v1/connections
although named administrators exist
```

recorded in the audit log (`break_glass_used`), and raises an alert for 24 hours - **The shared admin key was used**
- on every instance's Alerts screen.

When nothing uses it any more (the alert stays quiet), take it out of the environment and restart. Authentication
stays on - administrators exist - so the server doesn't reopen:

```bash
curl http://127.0.0.1:5000/api/v1/connections
# 401 {"error": "Unauthorized", "code": "unauthorized", ...}
```

Or keep it, sealed somewhere safe, for emergencies: the alert tells you if it's ever used.

## If you're locked out

- **Someone lost their token** - they issue themselves another from a token they still have, or an owner does it
  for them (**Administrators → Tokens**), or anyone on the server runs:

  ```bash
  queryapigate admins token alice --label recovery --expires 2026-10-12
  ```

- **Someone leaves** - **Administrators → Edit → Active** off stops every token of theirs at once; or remove them
  (their name stays in the audit log).
- **The last owner can't be lost by accident**: without the shared key, demoting, deactivating or removing the only
  active owner is refused:

  ```
  409 {"error": "This would leave no active owner, and QUERYAPIGATE_API_KEY is not set - nobody could manage
  administrators any more. Make someone else an owner first.", "code": "last_owner", ...}
  ```

- **Nobody can sign in at all** - `queryapigate admins list` and `queryapigate admins token NAME` on the server always
  work, because they use the store directly; so does setting `QUERYAPIGATE_API_KEY` again and restarting.

## Good to know

- Tokens start with `qagadm_`, so a secret scanner can be given the pattern. Only their hash is stored.
- An administrator and an API key can't share a name (`409 name_taken`), and `admin` and `cli` are reserved - a name
  in the logs, `/metrics` and run history always means one caller.
- Owners, admins and developers can run SQL on every connection, as the shared key can. To give someone less than
  that, give them a [scoped API key](13-set-up-a-scoped-api-key.md) instead.
- Signing in to the Console through your company's identity provider (OIDC) is planned (BACKLOG #84 Phase 2); it will
  create administrators and map groups to these same roles.

## Next steps

- [Read the audit log to answer "who changed this, and when"](20-read-the-audit-log.md).
- [Read the threat model](40-read-the-threat-model.md) - what a stolen token of each role can do.
- [API reference: administrators and admin roles](../documentation/API.md#administrators-and-admin-roles).
