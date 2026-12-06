# How to move a Spring Data repository onto saved queries

**Time:** 25 minutes. **You'll end up with:** a JPA entity's table served as REST endpoints - its `findAll`, `findById`
and `findBy...` methods and its `@Query`s as saved queries, generated from the table and imported from the Java rather
than written by hand, then checked for plans that would read the table whole.

> **Experimental** - generated queries, Spring Data repository import, list parameters and query plan checks are new
> and may change in any minor release ([what experimental means](../CHANGELOG.md#versioning-and-compatibility)).

Most of a repository is a table's list and its lookups by a key. The table already says what they are - its columns,
its primary key and its indexes - so `queryapigate generate-queries` writes those queries for you, as a configuration
file to read and change before you apply it. The rest is in the repository's source: the `findBy...` names Spring
Data turns into SQL and the `@Query`s someone wrote. `queryapigate import-spring-repository` reads those from the
`.java` files and writes them the same way, with a line for every method it left out and why. What neither can do (a
join, a write) you add by hand. The references are [Generated queries](../documentation/API.md#generated-queries) and
[Spring Data repositories, imported](../documentation/API.md#spring-data-repositories-imported).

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

The entity and the repository it backed, in `Asset.java` and `AssetRepository.java` (imports left out here):

```java
@Entity
public class Asset {
    @Id @GeneratedValue(strategy = GenerationType.IDENTITY) private Long id;
    @Column(nullable = false, unique = true, length = 40) private String assetCode;
    @Column(nullable = false) private Long ownerId;
    @Enumerated(EnumType.STRING) private AssetStatus status;
    private boolean isDeleted;
    private LocalDateTime createdAt;
    @JdbcTypeCode(SqlTypes.JSON) private Map<String, Object> details;
}

enum AssetStatus { ACTIVE, RETIRED }
```

```java
public interface AssetRepository extends JpaRepository<Asset, Long> {
    Optional<Asset> findByAssetCode(String assetCode);
    Page<Asset> findByOwnerIdAndIsDeleted(Long ownerId, boolean isDeleted, Pageable pageable);
    List<Asset> findByStatus(AssetStatus status);
    List<Asset> findTop5ByOwnerIdOrderByCreatedAtDesc(Long ownerId);

    @Query(value = "SELECT status, COUNT(*) AS assets FROM asset WHERE owner_id = :ownerId GROUP BY status",
           nativeQuery = true)
    List<Object[]> statusCountsForOwner(@Param("ownerId") Long ownerId);

    @Modifying
    @Query("update Asset a set a.isDeleted = true where a.id = :id")
    int softDelete(@Param("id") Long id);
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
| `findByStatus(status)` | (none) | `status` has no index: a lookup by it reads the whole table. Step 4 imports it; step 7 checks it. |

A lookup is made only for an index - so each one reads the index, never the table. A decimal, date, timestamp or
UUID parameter gets a `pattern` (a bad value is a 400, not a database error) and an `example`; an enum column's
parameter gets its values as `enum`. An index on a column that can't be a parameter (JSON, binary) is left out, with a
note at the top of the file saying so.

## Step 4: import the rest of the repository

Generation stops at the table's keys. The other methods are in the Java: give the importer the repository and its
entity - files, or a folder such as `src/main/java`, read for every `.java` file under it:

```bash
queryapigate import-spring-repository assets AssetRepository.java Asset.java --names camel --out imported.yaml
```

```
Wrote the configuration to imported.yaml
Skipped AssetRepository.softDelete: it writes (@Modifying, INSERT/UPDATE/DELETE): a saved query can write (how-to 10), but the importer makes reads only - write it by hand
Note: The CRUD methods a repository inherits (findAll, findById, ...) are not imported: generate-queries makes each table's list and its lookups by key
5 queries from 6 method(s) of 1 repository: 1 skipped, 0 with problems.
```

Nothing ran but a look at the catalogue: the importer read the Java, found the table and columns the entity maps to
(`assetCode` is `asset_code`, as Spring Boot names it), checked them on the connection and typed each parameter from
its column. The file starts with what became of each method, then the queries (one shown in full):

```yaml
# AssetRepository.findByAssetCode: asset_findByAssetCode
# AssetRepository.findByOwnerIdAndIsDeleted: asset_findByOwnerIdAndIsDeleted
#   note: Pageable/Sort: pages with ?page= and page_size, or the cursor; a Sort is not taken from the caller - the order is the method's
# AssetRepository.findByStatus: asset_findByStatus
# AssetRepository.findTop5ByOwnerIdOrderByCreatedAtDesc: asset_findTop5ByOwnerIdOrderByCreatedAtDesc
# AssetRepository.statusCountsForOwner: asset_statusCountsForOwner
# AssetRepository.softDelete: skipped - it writes (@Modifying, INSERT/UPDATE/DELETE): a saved query can write (how-to 10), but the importer makes reads only - write it by hand
...
- name: asset_findTop5ByOwnerIdOrderByCreatedAtDesc
  connection_name: assets
  description: AssetRepository.findTop5ByOwnerIdOrderByCreatedAtDesc
  sql: SELECT `id`, `asset_code` AS `assetCode`, `owner_id` AS `ownerId`, `status`, `is_deleted` AS `isDeleted`, `created_at`
    AS `createdAt`, `details` FROM `asset` WHERE `owner_id` = :ownerId ORDER BY `created_at` DESC LIMIT 5
  parameters:
    ownerId:
      type: int
      min: 0
      description: asset.owner_id (bigint unsigned)
  columns:
    isDeleted: 'is_deleted BIT(1): a boolean, served as 1 or 0'
```

| Repository method | Imported as | How |
|---|---|---|
| `findByStatus(status)` | `asset_findByStatus` | A derived query: `WHERE status = :status`, the enum's values from the `ENUM` column, a cursor on the `@Id`. |
| `findTop5ByOwnerIdOrderByCreatedAtDesc(ownerId)` | `asset_findTop5By...` | `Top5` is `LIMIT 5`, `OrderBy...Desc` the order. |
| `statusCountsForOwner(ownerId)` | `asset_statusCountsForOwner` | A native `@Query`, as written. `:ownerId` is a parameter, typed from `owner_id`. |
| `softDelete(id)` | (skipped) | A write. A saved query can write ([how-to 10](10-allow-a-saved-query-to-write-data.md)); the importer makes reads only. |

`findByAssetCode` and `findByOwnerIdAndIsDeleted` are imported too: the same lookups generate-queries made from the
indexes, under the method's name. Keep one of each - here the generated ones, so delete `asset_findByAssetCode` and
`asset_findByOwnerIdAndIsDeleted` from `imported.yaml`. A JPQL `@Query` is translated when it reads one entity's
fields (`SELECT a FROM Asset a WHERE a.status = :status ORDER BY a.createdAt`); a join, a function or SpEL is skipped
with its reason, never guessed at.

## Step 5: change what the API shouldn't show, and add what JPA did by hand

The files are yours to edit before anything is saved: take `details` out of a `SELECT` the entity never returned, drop
a lookup nobody calls, rename one. Then add what neither generation nor import makes. `findAllById(ids)` - a CRUD
method, inherited - is a list parameter, `IN (:ids)`, each id bound on its own. In `asset.yaml`:

```yaml
- name: asset_by_ids
  connection_name: assets
  description: The assets with these ids (findAllById)
  sql: SELECT `id`, `asset_code` AS `assetCode`, `owner_id` AS `ownerId`, `status`, `is_deleted` AS `isDeleted`,
    `created_at` AS `createdAt`, `details` FROM `asset` WHERE `id` IN (:ids)
  parameters:
    ids: {type: list, items: int, max_items: 100}
```

## Step 6: apply it

```bash
queryapigate config diff asset.yaml
queryapigate config apply asset.yaml
queryapigate config diff imported.yaml
queryapigate config apply imported.yaml
```

```
5 to create, 0 to change.
Applied: the server matches the file (sha256 c867e95dbd8b).
...
On the server but not in the file - applying leaves them alone:
    queries[asset_by_asset_code]
    queries[asset_by_id]
    queries[asset_by_ids]
    queries[asset_by_owner_id_and_is_deleted]
    queries[asset_list]

3 to create, 0 to change.
Applied: the server matches the file (sha256 4e3ef73e7a98).
```

The queries are published - `/q/<name>` serves them. Applying one file leaves what another made alone, so the two can
stay apart. Kept in git, the files are how the queries change from now on: edit, `config diff`, `config apply`
([configuration as code](../documentation/API.md#configuration-as-code)).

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

The imported ones answer the same way:

```bash
curl "localhost:5000/q/asset_findTop5ByOwnerIdOrderByCreatedAtDesc?ownerId=7" -H "X-API-Key: dev-key"
curl "localhost:5000/q/asset_findByStatus?status=LOST" -H "X-API-Key: dev-key"
```

```json
[{"id":457,"assetCode":"A-00457","ownerId":7,"status":"ACTIVE","isDeleted":0,"createdAt":"2026-01-20 10:00:00","details":null},
 {"id":407,"assetCode":"A-00407","ownerId":7,"status":"ACTIVE","isDeleted":0,"createdAt":"2026-01-18 08:00:00","details":null},
 {"id":357,"assetCode":"A-00357","ownerId":7,"status":"ACTIVE","isDeleted":0,"createdAt":"2026-01-16 06:00:00","details":null},
 {"id":307,"assetCode":"A-00307","ownerId":7,"status":"ACTIVE","isDeleted":0,"createdAt":"2026-01-14 04:00:00","details":null},
 {"id":257,"assetCode":"A-00257","ownerId":7,"status":"ACTIVE","isDeleted":0,"createdAt":"2026-01-12 02:00:00","details":null}]
{"error":"Invalid parameters: status must be one of: ACTIVE, RETIRED","code":"param_invalid","errors":{"status":"must be one of: ACTIVE, RETIRED"},"request_id":"64afa7cbb699"}
```

**Booleans are `1` and `0`.** MySQL has no boolean type: a `BIT(1)` or `TINYINT(1)` comes back as a number, which is
what the column's description says in `/openapi.json`. A client that read `true`/`false` from the entity reads
`isDeleted != 0` - or keeps a boolean in its own model and maps it there. A boolean *parameter* takes `true`/`false`
(or `1`/`0`), as above.

**Paging.** `asset_list` and the many-row lookups answer `X-Next-Cursor` while more rows follow - send it back as
`?cursor=` for the next page ([Cursor pagination](../documentation/API.md#cursor-pagination)). `Pageable`'s
`?page=` still works, as an `OFFSET`. The order is the method's: a caller can't send another, as a `Sort` argument
could.

## Step 7: check the plans before anyone calls them

```bash
queryapigate check-plans
```

```
asset_by_asset_code v1: no findings
asset_by_id v1: no findings
asset_by_ids v1: no findings
asset_by_owner_id_and_is_deleted v1: no findings
asset_findByStatus v1: no findings
asset_findTop5ByOwnerIdOrderByCreatedAtDesc v1: no findings
asset_list v1: no findings
asset_statusCountsForOwner v1: no findings
8 checked, 0 with findings, 0 failed.
```

The generated ones are clean by construction. `asset_findByStatus` is clean only because the table is small: a table
counts as big from 10,000 rows. With the threshold lowered to what the table holds:

```bash
queryapigate check-plans asset_findByStatus --rows 100
```

```
asset_findByStatus v1: 1 finding(s)
  full_scan: reads asset whole (about 500 rows) - an index on what it filters by would let it read only those
1 checked, 1 with findings, 0 failed.
```

On a production copy that's the query that holds a connection for seconds. Add the index (`CREATE INDEX
idx_status ON asset (status)`), or page it. In CI, `queryapigate check-plans --fail-on-findings` fails the build
when a query's plan reads a big table whole ([Query plan checks](../documentation/API.md#query-plan-checks)).

## What isn't generated or imported

- **Joins** - a `findBy` through an association (`findByOwnerName`), a JPQL `JOIN`, a projection of two entities:
  write the SQL, in the same file. Each is one saved query; check its plan.
- **What runs as Java** - SpEL (`#{...}`), a default method, a custom implementation, Specifications and Querydsl:
  the importer reports each one it finds and why it left it.
- **Writes** (`save`, `delete`, `@Modifying`, `deleteBy`) - a saved query can write
  ([how-to 10](10-allow-a-saved-query-to-write-data.md)), but none is generated or imported.
- **Relationships** (`@OneToMany`): the child table's lookup by its foreign key is generated if the key is indexed
  (MySQL indexes every foreign key); the nesting is the client's.

Clean up: `docker rm -fv assets-db`.
