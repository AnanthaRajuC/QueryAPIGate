# ADR 0043: Review before publish: an API goes live after a second person approves it

- **Status:** Proposed (2026-12-15). Phase 1 is built (2026-12-15); reviews are not.
- **Date:** 2026-12-15
- **Backlog:** #117.
- **Builds on:** drafts and publishing ([ADR 0001](0001-console-and-management-api.md)), named administrators and
  their roles ([ADR 0003](0003-named-administrators.md)), agents' write requests
  ([ADR 0008](0008-mcp-write-tools-with-approval.md)), configuration files ([ADR 0014](0014-configuration-as-code.md))
  and workspaces ([ADR 0023](0023-workspaces.md)).

## Context

Teams that publish data to partners and other teams ask for a check before an API goes live: someone other than its
author looks at it and says yes. The request came with Apache Superset's dashboards as the example. Superset's
"Certified by" is two text fields, a name and some details, shown as a badge. Nothing checks them, and they block
nothing. What teams need here is a gate.

**What exists today:**

- **Drafts.** A new version isn't served until it is published. But `queries.write` covers both writing and
  publishing, so every developer can publish their own work.
- **Pull requests.** With [guide
  55](https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/how-to/55-promote-a-setup-from-dev-to-prod-through-a-pull-request.md),
  changes are reviewed in Git and applied by CI, and `QUERYAPIGATE_CONFIG_LOCKED` refuses other changes to what the
  file manages. It remains a good answer for teams that work in Git. It doesn't cover a new API made directly on the
  server, or people who work in the Console.
- **Approvals.** An AI agent's write waits for a named person, who can't approve their own. That is the model to
  follow, but it approves one call, not an API.

**Three facts in the code got in the way.** Each was checked on a test server on 2026-12-15. The first is fixed since
(phase 1):

1. **A draft that was skipped could be called.** Publish version 1, save version 2 as a draft, then publish version 3.
   Version 2 was never live, yet a partner's key then got its result from `/q/q?version=2`. Deleting version 3 made
   version 2 the live one. `store.is_draft()` treated every version older than the published one as having been live,
   which stopped being true when drafts arrived. With reviews, a **rejected** version would have become callable.
2. **A version number can be reused.** Delete version 3 and the next one saved is version 3 again, with different SQL.
   An approval of "version 3" would pass to it.
3. **`author` is free text** sent by the caller, so it can't say who wrote a version.

## Decision

A workspace can require a review. When it does, a version goes live only after a named administrator who didn't write
it or ask for the review approves exactly that version.

### 1. First, record what was live

Useful without reviews, and needed for them:

- **Each version records** when it was first published (`first_published_at`, built). Reviews also need who saved it
  (`created_by`, the signed-in caller, not `author`), which comes with phase 2.
- **A version that was never published is a draft,** whatever its number. It answers `404` to every caller but an
  administrator, and deleting the live version falls back only to one that has been live.
- **Versions already in a store** can't be told apart, so upgrading marks every version older than the published one
  as having been live. Nothing a caller uses today stops working.

### 2. The setting

`require_review` on a workspace, off by default. Only a server-wide owner changes it (`workspaces.write`), so a
workspace's own owner can't switch it off to get something out. Changing it is audited.

It can't be turned on while nobody in the workspace could approve. What is already live stays live and shows as
"Published before reviews were required".

### 3. The review

```
 save a draft --> request a review --> approved --> live
                        ^                 |
                        |                 +--> or published later by the author
                        +-- changes requested: save a new version, send it again
```

A query has at most one open review, and the review is for one version. Sending a newer version to it replaces the
version under review and keeps the comments, the way a pull request takes a new commit.

| Operation | Who | What |
|---|---|---|
| `POST /api/v1/queries/{name}/review` | `queries.write` | Ask for a review of `version`, with a `comment`. `publish_on_approval` is true unless sent as false. |
| `GET /api/v1/query-reviews`, `GET /api/v1/query-reviews/{id}` | `queries.read` | What is waiting, and one review with everything in section 4. |
| `POST /api/v1/query-reviews/{id}/approve` | `queries.approve` | Approve, with an optional comment. |
| `POST /api/v1/query-reviews/{id}/request-changes` | `queries.approve` | Send it back. A comment is required. |
| `POST /api/v1/query-reviews/{id}/withdraw` | Whoever asked, or an approver | Close it. |

- **`queries.approve` is a new capability,** for owners and admins.
- **Nobody approves their own work:** not the person who saved the version, and not the person who asked for the
  review (`403 own_version`).
- **An approver must be a named administrator.** The shared `QUERYAPIGATE_API_KEY` has nobody behind it, so it can save
  drafts and ask for reviews but can't approve.
- **An approval is for the exact content.** It holds the version's `uuid` and a hash of its definition. The approve
  call sends the hash the reviewer was shown, so if a new version arrived meanwhile the answer is `409 review_changed`.
- **An approval lapses** if a different version goes live after it, because the reviewer compared against something
  else, or if it isn't used within 30 days.

### 4. What the reviewer sees

A review is only worth what the reviewer looks at, so this is the part to get right. Compared with the live version:

- **the definition:** SQL, parameters, connection, masking, and whether agents may use it or write with it;
- **what it touches:** tables and columns, marking the new ones, and any statement that writes;
- **what callers will notice:** result columns added, removed or retyped, using the breaking-change check there is
  today;
- **who can call it:** the keys and roles whose grants reach it;
- **the query plan check,** on PostgreSQL and MySQL;
- **a way to run it.** Administrators can already run a draft by its number. A draft that writes really writes, so the
  page says so.

### 5. Every way an API can go live

| Way | With reviews required |
|---|---|
| `POST .../publish` | Refused unless the version is approved or has been live before: `409 review_required` |
| `"publish": true` when saving | Refused the same way, and nothing is saved. `"request_review": true` saves and asks. |
| Collection import, over the API or the CLI | Saves drafts, and the answer says so. `request_review` asks for one review per query. |
| Going back to a version that was live | Allowed at once |
| Unpublishing, or deleting the live version | Allowed at once |
| Exposing a live version to AI agents (`mcp`) | Refused. Save a version with it on and have that reviewed. Turning it off is allowed. |
| Cache time, limits, retirement dates, parameter recording | Allowed at once and audited, as today |
| A configuration file | Allowed, and recorded as the file's hash. Its review is the pull request. See question 2. |
| The bundled examples | Allowed, and recorded as examples |

**One function writes `published_version`.** Saving, publishing, unpublishing and deleting go through
`store._set_live()` since phase 1. With reviews it also takes the reason (approved, was live before, emergency,
configuration file, examples, reviews off), checks it in the same transaction, and stores it with the version. A test
fails if any other code writes that column. Without this, the next way to publish that someone adds would skip the review.

**Callers pay nothing.** `/q/` and the Rust data plane read `published_version` as they do now.

### 6. Emergencies

An owner may publish without a review by giving a reason: `{"version": 4, "without_review": "..."}`. It works at once,
and it is loud: the audit log records it, a `published_without_review` alert stays until someone approves that version
or another goes live, and the Console marks the API "Not reviewed". The shared key can do this too, since it is the
way in when nothing else works.

### 7. Hearing about it

- **Events** `review.requested` and `review.decided`, for webhooks. They carry the query, the version and who, never
  the SQL.
- **An alert,** `reviews_waiting`, when one has waited more than two days.
- **The audit log** records each request, decision and withdrawal, with the content hash.

### 8. The badge

This is the part Superset has, except that it is earned:

- **In the Console,** on the API's page and in the list: "Approved by (name), (date)", "Published before reviews were
  required", "From a configuration file", or "Not reviewed".
- **To callers,** `/catalog` gains `reviewed_at`, the date or null. It doesn't say who, because a partner's key can read
  the catalog and staff names are not for partners.

### 9. The Console

- **On an API,** "Request review" takes the place of "Publish" where one is needed, with the review's state beside it.
- **The Approvals screen** gets two tabs: agents' writes, and API versions. They stay separate permissions, since the
  person who can judge one refund isn't always the one who can judge a query.

### 10. What it doesn't protect against

- **Two people who agree to skip it.** So can one owner with two accounts. Only owners create administrators, and that
  is audited.
- **What is behind the SQL.** A view, function or procedure can change after approval. So can a connection, which takes
  `connections.write`.
- **Who may call it.** Giving a key access to a published API is a separate step and isn't reviewed here (question 4).
- **People with the server's shell or its store.** They can change anything, as today.
- **A reviewer who doesn't read.** Section 4 makes reading quick. Nothing makes it happen.

### 11. Phases

1. **Record what was live** (section 1). **Built 2026-12-15,** schema 26, on its own: it closes the gap in the first
   fact above for everyone, and it changes which versions answer `?version=`, so it had to come before 1.0.
2. **Reviews on the server:** the setting, operations, events, alerts and CLI. Experimental.
3. **The Console:** the review page, the Approvals tab and the badge.

It graduates after a security review that tries every row of the table in section 5, and a release without changing
shape.

## Alternatives considered

- **A badge only, as Superset has.** Small to build, and useful for telling people which API to trust. But anyone who
  can edit can claim it, and it stops nothing. The badge in section 8 covers the same need.
- **Only split publishing from writing** (a `queries.publish` capability that developers lack). Much simpler, and it
  stops a developer publishing alone. But an admin still publishes their own work unseen, there is no record of what
  was looked at, and admins would publish on request without a screen that shows the change. It is the fallback if
  reviews prove too much.
- **Pull requests only** (what exists). Better review tools than ours will ever be. It asks every author to work in
  Git, which analysts using the Console don't.
- **Reuse agents' write requests.** They expire in minutes, belong to one call and its arguments, and run something when
  approved. The screen is shared, not the table.
- **Several approvers, or a chain of stages.** Asked for in regulated companies, and a large step in complexity. One
  approver first. A team with its own change process can drive the API from it, with a named administrator's token.
- **Review each change to limits and caching too.** These are what people change during an incident. Audited instead.

## Consequences

- A team can show that each API in a workspace was approved by a second named person, or say exactly which weren't and
  why.
- **Publishing gets slower where it is on,** and a workspace with one admin can't publish that admin's own work without
  the emergency way. The Console warns about this when the setting is turned on.
- **CI that publishes through the API breaks in that workspace** until it asks for reviews or moves to configuration
  files. That is why it is off by default, and per workspace.
- **A new status to learn:** approved, but not live.
- **In the store:** one column on versions for section 1, two more for who saved it and the reason, a table of
  reviews, and a schema version.
- **For [ADR 0041](0041-administrator-data-scopes.md),** the review operations need a scope rule. An administrator
  limited to some tables must not approve a query that reads others.

## Open questions

1. **May developers review each other?** Owners and admins only is proposed. It can become a bottleneck, and peer review
   is how most code is checked. The alternative is a workspace choice between "admins" and "anyone who can write".
2. **Is a configuration file its own review?** Proposed: yes, since only an owner can apply one, and the badge says where
   it came from. The catch is that an owner can apply a file nobody reviewed, with no alert. A stricter setting would
   open reviews instead of publishing.
3. **A whole workspace, or chosen collections?** A workspace is proposed, because it is simpler to reason about. Teams
   may want the gate only on what partners use.
4. **Should granting access be reviewed too?** Giving a partner's key an API is often the riskier step. Proposed: a
   separate design, if people ask.
5. **Do 30 days and two days suit real teams,** or should they be settings?
