"""Spring Data repositories, imported (experimental, new in 0.57): POST
/api/v1/connections/<name>/import-spring-repository and `queryapigate import-spring-repository` read repository
interfaces and their entities as Java source and make each query method a saved query's definition - native and JPQL
@Query, findBy... names - reporting every method that wasn't imported and why.

The fixtures (tests/fixtures/spring) are a repository of the kind a load test moved by hand: an entity with @Table,
@Column, @ManyToOne, @Embedded with an @AttributeOverride, an enum, a @OneToMany, a projection; every derived-query
keyword; a text-block native query, a JPQL query in the subset and several outside it. Tested without a database (the
SQL as written), on SQLite end to end (every imported query saved, published and called), and with
QUERYAPIGATE_IT_MYSQL / QUERYAPIGATE_IT_POSTGRES (or QUERYAPIGATE_TEST_DATABASE_URL) on real MySQL and PostgreSQL."""
import contextlib
import io
import json
import os
import sqlite3
import tempfile
import unittest
from unittest import mock
from urllib.parse import urlsplit

from queryapigate import configcode, create_app, experimental, history, javasource, springimport
from tests import TEST_DATABASE_URL
from tests.helpers import write_connections

ADMIN = {'X-API-Key': 'admin-key'}
FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fixtures', 'spring')


def fixture_sources():
    return springimport.read_sources([FIXTURES])


def run_import(dialect='postgres', sources=None, **options):
    with mock.patch.object(springimport.store, 'get_connection', return_value={'db': dialect}):
        return springimport.import_repositories('assets', sources or fixture_sources(), check=False, **options)


def repository(body, entity=None):
    """One repository's source with the fixtures' entities, for the cases a test makes up."""
    text = ('package com.acme.assets.repository;\nimport com.acme.assets.domain.*;\n'
            f'interface ProbeRepository extends JpaRepository<{entity or "Asset"}, Long> {{\n{body}\n}}\n')
    return [s for s in fixture_sources() if 'AssetRepository' not in s['name']] + [{'name': 'Probe.java',
                                                                                    'text': text}]


def by_method(result):
    return {(m['repository'], m['method']): m for m in result['methods']}


def queries_by_name(result):
    return {q['name']: q for q in result['queries']}


SELECT_PG = ('SELECT "id", "asset_code", "name", "serial_no", "owner_id", "status", "is_deleted", "created_at", '
             '"price", "location_city", "country_code" FROM "asset"')


class JavaSourceTests(unittest.TestCase):
    def test_a_javadoc_built_to_be_slow_is_read_in_linear_time(self):
        # unclosed {@code and < tags, repeated: the old patterns rescanned to the end from each one (CodeQL ReDoS)
        import time
        for body in ('{@code ' * 20000, '<' * 100000, '{@code ' + ' ' * 100000):
            started = time.monotonic()
            javasource._javadoc('/** ' + body + ' */')
            self.assertLess(time.monotonic() - started, 0.5, body[:10])
        self.assertEqual(javasource._javadoc('/** Returns {@code  x  } and <b>bold</b>, {@link Foo#bar}. */'),
                         'Returns x and bold, Foo#bar.')

    def test_text_blocks_concatenation_and_comments(self):
        source = r'''
            package p;
            // a "quote" and a { brace in a comment
            /* @Query("not this") */
            interface R extends JpaRepository<A, Long> {
                String HEAD = "SELECT a" + " FROM A a";
                @Query(value = """
                        SELECT *
                          FROM t\
                         WHERE x = 'it''s' -- "quoted"
                           AND y = "A"
                        """,
                       nativeQuery = true)
                List<A> one();
                @Query(HEAD + " WHERE a.id = ?1")
                A two(long id);
            }'''
        [decl] = javasource.parse(source)
        one, two = decl.methods
        query = one.annotation('Query')
        self.assertEqual(query.get('value'), "SELECT *\n  FROM t WHERE x = 'it''s' -- \"quoted\"\n   AND y = \"A\"\n")
        self.assertIs(query.get('nativeQuery'), True)
        self.assertEqual(decl.fields[0].value, 'SELECT a FROM A a')
        self.assertIsInstance(two.annotation('Query').get('value'), javasource.Concat)

    def test_generics_initializers_nested_types_enums_and_records(self):
        source = '''
            @Entity @Table(name = "x", indexes = {@Index(columnList = "a, b"), @Index(columnList = "c")})
            public class X<T extends Comparable<T>> extends Base<Map<String, List<T>>> implements Serializable {
                private Map<String, List<Integer>> m = new HashMap<String, List<Integer>>(), n;
                private final Runnable r = () -> { if (a < b) run(); };
                int[] a, b[];
                static { init(); }
                @SuppressWarnings({"unchecked", "rawtypes"}) public <U> X(U u, String... rest) throws Exception {}
                enum Kind { A, B(1) { @Override int f() { return 2; } }, C;
                            Kind() {} Kind(int i) {} int f() { return 1; } }
                record View(Long id, @JsonProperty("c") String code) { View { Objects.requireNonNull(id); } }
                @interface Marker { String value() default ""; }
            }'''
        [decl] = javasource.parse(source)
        self.assertEqual([f.name for f in decl.fields], ['m', 'n', 'r', 'a', 'b'])
        self.assertEqual(str(decl.fields[0].type), 'Map<String, List<Integer>>')
        self.assertEqual(str(decl.fields[4].type), 'int[][]')
        self.assertIsInstance(decl.fields[0].value, javasource.Unresolved)
        self.assertEqual(str(decl.extends[0]), 'Base<Map<String, List<T>>>')
        [constructor] = decl.methods
        self.assertIsNone(constructor.returns)
        self.assertEqual([str(p.type) for p in constructor.params], ['U', 'String[]'])
        kind, view, marker = decl.types
        self.assertEqual(kind.constants, ['A', 'B', 'C'])
        self.assertEqual([(c.name, str(c.type)) for c in view.components], [('id', 'Long'), ('code', 'String')])
        self.assertEqual(marker.kind, 'annotation')
        self.assertEqual(len(decl.annotation('Table').get('indexes')), 2)

    def test_javadoc_summary_and_a_syntax_error_with_its_line(self):
        [decl] = javasource.parse('interface R {\n  /**\n   * The {@code asset} with this <b>code</b>.\n   *\n'
                                  '   * More.\n   * @param c the code\n   */\n  A f(String c);\n}')
        self.assertEqual(decl.methods[0].doc, 'The asset with this code.')
        with self.assertRaises(javasource.JavaSyntaxError) as raised:
            javasource.parse('interface R {\n  A f(String c;\n}')
        self.assertEqual(raised.exception.line, 2)


class NamingTests(unittest.TestCase):
    def test_spring_boot_naming(self):
        for name, expected in (('assetCode', 'asset_code'), ('serialNo', 'serial_no'), ('Asset', 'asset'),
                               ('OrderLine', 'order_line'), ('URLPath', 'urlpath'), ('address2Line', 'address2_line'),
                               ('id', 'id'), ('owner.id', 'owner_id'), ('"Order"', 'Order'), ('`Mixed`', 'Mixed')):
            self.assertEqual(springimport.physical(name), expected, name)
        self.assertEqual(springimport.physical('assetCode', 'standard'), 'assetCode')


class ImportTests(unittest.TestCase):
    """The fixtures without a database: the SQL each method becomes, its parameters, and why the rest weren't."""

    @classmethod
    def setUpClass(cls):
        cls.result = run_import()
        cls.queries = queries_by_name(cls.result)
        cls.methods = by_method(cls.result)

    def test_every_method_is_reported_once(self):
        declared = [(decl.name, m.name) for s in fixture_sources() for decl in javasource.all_types(
            javasource.parse(s['text'])) if decl.kind == 'interface' and decl.name.endswith('Repository')
            for m in decl.methods]
        self.assertEqual([(m['repository'], m['method']) for m in self.result['methods']], declared)
        imported = [m['query'] for m in self.result['methods'] if m['status'] == 'imported']
        self.assertEqual(imported, [q['name'] for q in self.result['queries']])
        for method in self.result['methods']:
            self.assertEqual(method['status'] == 'skipped', bool(method['reason']), method)

    def test_derived_queries(self):
        q = self.queries
        self.assertEqual(q['asset_findByAssetCode']['sql'], SELECT_PG + ' WHERE "asset_code" = :assetCode')
        self.assertNotIn('keyset', q['asset_findByAssetCode'])  # Optional: one row
        self.assertEqual(q['asset_findByAssetCode']['description'],
                         'The asset with this code. (AssetRepository.findByAssetCode)')
        paged = q['asset_findByOwnerIdAndIsDeleted']
        self.assertEqual(paged['sql'], SELECT_PG + ' WHERE "owner_id" = :ownerId AND "is_deleted" = :isDeleted')
        self.assertEqual(paged['keyset'], ['"id"'])
        self.assertEqual(paged['parameters']['ownerId']['type'], 'int')
        self.assertEqual(paged['parameters']['isDeleted']['type'], 'bool')
        self.assertIn('Pageable', self.methods[('AssetRepository', 'findByOwnerIdAndIsDeleted')]['notes'][0])
        for name, where in (
                ('findByStatusIn', '"status" IN (:statuses)'),
                ('findByPriceBetween', '"price" BETWEEN :low AND :high'),
                ('findByCreatedAtAfterAndCreatedAtBefore', '"created_at" > :from AND "created_at" < :to'),
                ('findByPriceLessThanEqualOrPriceGreaterThan', '"price" <= :cheap OR "price" > :dear'),
                ('findByNameContainingIgnoreCase', 'UPPER("name") LIKE UPPER(\'%\' || REPLACE(REPLACE(REPLACE('
                                                   ":fragment, '!', '!!'), '%', '!%'), '_', '!_') || '%') ESCAPE '!'"),
                ('findByAssetCodeStartingWith', '"asset_code" LIKE REPLACE(REPLACE(REPLACE(:prefix, \'!\', \'!!\'), '
                                                "'%', '!%'), '_', '!_') || '%' ESCAPE '!'"),
                ('findByNameLike', '"name" LIKE :pattern'),
                ('findByIsDeletedFalseAndStatusNot', '"is_deleted" = FALSE AND "status" <> :status'),
                ('findByPriceIsNullOrSerialNumberIsNotNull', '"price" IS NULL OR "serial_no" IS NOT NULL'),
                ('streamByLocationCountryCode', '"country_code" = :countryCode')):
            with self.subTest(name):
                self.assertEqual(q['asset_' + name]['sql'], SELECT_PG + ' WHERE ' + where)
                self.assertEqual(q['asset_' + name]['keyset'], ['"id"'])
        self.assertTrue(q['asset_findByNameEndingWithAndStatusNotIn']['sql'].endswith(
            "'%' || REPLACE(REPLACE(REPLACE(:suffix, '!', '!!'), '%', '!%'), '_', '!_') ESCAPE '!' AND \"status\" "
            'NOT IN (:excluded)'))
        self.assertEqual(q['asset_findTop3ByOwnerIdOrderByCreatedAtDescIdAsc']['sql'],
                         SELECT_PG + ' WHERE "owner_id" = :ownerId ORDER BY "created_at" DESC, "id" ASC LIMIT 3')
        self.assertEqual(q['asset_findFirstByOrderByCreatedAtDesc']['sql'],
                         SELECT_PG + ' ORDER BY "created_at" DESC LIMIT 1')
        for ordered in ('findTop3ByOwnerIdOrderByCreatedAtDescIdAsc', 'findFirstByOrderByCreatedAtDesc',
                        'searchByStatusOrderByAssetCodeAsc'):
            self.assertNotIn('keyset', q['asset_' + ordered])  # its own order: no cursor on the id
        self.assertEqual(q['asset_findDistinctByLocationCityAllIgnoreCase']['sql'],
                         SELECT_PG.replace('SELECT ', 'SELECT DISTINCT ') +
                         ' WHERE UPPER("location_city") = UPPER(:city)')
        self.assertEqual(q['asset_countByStatus']['sql'], 'SELECT COUNT(*) AS "count" FROM "asset" WHERE "status" = '
                                                          ':status')
        self.assertEqual(q['asset_existsByAssetCodeIgnoreCase']['sql'],
                         'SELECT EXISTS (SELECT 1 FROM "asset" WHERE UPPER("asset_code") = UPPER(:assetCode)) AS '
                         '"exists"')
        self.assertEqual(q['asset_findSummariesByStatus']['sql'],
                         'SELECT "id", "asset_code" FROM "asset" WHERE "status" = :status')

    def test_parameters_typed_from_the_java(self):
        q = self.queries
        self.assertEqual(q['asset_findByStatusIn']['parameters']['statuses'],
                         {'type': 'list', 'items': 'str', 'enum': ['ACTIVE', 'RETIRED'],
                          'description': 'asset.status (AssetStatus status)'})
        low = q['asset_findByPriceBetween']['parameters']['low']
        self.assertEqual((low['type'], low['example']), ('str', '0'))
        self.assertRegex('12.50', '^' + low['pattern'] + '$')
        since = q['asset_findByCreatedAtAfterAndCreatedAtBefore']['parameters']['from']
        self.assertRegex(since['example'], '^' + since['pattern'] + '$')
        self.assertEqual(q['asset_countByStatus']['parameters']['status']['enum'], ['ACTIVE', 'RETIRED'])
        refs = q['customer_findByExternalRefIn']['parameters']['refs']
        self.assertEqual((refs['type'], refs['items']), ('list', 'str'))
        self.assertRegex('00000000-0000-0000-0000-000000000000', '^' + refs['pattern'] + '$')
        renamed = q['customer_findByVersion']
        self.assertEqual(renamed['sql'].rsplit(' WHERE ', 1)[1], '"version" = :versionValue')
        self.assertIn('versionValue', self.methods[('CustomerRepository', 'findByVersion')]['notes'][0])

    def test_entity_mapping(self):
        q = self.queries
        # @Entity(name) is the table's name too, a @MappedSuperclass's fields come first, @Version is a column
        self.assertEqual(q['customer_findByEmailAddress']['sql'],
                         'SELECT "id", "created_at", "email_address", "external_ref", "version" FROM "customer" '
                         'WHERE "email_address" = :emailAddress')
        standard = queries_by_name(run_import(naming='standard'))
        self.assertTrue(standard['asset_findByNameLike']['sql'].startswith(
            'SELECT "id", "asset_code", "name", "serialNo", "owner_id", "status", "isDeleted", "createdAt", '))
        camel = queries_by_name(run_import(names='camel', prefix='app_', collection='assets'))
        found = camel['app_asset_findByAssetCode']
        self.assertTrue(found['sql'].startswith('SELECT "id", "asset_code" AS "assetCode", "name", "serial_no" AS '
                                                '"serialNumber", "owner_id" AS "ownerId", '))
        self.assertIn('"location_city" AS "city", "country_code" AS "countryCode" FROM', found['sql'])
        self.assertEqual(found['collection'], 'assets')
        self.assertEqual(found['connection_name'], 'assets')

    def test_query_annotations(self):
        q = self.queries
        native = q['asset_findRecentForOwner']
        self.assertEqual(native['sql'], "SELECT a.*\n  FROM asset a\n WHERE a.owner_id = :ownerId\n   AND "
                                        "a.created_at >= :since -- not :this, a comment\n   AND a.name <> 'a :literal'"
                                        '\n ORDER BY a.created_at DESC')
        self.assertEqual(list(native['parameters']), ['ownerId', 'since'])
        self.assertEqual(native['parameters']['ownerId']['type'], 'int')
        self.assertEqual(native['description'],
                         'An owner\'s assets added since a time, newest first. (AssetRepository.findRecentForOwner)')
        positional = q['asset_codesFor']
        self.assertEqual(positional['sql'], 'SELECT id, asset_code FROM asset WHERE status IN (:statuses) AND '
                                            'owner_id = :ownerId')
        self.assertEqual(positional['parameters']['statuses']['type'], 'list')
        self.assertEqual(q['asset_pricedForOwner']['sql'],
                         SELECT_PG + ' WHERE "owner_id" = :ownerId AND "price" >= :min ORDER BY "price" DESC')
        self.assertEqual(q['asset_byStatusAndName']['sql'],
                         SELECT_PG + ' WHERE "status" = :status AND ("name" LIKE :name OR "serial_no" IS NULL)')
        self.assertEqual(q['asset_countDeleted']['sql'], 'SELECT COUNT(*) AS "count" FROM "asset" WHERE "is_deleted" '
                                                         '= TRUE')

    def test_what_is_skipped_and_why(self):
        reasons = {k[1]: m['reason'] for k, m in self.methods.items() if m['status'] == 'skipped'}
        expected = {
            'findByOwnerNameAndStatus': 'owner.name goes through owner to its name - a join',
            'findByTagsLabel': 'tags is a collection - a join',
            'findByCreatedAtBetweenAndOwner': 'compares the whole Owner entity',
            'findByStatus': 'a dynamic projection',
            'findById': 'a CRUD method: generate-queries makes',
            'deleteByOwnerId': 'deleteBy deletes',
            'live': 'a default method',
            'archive': 'stored procedure (@Procedure)',
            'taggedWith': 'its JPQL has a join',
            'byNameAnyCase': 'calls a function (lower)',
            'views': 'a constructor expression',
            'softDelete': 'it writes (@Modifying',
            'byIdSpel': 'SpEL',
            'findByCreatedAtGreaterThan': '@NoRepositoryBean',
        }
        self.assertEqual(set(reasons), set(expected))
        for method, reason in expected.items():
            self.assertIn(reason, reasons[method], method)
        self.assertEqual(self.methods[('AssetRepository', 'softDelete')]['kind'], 'jpql')
        self.assertEqual(self.methods[('AssetRepository', 'byIdSpel')]['kind'], 'native')
        self.assertIn("Not checked against assets", self.result['notes'][0])

    def test_mysql(self):
        q = queries_by_name(run_import('mysql'))
        # by position, with no % in the SQL: MySQL is sent a statement with parameters with each % doubled
        self.assertTrue(q['asset_findByNameContainingIgnoreCase']['sql'].endswith(
            'WHERE INSTR(UPPER(`name`), UPPER(:fragment)) > 0'))
        self.assertTrue(q['asset_findByAssetCodeStartingWith']['sql'].endswith(
            'WHERE LOCATE(:prefix, `asset_code`) = 1'))
        self.assertTrue(q['asset_findByNameEndingWithAndStatusNotIn']['sql'].endswith(
            'WHERE LOCATE(:suffix, `name`, CHAR_LENGTH(`name`) - CHAR_LENGTH(:suffix) + 1) > 0 AND `status` NOT IN '
            '(:excluded)'))
        self.assertNotIn('%', ' '.join(query['sql'] for query in q.values()))
        self.assertTrue(q['asset_findByIsDeletedFalseAndStatusNot']['sql'].endswith(
            'WHERE `is_deleted` = 0 AND `status` <> :status'))
        self.assertEqual(q['asset_countDeleted']['sql'], 'SELECT COUNT(*) AS `count` FROM `asset` WHERE `is_deleted` '
                                                         '= 1')

    def test_derived_names_spring_reads_another_way(self):
        result = run_import(sources=repository('''
            List<Asset> findByOwner_IdAndAssetCodeNotLike(Long id, String code);
            List<Asset> findByIsDeletedTrueOrderByPriceDescAssetCode();
            List<Asset> findByPriceGreaterThanEqualAndPriceLessThan(BigDecimal a, BigDecimal b);
            List<Asset> findByNameIgnoreCaseAndStatus(String name, AssetStatus status);
            List<Asset> findByPriceIgnoreCase(BigDecimal p);
            List<Asset> findByStatusAndName(AssetStatus status);
            List<Asset> findByNameIsEmpty();
            List<Asset> findByName(List<String> names);
            List<Asset> findByStatusIn(AssetStatus status);
            List<Asset> findByColour(String colour);
            List<String> findNamesByStatus(AssetStatus status);
            int countByName(String name);
            String existsByName(String name);
            List<Asset> frobnicate(String x);
            void findByNameNotNull();
            List<Owner> findByAssetCode(String code);'''))
        probe = {m['method']: m for m in result['methods']}
        sql = {q['name']: q['sql'] for q in result['queries']}
        self.assertTrue(sql['probe_findByOwner_IdAndAssetCodeNotLike'].endswith(
            'WHERE "owner_id" = :id AND "asset_code" NOT LIKE :code'))
        self.assertTrue(sql['probe_findByIsDeletedTrueOrderByPriceDescAssetCode'].endswith(
            'WHERE "is_deleted" = TRUE ORDER BY "price" DESC, "asset_code" ASC'))
        self.assertTrue(sql['probe_findByPriceGreaterThanEqualAndPriceLessThan'].endswith(
            'WHERE "price" >= :a AND "price" < :b'))
        self.assertTrue(sql['probe_findByNameIgnoreCaseAndStatus'].endswith(
            'WHERE UPPER("name") = UPPER(:name) AND "status" = :status'))
        self.assertTrue(sql['probe_countByName'].startswith('SELECT COUNT(*)'))
        for method, reason in (('findByPriceIgnoreCase', 'price is not text'),
                               ('findByStatusAndName', 'needs a parameter the method does not have'),
                               ('findByNameIsEmpty', 'IsEmpty (a collection - a join) is not imported'),
                               ('findByName', 'a collection is compared with In'),
                               ('findByStatusIn', 'not a collection'),
                               ('findByColour', 'Asset has no property colour'),
                               ('findNamesByStatus', 'neither the entity nor a projection'),
                               ('existsByName', 'not a boolean'),
                               ('frobnicate', "neither a @Query nor a name Spring Data derives"),
                               ('findByNameNotNull', 'it returns nothing'),
                               ('findByAssetCode', 'another entity - a join')):
            with self.subTest(method):
                self.assertEqual(probe[method]['status'], 'skipped')
                self.assertIn(reason, probe[method]['reason'])

    def test_jpql_inside_and_outside_the_subset(self):
        result = run_import('mysql', sources=repository(r'''
            @Query("SELECT DISTINCT a.assetCode, a.price FROM Asset AS a " +
                   "WHERE a.price > 5 AND NOT (a.status = 'RETIRED') ORDER BY a.assetCode")
            List<Object[]> priced();
            @Query("FROM Asset WHERE assetCode LIKE ?1 ESCAPE '\\' AND status NOT IN ?2 AND price BETWEEN 1 AND 2.5")
            List<Asset> legacy(String code, Collection<AssetStatus> statuses);
            @Query("SELECT a FROM Asset a WHERE a.isDeleted = false AND a.createdAt < a.location.city " +
                   "AND a.status IN ('ACTIVE', 'X')")
            List<Asset> literals();
            @Query("SELECT a FROM Asset a WHERE a.id IN (SELECT t.asset.id FROM Tag t)")
            List<Asset> subquery();
            @Query("SELECT a.owner, count(a) FROM Asset a GROUP BY a.owner")
            List<Object[]> grouped();
            @Query("SELECT a FROM Asset a, Owner o WHERE a.owner.id = o.id")
            List<Asset> two();
            @Query("SELECT a FROM Asset a WHERE a.owner.name = :n")
            List<Asset> deep(@Param("n") String n);
            @Query("SELECT a FROM Asset a WHERE a.price = :missing")
            List<Asset> missing(BigDecimal price);
            @Query("SELECT t FROM Thing t")
            List<Asset> unknown();
            @Query(name = "Asset.byCode")
            List<Asset> named(String code);
            @Query(UNKNOWN_CONSTANT + " WHERE a.id = 1")
            List<Asset> constant();'''))
        probe = {m['method']: m for m in result['methods']}
        sql = {q['name']: q for q in result['queries']}
        self.assertEqual(sql['probe_priced']['sql'], "SELECT DISTINCT `asset_code`, `price` FROM `asset` WHERE "
                                                     "`price` > 5 AND NOT (`status` = 'RETIRED') ORDER BY `asset_code` "
                                                     'ASC')
        self.assertEqual(sql['probe_legacy']['sql'], SELECT_PG.replace('"', '`') + " WHERE `asset_code` LIKE :code "
                         "ESCAPE '\\\\' AND `status` NOT IN (:statuses) AND `price` BETWEEN 1 AND 2.5")
        self.assertEqual(sql['probe_legacy']['parameters']['statuses']['type'], 'list')
        self.assertTrue(sql['probe_literals']['sql'].endswith(
            "WHERE `is_deleted` = 0 AND `created_at` < `location_city` AND `status` IN ('ACTIVE', 'X')"))
        for method, reason in (('subquery', 'a subquery'), ('grouped', 'GROUP BY'), ('two', 'two entities'),
                               ('deep', 'goes through owner to its name - a join'),
                               ('missing', ':missing names no parameter'),
                               ('unknown', 'Thing, an entity not among the sources'),
                               ('named', 'a named query (Asset.byCode)'),
                               ('constant', 'UNKNOWN_CONSTANT, a constant not found')):
            with self.subTest(method):
                self.assertEqual(probe[method]['status'], 'skipped')
                self.assertIn(reason, probe[method]['reason'])

    def test_native_queries_markers(self):
        result = run_import(sources=repository(r'''
            @Query(value = "SELECT * FROM asset WHERE created_at::date = :day AND id IN :ids", nativeQuery = true)
            List<Asset> casts(@Param("day") LocalDate day, @Param("ids") Set<Long> ids);
            @NativeQuery("SELECT * FROM asset WHERE details ? 'k'")
            List<Asset> jsonOperator();
            @Query(value = "SELECT * FROM asset WHERE id = :nope", nativeQuery = true)
            List<Asset> unknownName(Long id);
            @Query(value = "SELECT * FROM asset WHERE id = ?3", nativeQuery = true)
            List<Asset> unknownPosition(Long id);
            @Query(value = "SELECT '{x}' FROM asset WHERE id = ?1", nativeQuery = true)
            List<Asset> braces(Long id);
            @Query(value = "INSERT INTO asset (name) VALUES (:name)", nativeQuery = true)
            void insert(@Param("name") String name);
            @Query(value = "SELECT * FROM asset WHERE status = ?1 AND page = ?2", nativeQuery = true)
            List<Asset> reserved(String status, int page, Pageable pageable);
            @Query(value = "SELECT * FROM asset", countQuery = "SELECT count(*) FROM asset", nativeQuery = true)
            Page<Asset> counted(Pageable pageable, String unused);'''))
        probe = {m['method']: m for m in result['methods']}
        sql = {q['name']: q for q in result['queries']}
        casts = sql['probe_casts']
        self.assertEqual(casts['sql'], 'SELECT * FROM asset WHERE created_at::date = :day AND id IN (:ids)')
        self.assertEqual(casts['parameters']['day']['example'], '2026-01-01')
        self.assertEqual(casts['parameters']['ids'], {'type': 'list', 'items': 'int', 'description': 'Set<Long> ids'})
        reserved = sql['probe_reserved']
        self.assertEqual(reserved['sql'], 'SELECT * FROM asset WHERE status = :status AND page = :pageValue')
        self.assertIn('Pageable/Sort', ' '.join(probe['reserved']['notes']))
        self.assertIn('countQuery is not imported', ' '.join(probe['counted']['notes']))
        self.assertIn('unused not in its query', ' '.join(probe['counted']['notes']))
        for method, reason in (('jsonOperator', 'a bare ?'), ('unknownName', ':nope names no parameter'),
                               ('unknownPosition', '?3 names no parameter of the method (it has 1)'),
                               ('braces', 'text placeholder'), ('insert', 'it writes')):
            with self.subTest(method):
                self.assertEqual(probe[method]['status'], 'skipped')
                self.assertIn(reason, probe[method]['reason'])

    def test_entities_it_cannot_map(self):
        sources = [{'name': 'E.java', 'text': '''
            @Entity class Sub extends Parent { @Id Long id; }
            @Entity class Parent { @Id Long id; }
            @Entity class Elsewhere extends NotHere { String name; }
            @Entity class Audited extends AbstractPersistable<Integer> { String name; }
            interface SubRepository extends CrudRepository<Sub, Long> {
                List<Sub> findById(long id);
                List<Sub> findByIdGreaterThan(Long id);
            }
            interface ElsewhereRepository extends Repository<Elsewhere, Long> { List<Elsewhere> findByName(String n); }
            interface AuditedRepository extends Repository<Audited, Integer> {
                List<Audited> findByIdIn(List<Integer> ids);
            }
            interface MissingRepository extends Repository<Missing, Long> { List<Missing> findByName(String n); }
            @RepositoryDefinition(domainClass = Audited.class, idClass = Integer.class)
            interface DefinedRepository { Optional<Audited> findFirstByNameOrderByIdDesc(String name); }
            '''}, {'name': 'Broken.java', 'text': 'class Broken {'}]
        result = run_import(sources=sources)
        reasons = {m['method'] + '@' + m['repository']: m['reason'] for m in result['methods']}
        self.assertIn('extends the entity Parent', reasons['findByIdGreaterThan@SubRepository'])
        self.assertIn('NotHere, which is not among the sources', reasons['findByName@ElsewhereRepository'])
        self.assertIn('Missing is not among the sources', reasons['findByName@MissingRepository'])
        sql = {q['name']: q['sql'] for q in result['queries']}
        self.assertEqual(sql['audited_findByIdIn'], 'SELECT "id", "name" FROM "audited" WHERE "id" IN (:ids)')
        self.assertEqual(sql['defined_findFirstByNameOrderByIdDesc'],
                         'SELECT "id", "name" FROM "audited" WHERE "name" = :name ORDER BY "id" DESC LIMIT 1')
        self.assertIn('Broken.java: not read - line 1:', result['notes'][1])

    def test_what_is_refused(self):
        for options, message in (({'names': 'pascal'}, 'names must be one of'),
                                 ({'naming': 'jpa'}, 'naming must be one of'),
                                 ({'prefix': 'a/'}, 'Filename may only contain'),
                                 ({'collection': 'Bad Name'}, 'collection')):
            with self.subTest(options), self.assertRaises(springimport.ApiError) as raised:
                run_import(**options)
            self.assertIn(message, raised.exception.message)
        for sources in ([], [{'name': 'a'}], 'text', [{'name': 'A.java', 'text': 'x' * 2_000_001}]):
            with self.subTest(sources=str(sources)[:30]), self.assertRaises(springimport.ApiError):
                with mock.patch.object(springimport.store, 'get_connection', return_value={'db': 'postgres'}):
                    springimport.import_repositories('assets', sources)
        with self.assertRaises(springimport.ApiError) as raised:
            run_import(sources=[{'name': 'A.java', 'text': '@Entity class A { @Id Long id; }'}])
        self.assertIn('No Spring Data repository', raised.exception.message)
        with self.assertRaises(springimport.ApiError) as raised:
            run_import('clickhouse')
        self.assertEqual(raised.exception.code, 'unsupported_operation')


def sqlite_schema(path, without_city=False):
    conn = sqlite3.connect(path)
    conn.executescript(f'''
        CREATE TABLE owner (id INTEGER PRIMARY KEY, name VARCHAR(80));
        CREATE TABLE asset (id INTEGER PRIMARY KEY, asset_code VARCHAR(40) NOT NULL UNIQUE, name VARCHAR(80),
                            serial_no VARCHAR(32), owner_id INTEGER REFERENCES owner (id), status VARCHAR(16),
                            is_deleted BOOLEAN NOT NULL DEFAULT 0, created_at TIMESTAMP, price NUMERIC(10, 2),
                            {'' if without_city else 'location_city VARCHAR(40),'} country_code VARCHAR(2));
        CREATE INDEX idx_owner_deleted ON asset (owner_id, is_deleted);
        CREATE TABLE tag (id INTEGER PRIMARY KEY, label VARCHAR(40), asset_id INTEGER);
        {'' if without_city else 'CREATE TABLE customer (id INTEGER PRIMARY KEY, created_at TIMESTAMP, '
                                 'email_address VARCHAR(120), external_ref CHAR(36), version INT);'}
    ''')
    conn.executemany('INSERT INTO owner VALUES (?, ?)', [(1, 'Ann'), (2, 'Bo'), (3, 'Cy')])
    if not without_city:
        conn.executemany('INSERT INTO asset VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', asset_rows())
    conn.commit()
    conn.close()


# ACTIVE, and named Pump 1... or with no serial number (the even ones): byStatusAndName's JPQL
PUMP_1_OR_NO_SERIAL = [n for n in range(1, 31) if n % 4 and (n % 2 == 0 or n in (1, 11, 13, 15, 17, 19))]


def asset_rows():
    names = {7: 'Valve 50% off', 8: 'valve_x', 9: 'Valve 50 percent'}
    return [(n, f'A-{n:04d}', names.get(n, f'Pump {n}'), f'S{n}' if n % 2 else None, n % 3 + 1,
             'RETIRED' if n % 4 == 0 else 'ACTIVE', int(n % 5 == 0), f'2026-01-{n:02d} 10:00:00', n * 10,
             ('Berlin', 'Paris', 'Pune')[n % 3], ('DE', 'FR', 'IN')[n % 3]) for n in range(1, 31)]


class SqliteTests(unittest.TestCase):
    """Imported, checked against a real SQLite, saved, published and called."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        sqlite_schema(os.path.join(self.tmp.name, 'assets.db'))
        sqlite_schema(os.path.join(self.tmp.name, 'thin.db'), without_city=True)
        write_connections({'assets': {'db': 'sqlite', 'database': os.path.join(self.tmp.name, 'assets.db'),
                                      'active': True},
                           'thin': {'db': 'sqlite', 'database': os.path.join(self.tmp.name, 'thin.db'),
                                    'active': True}})
        self.client = create_app().test_client()
        self.addCleanup(history.flush)

    def imported(self, status=200, connection='assets', **body):
        body.setdefault('sources', fixture_sources())
        res = self.client.post(f'/api/v1/connections/{connection}/import-spring-repository', headers=ADMIN, json=body)
        self.assertEqual(res.status_code, status, res.get_data(as_text=True))
        return res.get_json()

    def call(self, name, query, status=200):
        res = self.client.get(f'/q/{name}?{query}', headers=ADMIN)
        self.assertEqual(res.status_code, status, res.get_data(as_text=True))
        return res

    def test_imported_queries_save_and_serve(self):
        out = self.imported(names='camel')
        self.assertEqual([m for m in out['methods'] if m['problems']], [])
        self.assertEqual([n for n in out['notes'] if 'Not checked' in n], [])
        queries = queries_by_name(out)
        # typed from the columns (SQLite keeps no lengths: MySQL's and PostgreSQL's tests check max_length)
        self.assertEqual(queries['asset_findByAssetCode']['parameters']['assetCode'],
                         {'type': 'str', 'description': 'asset.asset_code (VARCHAR(40))'})
        self.assertEqual(queries['asset_codesFor']['parameters']['statuses'],
                         {'type': 'list', 'items': 'str', 'description': 'asset.status (VARCHAR(16))'})
        self.assertEqual(queries['asset_codesFor']['parameters']['ownerId'],
                         {'type': 'int', 'description': 'asset.owner_id (INTEGER)'})
        for query in out['queries']:
            res = self.client.post('/api/v1/queries', headers=ADMIN, json={**query, 'publish': True})
            self.assertEqual(res.status_code, 201, (query['name'], res.get_data(as_text=True)))

        def ids(name, query):
            return [row['id'] for row in self.call(name, query).get_json()]

        self.assertEqual(ids('asset_findByAssetCode', 'assetCode=A-0003'), [3])
        first = self.call('asset_findByOwnerIdAndIsDeleted', 'ownerId=2&isDeleted=false&page_size=3')
        self.assertEqual([r['id'] for r in first.get_json()], [1, 4, 7])
        self.assertEqual(list(first.get_json()[0])[:4], ['id', 'assetCode', 'name', 'serialNumber'])
        rest = self.call('asset_findByOwnerIdAndIsDeleted',
                         f"ownerId=2&isDeleted=false&page_size=3&cursor={first.headers['X-Next-Cursor']}")
        self.assertEqual([r['id'] for r in rest.get_json()], [13, 16, 19])  # 10 is deleted
        retired = [n for n in range(1, 31) if n % 4 == 0]
        self.assertEqual(ids('asset_findByStatusIn', 'statuses=RETIRED&page_size=100'), retired)
        self.call('asset_findByStatusIn', 'statuses=GONE', 400)
        self.assertEqual(ids('asset_findByPriceBetween', 'low=100&high=150'), list(range(10, 16)))
        self.call('asset_findByPriceBetween', 'low=ten&high=150', 400)
        self.assertEqual(ids('asset_findByCreatedAtAfterAndCreatedAtBefore',
                             'from=2026-01-05 00:00:00&to=2026-01-08 00:00:00'), [5, 6, 7])
        # the caller's % and _ are text, not wildcards
        self.assertEqual(ids('asset_findByNameContainingIgnoreCase', 'fragment=50%25'), [7])
        self.assertEqual(ids('asset_findByNameContainingIgnoreCase', 'fragment=E_X'), [8])
        self.assertEqual(ids('asset_findByNameContainingIgnoreCase', 'fragment=VALVE'), [7, 8, 9])
        self.assertEqual(ids('asset_findByAssetCodeStartingWith', 'prefix=A-001'), list(range(10, 20)))
        self.assertEqual(ids('asset_findByNameLike', 'pattern=Valve 50%25'), [7, 9])
        self.assertEqual(ids('asset_findByNameEndingWithAndStatusNotIn', 'suffix=_x&excluded=ACTIVE'), [8])
        self.assertEqual(ids('asset_findTop3ByOwnerIdOrderByCreatedAtDescIdAsc', 'ownerId=1'), [30, 27, 24])
        self.assertEqual(ids('asset_findFirstByOrderByCreatedAtDesc', ''), [30])
        self.assertEqual(self.call('asset_countByStatus', 'status=RETIRED').get_json(), [{'count': len(retired)}])
        self.assertEqual(self.call('asset_existsByAssetCodeIgnoreCase', 'assetCode=a-0001').get_json(),
                         [{'exists': 1}])
        self.assertEqual(list(self.call('asset_findSummariesByStatus', 'status=ACTIVE').get_json()[0]),
                         ['id', 'assetCode'])
        self.assertEqual(ids('asset_findDistinctByLocationCityAllIgnoreCase', 'city=BERLIN&page_size=3'), [3, 6, 9])
        recent = self.call('asset_findRecentForOwner', 'ownerId=1&since=2026-01-20 00:00:00').get_json()
        self.assertEqual([r['id'] for r in recent], [30, 27, 24, 21])
        self.assertEqual(self.call('asset_codesFor', 'statuses=RETIRED&statuses=ACTIVE&ownerId=3').get_json()[0],
                         {'id': 2, 'asset_code': 'A-0002'})
        self.assertEqual(ids('asset_pricedForOwner', 'ownerId=1&min=240'), [30, 27, 24])
        self.assertEqual(ids('asset_byStatusAndName', 'status=ACTIVE&name=Pump 1%25&page_size=100'),
                         PUMP_1_OR_NO_SERIAL)
        self.assertEqual(self.call('asset_countDeleted', '').get_json(), [{'count': 6}])

    def test_problems_against_a_database_that_lacks_what_the_entities_map(self):
        out = self.imported(connection='thin')
        problems = {m['method']: m['problems'] for m in out['methods'] if m['problems']}
        self.assertEqual(problems['findByAssetCode'], ['asset has no column location_city (Asset.location.city)'])
        self.assertEqual(problems['findByEmailAddress'], ['thin has no table customer (entity Customer)'])
        self.assertNotIn('codesFor', problems)  # its own columns are there
        self.assertIn('asset_findByAssetCode', [q['name'] for q in out['queries']])  # still made, to be fixed

    def test_unchecked_and_refused(self):
        out = self.imported(check=False, connection='thin')
        self.assertEqual([m for m in out['methods'] if m['problems']], [])
        self.assertIn('Not checked against thin', out['notes'][0])
        self.assertEqual(self.imported(400, sources=[])['code'], 'invalid_body')
        self.assertEqual(self.imported(400, check='yes')['code'], 'invalid_body')
        self.assertEqual(self.imported(400, names=3)['code'], 'invalid_body')
        self.assertEqual(self.imported(400, schema='main')['code'], 'invalid_body')
        self.assertEqual(self.imported(400, extra=1)['code'], 'unknown_field')
        for deep in ('interface R extends JpaRepository<' + 'List<' * 5000 + 'X' + '>' * 5000 + ', Long> {}',
                     'interface R extends JpaRepository<A, Long> { @Query("select a from A a where ' + '(' * 5000
                     + 'a.x = 1' + ')' * 5000 + '") List<A> f(); } @Entity class A { @Id Long id; int x; }'):
            self.assertEqual(self.imported(400, sources=[{'name': 'R.java', 'text': deep}])['code'], 'invalid_body')
        self.assertEqual(self.imported(404, connection='nope')['code'], 'connection_not_found')
        with mock.patch.object(springimport.querygen, 'DIALECTS', ('postgres',)):
            self.assertEqual(self.imported(400)['code'], 'unsupported_operation')

    def test_the_cli_writes_a_file_config_apply_takes(self):
        from queryapigate import cli
        path = os.path.join(self.tmp.name, 'imported.yaml')
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(['import-spring-repository', 'assets', FIXTURES, '--names', 'camel', '--collection',
                             'assets', '--out', path, '--home', self.tmp.name])
        self.assertEqual(code, 0, err.getvalue())
        self.assertIn('Skipped AssetRepository.live: a default method', err.getvalue())
        self.assertIn('28 queries from 42 method(s) of 3 repositories: 14 skipped, 0 with problems.', err.getvalue())
        with open(path) as f:
            text = f.read()
        self.assertTrue(text.startswith('# Imported from the Spring Data repositories in '))
        self.assertIn('# AssetRepository.findByAssetCode: asset_findByAssetCode\n', text)
        self.assertIn('# AssetRepository.taggedWith: skipped - its JPQL has a join', text)
        doc = configcode.load(text)
        self.assertEqual(len(doc['queries']), 28)
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(cli.main(['config', 'apply', path]), 0)
        res = self.call('asset_findRecentForOwner', 'ownerId=1&since=2026-01-28 00:00:00')
        self.assertEqual([row['id'] for row in res.get_json()], [30])
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(cli.main(['import-spring-repository', 'assets', os.path.join(self.tmp.name, 'none'),
                                       '--home', self.tmp.name]), 1)
        self.assertIn('no such file or folder', err.getvalue())


class ExperimentalTests(unittest.TestCase):
    def test_registered_and_its_route_flagged(self):
        feature = experimental.FEATURES['spring_import']
        self.assertIn('new in 0.57', feature['why'])
        self.assertIn(('post', '/api/v1/connections/{name}/import-spring-repository'), experimental.OPERATIONS)


def _real_database(env, url=None):
    """A connection's fields from QUERYAPIGATE_IT_<DB> (JSON, as tests/test_integration.py takes them), or from a
    postgres:// URL."""
    if os.environ.get(env):
        return json.loads(os.environ[env])
    if url:
        parts = urlsplit(url)
        return {'host': parts.hostname, 'port': parts.port or 5432, 'user': parts.username,
                'password': parts.password or '', 'database': parts.path.lstrip('/')}
    return None


class _RealDatabase:
    """The fixtures imported and checked against a real server's tables - made by setUpClass - then every imported
    query saved and published, and the ones each keyword made called."""
    db = ''
    fields: dict = {}
    TABLES = ('asset', 'owner', 'tag', 'customer')

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        write_connections({'real': {'db': self.db, 'active': True, **self.fields}})
        self.client = create_app().test_client()
        self.addCleanup(history.flush)

    def imported(self, **body):
        res = self.client.post('/api/v1/connections/real/import-spring-repository', headers=ADMIN,
                               json={'sources': fixture_sources(), **body})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        out = res.get_json()
        self.assertEqual([m for m in out['methods'] if m['problems']], [])
        self.assertEqual([n for n in out['notes'] if 'Not checked' in n], [])
        return out

    def ids(self, name, query):
        res = self.client.get(f'/q/{name}?{query}', headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        return [row['id'] for row in res.get_json()]

    def saved_and_served(self, queries):
        for query in queries:
            res = self.client.post('/api/v1/queries', headers=ADMIN, json={**query, 'publish': True})
            self.assertEqual(res.status_code, 201, (query['name'], res.get_data(as_text=True)))
        ids = self.ids
        self.assertEqual(ids('asset_findByNameContainingIgnoreCase', 'fragment=50%25'), [7])
        self.assertEqual(ids('asset_findByNameContainingIgnoreCase', 'fragment=E_X'), [8])
        self.assertEqual(ids('asset_findByAssetCodeStartingWith', 'prefix=A-001'), list(range(10, 20)))
        self.assertEqual(ids('asset_findByOwnerIdAndIsDeleted', 'ownerId=2&isDeleted=false&page_size=3'), [1, 4, 7])
        self.assertEqual(ids('asset_findByStatusIn', 'statuses=RETIRED&page_size=100'),
                         [n for n in range(1, 31) if n % 4 == 0])
        self.assertEqual(ids('asset_findByPriceBetween', 'low=100&high=150'), list(range(10, 16)))
        self.assertEqual(ids('asset_findByCreatedAtAfterAndCreatedAtBefore',
                             'from=2026-01-05 00:00:00&to=2026-01-08 00:00:00'), [5, 6, 7])
        self.assertEqual(ids('asset_findTop3ByOwnerIdOrderByCreatedAtDescIdAsc', 'ownerId=1'), [30, 27, 24])
        self.assertEqual(ids('asset_findDistinctByLocationCityAllIgnoreCase', 'city=berlin&page_size=3'), [3, 6, 9])
        self.assertEqual(ids('asset_findByIsDeletedFalseAndStatusNot', 'status=ACTIVE&page_size=100'),
                         [n for n in range(1, 31) if n % 4 == 0 and n % 5])
        self.assertEqual(ids('asset_pricedForOwner', 'ownerId=1&min=240'), [30, 27, 24])
        self.assertEqual(ids('asset_byStatusAndName', 'status=ACTIVE&name=Pump 1%25&page_size=100'),
                         PUMP_1_OR_NO_SERIAL)
        self.assertEqual(ids('customer_findByExternalRefIn', 'refs=00000000-0000-0000-0000-000000000001'), [1])
        res = self.client.get('/q/asset_existsByAssetCodeIgnoreCase?assetCode=a-0001', headers=ADMIN)
        self.assertIn(res.get_json()[0]['exists'], (1, True))
        res = self.client.get('/q/asset_countByStatus?status=RETIRED', headers=ADMIN)
        self.assertEqual(res.get_json(), [{'count': 7}])


@unittest.skipUnless(_real_database('QUERYAPIGATE_IT_MYSQL'), 'QUERYAPIGATE_IT_MYSQL not set')
class MysqlTests(_RealDatabase, unittest.TestCase):
    """MySQL as Hibernate leaves it: BIT(1) booleans, an ENUM column, an unsigned key."""
    db = 'mysql'

    @classmethod
    def connect(cls):
        import mysql.connector
        return mysql.connector.connect(autocommit=True, **{k: v for k, v in cls.fields.items()
                                                           if k in ('host', 'port', 'user', 'password', 'database')})

    @classmethod
    def setUpClass(cls):
        cls.fields = _real_database('QUERYAPIGATE_IT_MYSQL')
        conn = cls.connect()
        cursor = conn.cursor()
        for table in cls.TABLES:
            cursor.execute(f'DROP TABLE IF EXISTS {table}')
        cursor.execute('CREATE TABLE owner (id BIGINT PRIMARY KEY, name VARCHAR(80))')
        cursor.execute("CREATE TABLE asset (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, "
                       "asset_code VARCHAR(40) NOT NULL UNIQUE, name VARCHAR(80), serial_no VARCHAR(32), "
                       "owner_id BIGINT, status ENUM('ACTIVE', 'RETIRED'), is_deleted BIT(1) NOT NULL DEFAULT b'0', "
                       'created_at DATETIME(6), price DECIMAL(10, 2), location_city VARCHAR(40), '
                       'country_code CHAR(2), KEY idx_owner_deleted (owner_id, is_deleted))')
        cursor.execute('CREATE TABLE tag (id BIGINT PRIMARY KEY, label VARCHAR(40), asset_id BIGINT)')
        cursor.execute('CREATE TABLE customer (id BIGINT PRIMARY KEY, created_at DATETIME(6), '
                       'email_address VARCHAR(120), external_ref CHAR(36), version INT)')
        cursor.executemany('INSERT INTO asset VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)', asset_rows())
        cursor.execute("INSERT INTO customer VALUES (1, NOW(), 'a@b.c', '00000000-0000-0000-0000-000000000001', 0)")
        conn.close()

    @classmethod
    def tearDownClass(cls):
        conn = cls.connect()
        cursor = conn.cursor()
        for table in cls.TABLES:
            cursor.execute(f'DROP TABLE IF EXISTS {table}')
        conn.close()

    def test_imported_checked_saved_and_served(self):
        out = self.imported()
        queries = queries_by_name(out)
        found = queries['asset_findByOwnerIdAndIsDeleted']
        self.assertEqual(found['parameters']['isDeleted']['type'], 'bool')
        self.assertEqual(found['columns'], {'is_deleted': 'is_deleted BIT(1): a boolean, served as 1 or 0'})
        self.assertEqual(found['parameters']['ownerId']['type'], 'int')
        # the ENUM's values and the VARCHAR's length come from the columns, not the Java
        self.assertEqual(queries['asset_countByStatus']['parameters']['status']['enum'], ['ACTIVE', 'RETIRED'])
        self.assertEqual(queries['asset_findByAssetCode']['parameters']['assetCode']['max_length'], 40)
        self.assertEqual(queries['asset_codesFor']['parameters']['ownerId']['description'], 'asset.owner_id (bigint)')
        self.saved_and_served(out['queries'])
        self.assertEqual(self.ids('asset_findRecentForOwner', 'ownerId=1&since=2026-01-20 00:00:00'), [30, 27, 24, 21])


@unittest.skipUnless(_real_database('QUERYAPIGATE_IT_POSTGRES', TEST_DATABASE_URL), 'QUERYAPIGATE_IT_POSTGRES not set')
class PostgresTests(_RealDatabase, unittest.TestCase):
    """PostgreSQL, the tables in a schema of their own: a boolean, a uuid, a timestamptz."""
    db = 'postgres'
    SCHEMA = 'qag_spring'

    @classmethod
    def run_sql(cls, sql, rows=None):
        import psycopg2
        conn = psycopg2.connect(**{('dbname' if k == 'database' else k): v for k, v in cls.fields.items()
                                   if k in ('host', 'port', 'user', 'password', 'database')})
        conn.autocommit = True
        with conn.cursor() as cursor:
            if rows is None:
                cursor.execute(sql)
            else:
                cursor.executemany(sql, rows)
        conn.close()

    @classmethod
    def setUpClass(cls):
        cls.fields = _real_database('QUERYAPIGATE_IT_POSTGRES', TEST_DATABASE_URL)
        schema = cls.SCHEMA
        cls.run_sql(f'''
            DROP SCHEMA IF EXISTS {schema} CASCADE; CREATE SCHEMA {schema};
            CREATE TABLE {schema}.owner (id bigint PRIMARY KEY, name varchar(80));
            CREATE TABLE {schema}.asset (id bigserial PRIMARY KEY, asset_code varchar(40) NOT NULL UNIQUE,
                name varchar(80), serial_no varchar(32), owner_id bigint, status varchar(16),
                is_deleted boolean NOT NULL DEFAULT false, created_at timestamp, price numeric(10, 2),
                location_city varchar(40), country_code char(2));
            CREATE TABLE {schema}.tag (id bigint PRIMARY KEY, label varchar(40), asset_id bigint);
            CREATE TABLE {schema}.customer (id bigint PRIMARY KEY, created_at timestamptz, email_address varchar(120),
                external_ref uuid, version int);
            INSERT INTO {schema}.customer VALUES (1, now(), 'a@b.c', '00000000-0000-0000-0000-000000000001', 0)''')
        cls.run_sql(f'INSERT INTO {schema}.asset VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)',
                    [row[:6] + (bool(row[6]),) + row[7:] for row in asset_rows()])

    @classmethod
    def tearDownClass(cls):
        cls.run_sql(f'DROP SCHEMA {cls.SCHEMA} CASCADE')

    def test_imported_checked_saved_and_served(self):
        out = self.imported(schema=self.SCHEMA)
        queries = queries_by_name(out)
        self.assertIn(f'FROM "{self.SCHEMA}"."asset"', queries['asset_findByAssetCode']['sql'])
        refs = queries['customer_findByExternalRefIn']['parameters']['refs']
        self.assertEqual((refs['type'], refs['items']), ('list', 'str'))
        self.assertEqual(refs['description'], f'{self.SCHEMA}.customer.external_ref (uuid)')
        self.assertEqual(refs['example'], ['00000000-0000-0000-0000-000000000000'])  # what a plan check binds
        self.assertEqual(queries['asset_findByOwnerIdAndIsDeleted']['parameters']['isDeleted']['type'], 'bool')
        # the native queries name no schema - checked against the one given, they'd run on the connection's own
        self.assertIn('FROM asset a', queries['asset_findRecentForOwner']['sql'])
        self.saved_and_served(q for q in out['queries'] if q['name'] not in ('asset_findRecentForOwner',
                                                                            'asset_codesFor'))


if __name__ == '__main__':
    unittest.main()
