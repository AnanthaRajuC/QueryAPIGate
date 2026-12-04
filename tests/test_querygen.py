"""A table's read queries, generated (experimental, production-test gap 8): POST
/api/v1/connections/<name>/generate-queries and `queryapigate generate-queries` make each table's list (named columns,
a cursor on its primary key) and a lookup by each index (typed parameters), as a configuration file's queries -
nothing saved. Tested on SQLite end to end, on MySQL's catalogue rows, and with QUERYAPIGATE_TEST_DATABASE_URL on a
real PostgreSQL."""
import contextlib
import io
import os
import sqlite3
import tempfile
import unittest
from unittest import mock
from urllib.parse import urlsplit

from queryapigate import configcode, create_app, history, querygen
from tests import TEST_DATABASE_URL
from tests.helpers import write_connections

ADMIN = {'X-API-Key': 'admin-key'}


def column(name, type_, base=None, nullable=True, length=None, enum=None):
    return {'name': name, 'type': type_, 'base': (base or type_).lower(), 'nullable': nullable, 'length': length,
            'enum': enum}


class RuleTests(unittest.TestCase):
    def test_camel_case(self):
        for name, expected in (('created_at', 'createdAt'), ('id', 'id'), ('createdAt', 'createdAt'),
                               ('USER_ID', 'userId'), ('_private_x', 'privateX'), ('a__b', 'aB')):
            self.assertEqual(querygen.camel(name), expected, name)

    def test_mysql_enum_values(self):
        self.assertEqual(querygen._mysql_enum("enum('open','it''s gone','a,b')"), ['open', "it's gone", 'a,b'])

    def test_each_type_gets_its_rule(self):
        rule = querygen.parameter_rule
        self.assertEqual(rule(column('a', 'bit(1)', 'bit'), 'mysql'), {'type': 'bool'})
        self.assertEqual(rule(column('a', 'tinyint(1)', 'tinyint'), 'mysql'), {'type': 'bool'})
        self.assertEqual(rule(column('a', 'bit(8)', 'bit'), 'mysql'), None)
        self.assertEqual(rule(column('a', 'bigint unsigned', 'bigint'), 'mysql'), {'type': 'int', 'min': 0})
        self.assertEqual(rule(column('a', 'integer', 'int4'), 'postgres'), {'type': 'int'})
        self.assertEqual(rule(column('a', 'boolean', 'bool'), 'postgres'), {'type': 'bool'})
        self.assertEqual(rule(column('a', 'double precision', 'float8'), 'postgres'), {'type': 'float'})
        self.assertEqual(rule(column('a', 'character varying(40)', 'varchar', length=40), 'postgres'),
                         {'type': 'str', 'max_length': 40})
        self.assertEqual(rule(column('a', 'status', 'status', enum=['x', 'y']), 'postgres'),
                         {'type': 'str', 'enum': ['x', 'y']})
        for type_, base, example in (('numeric(12,2)', 'numeric', '0'), ('uuid', 'uuid', None),
                                     ('date', 'date', '2026-01-01'),
                                     ('timestamp with time zone', 'timestamptz', '2026-01-01T00:00:00Z'),
                                     ('datetime(6)', 'datetime', '2026-01-01 00:00:00')):
            made = rule(column('a', type_, base), 'mysql' if base == 'datetime' else 'postgres')
            self.assertEqual(made['type'], 'str')
            self.assertRegex(made['example'], '^' + made['pattern'] + '$')
            if example:
                self.assertEqual(made['example'], example)
        for type_, base in (('jsonb', 'jsonb'), ('bytea', 'bytea'), ('integer[]', '_int4'), ('json', 'json')):
            self.assertIsNone(rule(column('a', type_, base), 'postgres'), type_)
        self.assertEqual(rule(column('a', 'VARCHAR(80)', length=None), 'sqlite'), {'type': 'str'})
        self.assertEqual(rule(column('a', 'BIGINT'), 'sqlite'), {'type': 'int'})
        self.assertEqual(rule(column('a', ''), 'sqlite'), {'type': 'str'})
        self.assertIsNone(rule(column('a', 'BLOB'), 'sqlite'))


class MysqlTests(unittest.TestCase):
    """information_schema rows as MySQL 8.4 gave them for a JPA entity's table."""
    COLUMNS = [
        ('id', 'bigint unsigned', 'bigint', 0, None, 'shop'),
        ('asset_code', 'varchar(40)', 'varchar', 0, 40, 'shop'),
        ('owner_id', 'int', 'int', 1, None, 'shop'),
        ('is_deleted', 'bit(1)', 'bit', 0, None, 'shop'),
        ('kind', "enum('a','b')", 'enum', 0, None, 'shop'),
        ('details', 'json', 'json', 1, None, 'shop'),
    ]
    INDEXES = [
        ('PRIMARY', 1, 1, 1, 'id'),
        ('idx_owner', 0, 0, 1, 'owner_id'), ('idx_owner', 0, 0, 2, 'is_deleted'),
        ('uk_code', 0, 1, 1, 'asset_code'),
        ('idx_fn', 0, 0, 1, None),
        ('idx_details', 0, 0, 1, 'details'),
    ]

    def generate(self, names='camel', schema=None):
        def rows(sql, connection_name, values):
            self.assertEqual(values, {'table': 'asset', 'schema': schema or ''})
            return self.COLUMNS if 'information_schema.columns' in sql else self.INDEXES
        with mock.patch.object(querygen, '_rows', side_effect=rows), \
                mock.patch.object(querygen.store, 'get_connection', return_value={'db': 'mysql'}):
            return querygen.generate('assets', ['asset'], names, 'assets', schema)

    def test_the_list_and_a_lookup_by_each_index(self):
        out = self.generate()
        queries = {q['name']: q for q in out['queries']}
        self.assertEqual(list(queries), ['asset_list', 'asset_by_id', 'asset_by_asset_code',
                                         'asset_by_owner_id_and_is_deleted'])
        select = ('SELECT `id`, `asset_code` AS `assetCode`, `owner_id` AS `ownerId`, `is_deleted` AS `isDeleted`, '
                  '`kind`, `details` FROM `asset`')
        self.assertEqual(queries['asset_list'], {
            'name': 'asset_list', 'connection_name': 'assets', 'description': 'Every row of asset, a page at a time',
            'sql': select, 'keyset': ['"id"'], 'collection': 'assets',
            'columns': {'isDeleted': 'is_deleted BIT(1): a boolean, served as 1 or 0'}})
        lookup = queries['asset_by_owner_id_and_is_deleted']
        self.assertEqual(lookup['sql'], select + ' WHERE `owner_id` = :ownerId AND `is_deleted` = :isDeleted')
        self.assertEqual(lookup['parameters'], {
            'ownerId': {'type': 'int', 'description': 'asset.owner_id (int)'},
            'isDeleted': {'type': 'bool', 'description': 'asset.is_deleted (bit(1))'}})
        self.assertEqual(lookup['keyset'], ['"id"'])
        one = queries['asset_by_asset_code']
        self.assertNotIn('keyset', one)  # unique and never null: one row
        self.assertEqual(one['parameters']['assetCode']['max_length'], 40)
        self.assertNotIn('keyset', queries['asset_by_id'])
        self.assertEqual(out['notes'], ["asset: no lookup by details (index idx_details) - details can't be a "
                                        'parameter (json)'])

    def test_column_names_kept_and_a_schema_named(self):
        out = self.generate(names='column', schema='shop')
        listed = out['queries'][0]
        self.assertTrue(listed['sql'].startswith('SELECT `id`, `asset_code`, '))
        self.assertTrue(listed['sql'].endswith(' FROM `shop`.`asset`'))
        self.assertEqual(list(out['queries'][3]['parameters']), ['owner_id', 'is_deleted'])


class EndpointTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        data = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(data)
        conn.executescript('''
            CREATE TABLE film (film_id INTEGER PRIMARY KEY, title VARCHAR(80) NOT NULL UNIQUE, release_year INT,
                               rating TEXT, price NUMERIC, cover BLOB);
            CREATE INDEX film_year ON film (release_year, rating);
            CREATE INDEX film_lower ON film (lower(title));
            CREATE INDEX film_cheap ON film (price) WHERE price < 1;
            CREATE INDEX film_cover ON film (cover);
            CREATE TABLE film_tag (film_id INT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (film_id, tag)) WITHOUT ROWID;
            CREATE TABLE loose (a TEXT, b TEXT);
        ''')
        conn.executemany('INSERT INTO film (title, release_year, rating) VALUES (?, ?, ?)',
                         [(f'Film {n}', 2000 + n % 3, 'PG' if n % 2 else 'R') for n in range(1, 26)])
        conn.commit()
        conn.close()
        write_connections({'films': {'db': 'sqlite', 'database': data, 'active': True}})
        self.client = create_app().test_client()
        self.addCleanup(history.flush)

    def generate(self, status=200, **body):
        res = self.client.post('/api/v1/connections/films/generate-queries', headers=ADMIN, json=body)
        self.assertEqual(res.status_code, status, res.get_data(as_text=True))
        return res.get_json()

    def test_generated_queries_save_and_serve(self):
        out = self.generate(tables=['film', 'film_tag', 'loose'], names='camel', prefix='app_')
        self.assertEqual([q['name'] for q in out['queries']], [
            'app_film_list', 'app_film_by_film_id', 'app_film_by_title', 'app_film_by_release_year_and_rating',
            'app_film_tag_list', 'app_film_tag_by_film_id_and_tag', 'app_loose_list'])
        self.assertEqual(out['notes'], [
            "film: no lookup by cover (index film_cover) - cover can't be a parameter (BLOB)",
            'loose: no primary key or unique index without nulls - its list pages by offset, in no fixed order'])
        for query in out['queries']:
            res = self.client.post('/api/v1/queries', headers=ADMIN, json={**query, 'publish': True})
            self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        res = self.client.get('/q/app_film_list?page_size=10', headers=ADMIN)
        self.assertEqual(res.status_code, 200)
        first = res.get_json()
        self.assertEqual(list(first[0]), ['filmId', 'title', 'releaseYear', 'rating', 'price', 'cover'])
        res = self.client.get(f"/q/app_film_list?page_size=10&cursor={res.headers['X-Next-Cursor']}", headers=ADMIN)
        self.assertEqual([row['filmId'] for row in res.get_json()], list(range(11, 21)))
        res = self.client.get('/q/app_film_by_release_year_and_rating?releaseYear=2001&rating=PG', headers=ADMIN)
        self.assertEqual({(row['releaseYear'], row['rating']) for row in res.get_json()}, {(2001, 'PG')})
        res = self.client.get('/q/app_film_by_film_id?filmId=x', headers=ADMIN)
        self.assertEqual(res.status_code, 400)
        res = self.client.get('/q/app_film_tag_list', headers=ADMIN)
        self.assertEqual(res.status_code, 200)

    def test_what_is_refused(self):
        self.assertEqual(self.generate(404, tables=['nope'])['code'], 'table_not_found')
        for body in ({'tables': []}, {'tables': 'film'}, {'tables': ['film'], 'names': 'pascal'},
                     {'tables': ['film'], 'schema': 'main'}, {'tables': ['film'], 'prefix': 3},
                     {'tables': ['film'], 'collection': 'Films'}, {'tables': ['film'], 'prefix': 'a/'}):
            with self.subTest(body=body):
                self.assertIn(self.generate(400, **body)['code'], ('invalid_body', 'invalid_name'))
        self.assertEqual(self.generate(400, tables=['film'], extra=1)['code'], 'unknown_field')
        with mock.patch.object(querygen, 'DIALECTS', ('postgres',)):
            self.assertEqual(self.generate(400, tables=['film'])['code'], 'unsupported_operation')

    def test_the_cli_writes_a_file_config_apply_takes(self):
        from queryapigate import cli
        path = os.path.join(self.tmp.name, 'generated.yaml')
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(['generate-queries', 'films', 'film', '--collection', 'films', '--out', path,
                             '--home', self.tmp.name])
        self.assertEqual(code, 0, err.getvalue())
        self.assertIn('4 queries from 1 table(s).', err.getvalue())
        self.assertIn("Note: film: no lookup by cover", err.getvalue())
        with open(path) as f:
            text = f.read()
        self.assertTrue(text.startswith('# Generated from film on films'))
        self.assertNotIn('&id', text)  # no YAML anchors: each query its own keyset
        doc = configcode.load(text)
        self.assertEqual([q['name'] for q in doc['queries']],
                         ['film_list', 'film_by_film_id', 'film_by_title', 'film_by_release_year_and_rating'])
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(cli.main(['config', 'apply', path]), 0)
        res = self.client.get('/q/film_by_title?title=Film%203', headers=ADMIN)
        self.assertEqual([row['film_id'] for row in res.get_json()], [3])
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(cli.main(['generate-queries', 'films', 'nope', '--home', self.tmp.name]), 1)
        self.assertIn('No table nope', err.getvalue())


@unittest.skipUnless(TEST_DATABASE_URL, 'set QUERYAPIGATE_TEST_DATABASE_URL to run')
class PostgresTests(unittest.TestCase):
    """End to end on a real PostgreSQL: a table with a uuid, an enum, a timestamptz and a jsonb column, in a schema of
    its own; every generated query saved, served and plan-checked clean."""
    SCHEMA = 'qag_generate'

    @classmethod
    def setUpClass(cls):
        import psycopg2
        cls.raw = psycopg2.connect(TEST_DATABASE_URL)
        cls.raw.autocommit = True
        with cls.raw.cursor() as cursor:
            cursor.execute(f'''
                DROP SCHEMA IF EXISTS {cls.SCHEMA} CASCADE; CREATE SCHEMA {cls.SCHEMA};
                CREATE TYPE {cls.SCHEMA}.state AS ENUM ('open', 'paid');
                CREATE TABLE {cls.SCHEMA}.orders (id bigserial PRIMARY KEY, order_ref uuid NOT NULL UNIQUE,
                    customer_id int NOT NULL, state {cls.SCHEMA}.state NOT NULL, created_at timestamptz NOT NULL,
                    total numeric(10, 2), meta jsonb);
                CREATE INDEX ON {cls.SCHEMA}.orders (customer_id, state);
                CREATE INDEX ON {cls.SCHEMA}.orders USING gin (meta);
                INSERT INTO {cls.SCHEMA}.orders (order_ref, customer_id, state, created_at, total)
                SELECT md5(n::text)::uuid, n % 4, (ARRAY['open', 'paid'])[1 + n % 2]::{cls.SCHEMA}.state,
                       TIMESTAMPTZ '2026-01-01 00:00:00+00' + n * INTERVAL '1 day', n FROM generate_series(1, 30) n;
                ANALYZE {cls.SCHEMA}.orders''')

    @classmethod
    def tearDownClass(cls):
        with cls.raw.cursor() as cursor:
            cursor.execute(f'DROP SCHEMA {cls.SCHEMA} CASCADE')
        cls.raw.close()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        url = urlsplit(TEST_DATABASE_URL)
        write_connections({'pg': {'db': 'postgres', 'host': url.hostname, 'port': url.port or 5432,
                                  'user': url.username, 'password': url.password or '',
                                  'database': url.path.lstrip('/'), 'active': True}})
        self.client = create_app().test_client()
        self.addCleanup(history.flush)

    def test_generated_saved_served_and_plan_checked(self):
        res = self.client.post('/api/v1/connections/pg/generate-queries', headers=ADMIN,
                               json={'tables': ['orders'], 'schema': self.SCHEMA, 'names': 'camel'})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        out = res.get_json()
        queries = {q['name']: q for q in out['queries']}
        self.assertEqual(list(queries), ['orders_list', 'orders_by_id', 'orders_by_order_ref',
                                         'orders_by_customer_id_and_state'])
        self.assertIn(f'FROM "{self.SCHEMA}"."orders"', queries['orders_list']['sql'])
        self.assertEqual(queries['orders_by_customer_id_and_state']['parameters']['state']['enum'], ['open', 'paid'])
        self.assertEqual(len(out['notes']), 1)  # the jsonb index
        for query in out['queries']:
            res = self.client.post('/api/v1/queries', headers=ADMIN, json={**query, 'publish': True})
            self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
            plan = self.client.post(f"/api/v1/queries/{query['name']}/versions/1/plan", headers=ADMIN).get_json()
            self.assertEqual((plan['error'], plan['findings']), (None, []), query['name'])
        rows = self.client.get('/q/orders_by_customer_id_and_state?customerId=1&state=paid', headers=ADMIN).get_json()
        self.assertEqual({(row['customerId'], row['state']) for row in rows}, {(1, 'paid')})
        self.assertEqual(list(rows[0]), ['id', 'orderRef', 'customerId', 'state', 'createdAt', 'total', 'meta'])
        res = self.client.get('/q/orders_by_order_ref?orderRef=not-a-uuid', headers=ADMIN)
        self.assertEqual(res.status_code, 400)
        ref = rows[0]['orderRef']
        self.assertEqual([r['orderRef'] for r in self.client.get(f'/q/orders_by_order_ref?orderRef={ref}',
                                                                  headers=ADMIN).get_json()], [ref])
        listed = self.client.get('/q/orders_list?page_size=20', headers=ADMIN)
        rest = self.client.get(f"/q/orders_list?page_size=20&cursor={listed.headers['X-Next-Cursor']}", headers=ADMIN)
        self.assertEqual(len(listed.get_json()) + len(rest.get_json()), 30)


if __name__ == '__main__':
    unittest.main()
