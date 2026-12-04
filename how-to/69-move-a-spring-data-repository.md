# How to move a Spring Data repository onto saved queries

**Time:** 20 minutes. **You'll end up with:** a JPA entity's table served as REST endpoints - its `findAll`, `findById`
and `findBy...` methods as saved queries, generated from the table rather than written by hand, then checked for
plans that would read the table whole.

> **Experimental** - generated queries, list parameters and query plan checks are new and may change in any minor
> release ([what experimental means](../CHANGELOG.md#versioning-and-compatibility)).

Most of a repository is a table's list and its lookups by a key. The table already says what they are - its columns,
its primary key and its indexes - so `queryapigate generate-queries` writes those queries for you, as a configuration
file to read and change before you apply it. What it can't know (a custom `@Query`, a join, a method on a column with
no index) you add to the same file by hand. The reference is
[Generated queries](../documentation/API.md#generated-queries).

## Step 1: a table the way JPA left it

A MySQL with an `asset` table shaped like a typical entity's - a `BIT(1)` boolean, an enum, a unique business key and
an index for the owner's lookups:

```bash
docker run -d --name assets-db -e MYSQL_ROOT_PASSWORD=pw -e MYSQL_DATABASE=assets -e MYSQL_USER=app \
  -e MYSQL_PASSWORD=app-pw -p 53306:3306 mysql:8.4
```

```sql
CREATE TABLE asset (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  asset_code  VARCHAR(40) NOT NULL,
  owner_id    BIGINT UNSIGNED NOT NULL,
  status      ENUM('ACTIVE', 'RETIRED') NOT NULL,
  is_deleted  BIT(1) NOT NULL DEFAULT b'0',
  created_at  DATETIME(6) NOT NULL,
  details     JSON,
  UNIQUE KEY uk_asset_code (asset_code),
  KEY idx_owner_deleted (owner_id, is_deleted)
);
```

The repository it backed:

```java
public interface AssetRepository extends JpaRepository<Asset, Long> {
    Optional<Asset> findByAssetCode(String assetCode);
    Page<Asset> findByOwnerIdAndIsDeleted(Long ownerId, boolean isDeleted, Pageable pageable);
    List<Asset> findByStatus(AssetStatus status);
}
```

## Step 2: a server and the connection

```bash
pip install "queryapigate[server,mysql]"
QUERYAPIGATE_API_KEY=dev-key queryapigate serve
```

```bash
curl -X POST localhost:5000/api/v1/connections -H "X-API-Key: dev-key" -H "Content-Type: application/json" \
  -d '{"name": "assets", "db": "mysql", "host": "127.0.0.1", "port": 53306, "user": "app",
       "password": "app-pw", "database": "assets"}'
```

## Step 3: generate the table's queries

In another terminal, in the same folder (the command reads the server's store, `QUERYAPIGATE_HOME`):

```bash
queryapigate generate-queries assets asset --names camel --out asset.yaml
```

```
Wrote the configuration to asset.yaml
4 queries from 1 table(s).
```

`--names camel` gives each column its camelCase name, as the entity's JSON had it - `asset_code AS assetCode` - and
each parameter too. Leave it out to keep the column names. Several tables go in one file
(`generate-queries assets asset owner location ...`), and `--prefix` keeps two databases' tables apart. In the
Console the same is **Connections** → **Generate** on the connection's row: pick tables, read the queries, save them as
drafts or download the file.

The file (one query shown in full):

```yaml
- name: asset_by_owner_id_and_is_deleted
  connection_name: assets
  description: The rows of asset by owner_id, is_deleted (index idx_owner_deleted)
  sql: SELECT `id`, `asset_code` AS `assetCode`, `owner_id` AS `ownerId`, `status`, `is_deleted` AS `isDeleted`, `created_at`
    AS `createdAt`, `details` FROM `asset` WHERE `owner_id` = :ownerId AND `is_deleted` = :isDeleted
  parameters:
    ownerId:
      type: int
      min: 0
      description: asset.owner_id (bigint unsigned)
    isDeleted:
      type: bool
      description: asset.is_deleted (bit(1))
  keyset:
  - '"id"'
  columns:
    isDeleted: 'is_deleted BIT(1): a boolean, served as 1 or 0'
```

What each repository method became:

| Repository method | Generated query | Why it looks like this |
|---|---|---|
| `findAll(Pageable)` | `asset_list` | Every column named, never `*`: a column added later doesn't change the API. Pages by a cursor on the primary key (`keyset`), so page 1,000 costs what page 1 does. |
| `findById(id)` | `asset_by_id` | The primary key. `min: 0`: the column is unsigned. |
| `findByAssetCode(code)` | `asset_by_asset_code` | A unique index: one row, so no cursor. `max_length: 40` from `VARCHAR(40)` - a longer value is a 400, not a query. |
| `findByOwnerIdAndIsDeleted(...)` | `asset_by_owner_id_and_is_deleted` | One query per index, each of its columns a parameter typed from the column. Many rows: a cursor on the primary key. |
| `findByStatus(status)` | (none) | `status` has no index: a lookup by it reads the whole table. See step 6. |

A lookup is made only for an index - so each one reads the index, never the table. A decimal, date, timestamp or
UUID parameter gets a `pattern` (a bad value is a 400, not a database error) and an `example`; an enum column's
parameter gets its values as `enum`. An index on a column that can't be a parameter (JSON, binary) is left out, with a
note at the top of the file saying so.

## Step 4: change what the API shouldn't show, and add what JPA did by hand

The file is yours to edit before anything is saved: take `details` out of a `SELECT` the entity never returned, drop
a lookup nobody calls, rename one. Then add what generation can't know. `findAllById(ids)` is a list parameter - `IN
(:ids)`, each id bound on its own:

```yaml
- name: asset_by_ids
  connection_name: assets
  description: The assets with these ids (findAllById)
  sql: SELECT `id`, `asset_code` AS `assetCode`, `owner_id` AS `ownerId`, `status`, `is_deleted` AS `isDeleted`,
    `created_at` AS `createdAt`, `details` FROM `asset` WHERE `id` IN (:ids)
  parameters:
    ids: {type: list, items: int, max_items: 100}
```

And `findByStatus`, written by hand since no index serves it:

```yaml
- name: asset_by_status
  connection_name: assets
  description: The assets in a status (findByStatus)
  sql: SELECT `id`, `asset_code` AS `assetCode`, `status` FROM `asset` WHERE `status` = :status
  parameters:
    status: {type: str, enum: [ACTIVE, RETIRED]}
```

## Step 5: apply it

```bash
queryapigate config diff asset.yaml
queryapigate config apply asset.yaml
```

```
6 to create, 0 to change.
Applied: the server matches the file (sha256 10c49ebb399b).
```

The queries are published - `/q/<name>` serves them. Kept in git, the file is how they change from now on: edit,
`config diff`, `config apply` ([configuration as code](../documentation/API.md#configuration-as-code)).

```bash
curl "localhost:5000/q/asset_by_owner_id_and_is_deleted?ownerId=7&isDeleted=false&page_size=3" -H "X-API-Key: dev-key"
```

```json
[{"id":7,"assetCode":"A-00007","ownerId":7,"status":"ACTIVE","isDeleted":0,"createdAt":"2026-01-01 16:00:00","details":null},
 {"id":57,"assetCode":"A-00057","ownerId":7,"status":"ACTIVE","isDeleted":0,"createdAt":"2026-01-03 18:00:00","details":null},
 {"id":107,"assetCode":"A-00107","ownerId":7,"status":"ACTIVE","isDeleted":0,"createdAt":"2026-01-05 20:00:00","details":null}]
```

```bash
curl "localhost:5000/q/asset_by_ids?ids=3&ids=25" -H "X-API-Key: dev-key"
curl "localhost:5000/q/asset_by_id?id=-1" -H "X-API-Key: dev-key"
```

```json
[{"id":3,"assetCode":"A-00003","ownerId":3,"status":"ACTIVE","isDeleted":0,"createdAt":"2026-01-01 12:00:00","details":null},
 {"id":25,"assetCode":"A-00025","ownerId":25,"status":"ACTIVE","isDeleted":1,"createdAt":"2026-01-02 10:00:00","details":null}]
{"error":"Invalid parameters: id must be at least 0","code":"param_invalid","errors":{"id":"must be at least 0"},"request_id":"1543ab91f655"}
```

**Booleans are `1` and `0`.** MySQL has no boolean type: a `BIT(1)` or `TINYINT(1)` comes back as a number, which is
what the column's description says in `/openapi.json`. A client that read `true`/`false` from the entity reads
`isDeleted != 0` - or keeps a boolean in its own model and maps it there. A boolean *parameter* takes `true`/`false`
(or `1`/`0`), as above.

**Paging.** `asset_list` and the many-row lookups answer `X-Next-Cursor` while more rows follow - send it back as
`?cursor=` for the next page ([Cursor pagination](../documentation/API.md#cursor-pagination)). `Pageable`'s
`?page=` still works, as an `OFFSET`.

## Step 6: check the plans before anyone calls them

```bash
queryapigate check-plans
```

```
asset_by_asset_code v1: no findings
asset_by_id v1: no findings
asset_by_ids v1: no findings
asset_by_owner_id_and_is_deleted v1: no findings
asset_by_status v1: no findings
asset_list v1: no findings
6 checked, 0 with findings, 0 failed.
```

The generated ones are clean by construction. `asset_by_status` is clean only because the table is small: a table
counts as big from 10,000 rows. With the threshold lowered to what the table holds:

```bash
queryapigate check-plans asset_by_status --rows 100
```

```
asset_by_status v1: 1 finding(s)
  full_scan: reads asset whole (about 500 rows) - an index on what it filters by would let it read only those
1 checked, 1 with findings, 0 failed.
```

On a production copy that's the query that holds a connection for seconds. Add the index (`CREATE INDEX
idx_status ON asset (status)`), or page it. In CI, `queryapigate check-plans --fail-on-findings` fails the build
when a query's plan reads a big table whole ([Query plan checks](../documentation/API.md#query-plan-checks)).

## What isn't generated

- **Joins, projections, custom `@Query`s and Specifications** - write the SQL, in the same file. Each is one saved
  query; check its plan.
- **Methods on columns with no index** (`findByStatus`): on purpose - generate only what reads an index. Add the
  index, then generate again.
- **Writes** (`save`, `delete`) - a saved query can write ([how-to 10](10-allow-a-saved-query-to-write-data.md)), but
  none is generated.
- **Relationships** (`@OneToMany`): the child table's lookup by its foreign key is generated if the key is indexed
  (MySQL indexes every foreign key); the nesting is the client's.

Clean up: `docker rm -fv assets-db`.
