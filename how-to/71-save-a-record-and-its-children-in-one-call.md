# How to save a record and its children in one call

**Time:** 15 minutes, with Docker. **You'll end up with:** one API, `POST /q/register_person`, that saves a person
and their phone numbers and addresses together - all of it or none of it - written as plain `INSERT`s, on PostgreSQL
or MySQL.

> **Experimental** - query steps are new and may change in any minor release
> ([ADR 0040](../documentation/adr/0040-multi-query-transactions.md),
> [what experimental means](../CHANGELOG.md#versioning-and-compatibility)).

How it works: a saved query holds **steps** instead of one statement. They run in order, in one transaction, on the
query's connection: the person first, then one contact per item of the list the form sends, each given the person's
new id. If the database refuses any of it, nothing is saved. Callers see one API with one name, checked like any
other: the key's grants, parameter rules on every field of every contact, rate limits and `Idempotency-Key`. The full
reference is [Query steps](../documentation/API.md#query-steps).

## Step 1: A database for people and their contacts

A test PostgreSQL. A contact points at its person, and the same contact can't be saved twice:

```bash
docker run -d --name crm-db -p 5435:5432 -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=crm postgres:16
sleep 5
docker exec -i crm-db psql -U postgres -d crm <<'SQL'
CREATE TABLE person (id serial PRIMARY KEY, full_name text NOT NULL, email text NOT NULL UNIQUE);
CREATE TABLE person_contact (
    person_id int NOT NULL REFERENCES person (id),
    kind text NOT NULL CHECK (kind IN ('phone', 'address')),
    value text NOT NULL,
    UNIQUE (person_id, kind, value));
SQL
```

## Step 2: QueryAPIGate, with writes allowed

```bash
mkdir -p ~/crm-demo
export QUERYAPIGATE_HOME=~/crm-demo QUERYAPIGATE_API_KEY=admin-secret QUERYAPIGATE_ALLOW_WRITES=1
queryapigate serve
```

## Step 3: The API, and a key for the app

In another terminal, the connection, then the query: three steps, and the parameters with a rule for every field of a
contact:

```bash
curl -s -X POST localhost:5000/api/v1/connections -H 'X-API-Key: admin-secret' -H 'Content-Type: application/json' \
    -d '{"name": "crm", "db": "postgres", "host": "127.0.0.1", "port": 5435, "user": "postgres",
         "password": "pw", "database": "crm"}'
curl -s -X POST localhost:5000/api/v1/queries -H 'X-API-Key: admin-secret' -H 'Content-Type: application/json' -d '{
    "name": "register_person", "description": "Register a person and their contacts",
    "connection_name": "crm", "publish": true,
    "steps": [
        {"name": "person", "returns": "one",
         "sql": "INSERT INTO person (full_name, email) VALUES (:full_name, :email) RETURNING id"},
        {"name": "contacts", "for_each": "contacts", "as": "contact", "returns": "none",
         "sql": "INSERT INTO person_contact (person_id, kind, value) VALUES (:person.id, :contact.kind, :contact.value)"},
        {"name": "saved", "returns": "one",
         "sql": "SELECT p.id, p.full_name, count(c.kind) AS contacts FROM person p LEFT JOIN person_contact c ON c.person_id = p.id WHERE p.id = :person.id GROUP BY p.id"}
    ],
    "parameters": {
        "full_name": {"type": "str", "min_length": 1, "max_length": 100},
        "email": {"type": "str", "pattern": "[^@ ]+@[^@ ]+"},
        "contacts": {"type": "list", "min_items": 0, "max_items": 20,
                     "items": {"kind": {"type": "str", "enum": ["phone", "address"]},
                               "value": {"type": "str", "min_length": 1, "max_length": 200}}}
    }}'
curl -s -X POST localhost:5000/api/v1/api-keys -H 'X-API-Key: admin-secret' -H 'Content-Type: application/json' \
    -d '{"name": "signup-form", "connections": [], "queries": [{"name": "register_person", "allow_writes": true}]}'
```

Keep the `secret` from the last response: it's the form's key. It may call this one query, and write through it,
and nothing else.

What the steps say:

- **`person`** inserts the person, and `RETURNING id` gives its new id. `returns: "one"` means it must give exactly one
  row - and lets later steps use it as `:person.id`.
- **`contacts`** runs once for each item of the `contacts` list, which it calls `contact`: `:contact.kind` and
  `:contact.value` are that item's fields. `returns: "none"`: it gives no rows. Its items go to PostgreSQL as one
  multi-row `INSERT`.
- **`saved`** reads back what was saved. The call answers with the last step's rows (`"result"` can name another).

Saving checks the wiring: a step using `:person.name`, which `person` doesn't return, or `:contact.colour`, which a
contact doesn't have, is refused with `invalid_steps`, naming the step.

## Step 4: Call it

What the form sends:

```bash
curl -s -X POST localhost:5000/q/register_person -H 'X-API-Key: <the form key>' -H 'Content-Type: application/json' \
    -H 'Idempotency-Key: signup-7f3a' \
    -d '{"params": {"full_name": "Asha Rao", "email": "asha@example.com",
                    "contacts": [{"kind": "phone", "value": "+91 98450 00000"},
                                 {"kind": "address", "value": "12 MG Road, Bengaluru"}]}}'
```

```json
[{"id":1,"full_name":"Asha Rao","contacts":2}]
```

Sent again with the same `Idempotency-Key` - a form submitted twice, a retry after a timeout - it answers the same,
with `Idempotent-Replayed: true`, and saves nothing more.

## Step 5: See all or nothing

A contact that breaks a rule is refused before anything runs, and the error says which:

```bash
curl -s -X POST localhost:5000/q/register_person -H 'X-API-Key: <the form key>' -H 'Content-Type: application/json' \
    -d '{"params": {"full_name": "Ravi K", "email": "ravi@example.com",
                    "contacts": [{"kind": "phone", "value": "080 1234"}, {"kind": "fax", "value": "080 5678"}]}}'
```

```json
{"error":"Invalid parameters: contacts[1].kind must be one of: phone, address","code":"param_invalid", ...}
```

One the database refuses - here, the same phone number twice - rolls back the person already inserted in the same
call:

```bash
curl -s -X POST localhost:5000/q/register_person -H 'X-API-Key: <the form key>' -H 'Content-Type: application/json' \
    -d '{"params": {"full_name": "Ravi K", "email": "ravi@example.com",
                    "contacts": [{"kind": "phone", "value": "080 1234"}, {"kind": "phone", "value": "080 1234"}]}}'
docker exec crm-db psql -U postgres -d crm -c "SELECT count(*) FROM person WHERE email = 'ravi@example.com'"
```

The call answers `500`, `{"error":"Step 'contacts' failed - nothing was changed","code":"query_failed",
"step":"contacts", ...}`, and the count is `0`: no Ravi without
his contacts. Before steps, this took two calls - and a failed second call left the person behind.

## Step 6: What history shows

```bash
curl -s 'localhost:5000/api/v1/queries/register_person/history?limit=3' -H 'X-API-Key: admin-secret'
```

Each call is one run. A successful one lists its steps - `{"name": "contacts", "rows": 2, "ms": 0.4}` - and a failed
one names the step that failed. The Console shows the steps on the query's SQL tab, and its Run tab calls the query
with the contacts typed as JSON.

## On MySQL

MySQL has no `RETURNING`, so the id comes from a step of its own, on the same connection and in the same transaction.
The first step becomes two:

```json
{"name": "insert_person", "returns": "none",
 "sql": "INSERT INTO person (full_name, email) VALUES (:full_name, :email)"},
{"name": "person", "returns": "one", "sql": "SELECT LAST_INSERT_ID() AS id"}
```

The rest is the same. Two things to know about MySQL's tables:

- **Write the foreign key at table level**, `FOREIGN KEY (person_id) REFERENCES person (id)`. MySQL accepts
  `person_id int REFERENCES person (id)` inside a column's definition and ignores it.
- MariaDB 10.5 and later has `RETURNING`: the PostgreSQL steps work there unchanged. So does SQLite from 3.35, where a
  steps transaction also turns on foreign-key checks, which SQLite otherwise leaves off.

## On H2 and other JDBC databases

H2 and DB2 give the new id back from a select over the insert, so the first step stays one:

```json
{"name": "person", "returns": "one",
 "sql": "SELECT id FROM FINAL TABLE (INSERT INTO person (full_name, email) VALUES (:full_name, :email))"}
```

On SQL Server, `INSERT INTO person (full_name, email) OUTPUT INSERTED.id VALUES (:full_name, :email)`. On Oracle, a
step `SELECT person_seq.NEXTVAL AS id FROM dual` comes first, and the insert uses `:person.id`. Two things differ from
PostgreSQL:

- H2 reserves `VALUE`: name the contact's column something else, and its field to match (`detail`, say).
- A generic `jdbc` connection sends the contacts one by one rather than as one `INSERT` - and an error names the
  contact that failed.

## Going to production

- **Grant the write to the query, not the key.** A `queries` grant with `"allow_writes": true` lets the form write
  through `register_person` only; its key can't run other writes. Each step is still checked against the key's
  `allowed_tables` and `allowed_write_ops`.
- **Cap the lists.** `max_items` on the list, and `max_length` on each text field: the transaction holds its locks for
  as long as its statements take, and a list of 1,000 contacts is 1,000 rows.
- **Send an `Idempotency-Key`** from the form, one per submission: a double-click or a retry saves once.
- **Watch the failures** in run history (`status=error`, the step named) and in `queryapigate_queries_total` on
  `/metrics`, by status.
- **Let an AI agent register people too**, over MCP: add `"agent_writes": "insert"` to the query (or `"approval"`, for
  a person to approve each call, every step shown). Each step that writes is then held to a row ceiling - 1 row for
  `person`, and the list's `max_items` for `contacts`. See
  [write tools](../documentation/MCP.md#write-tools-agents-that-write-approved-by-a-person).
- **Edit the steps in the Console**: New version, then What it runs - Steps. Each step lists the values it uses,
  linked to the step or list they come from.
- **Start from a template next time**: API, Templates, Insert - **A record and its children** builds these steps
  from a table and the one whose foreign key points to it, the new key given back the way your database does.

## Clean up

```bash
docker rm -fv crm-db
rm -rf ~/crm-demo
```

*Verified on 2026-12-14 with PostgreSQL 16: the person and both contacts saved in one call, the same call with its
`Idempotency-Key` replayed without a second write, the `fax` item refused with a `400` before anything ran, the
repeated phone refused at step `contacts` with no person left behind, and history listing each step. The MySQL steps
were run in the test suite on MySQL 8 and MariaDB 11.4.*
