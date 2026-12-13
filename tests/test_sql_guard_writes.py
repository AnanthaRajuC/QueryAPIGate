"""Writes hidden behind a read-only first keyword (sqltools.write_operations): a writable CTE, the statement
EXPLAIN ANALYZE runs, SELECT ... INTO. PostgreSQL, MySQL, ClickHouse and SQLite refuse these in their own read-only
sessions; DuckDB, H2 and JDBC connections are opened read-write, so the guard is their only lock - and before this,
`EXPLAIN ANALYZE DELETE FROM t` emptied a DuckDB table with writes switched off."""
import os
import tempfile
import unittest
from unittest import mock
from urllib.parse import urlsplit

import duckdb

from queryapigate import create_app, history, sqltools
from tests import TEST_DATABASE_URL
from tests.helpers import create_key, secret_of, write_connections

ADMIN = {'X-API-Key': 'admin-key'}


class RuleTests(unittest.TestCase):
    def test_hidden_writes_are_found(self):
        cases = {
            'WITH x AS (SELECT 2 AS n) INSERT INTO t SELECT n FROM x': {'insert'},
            'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d': {'delete'},
            'with u as (update t set n = 1 returning n) select * from u': {'update'},
            'WITH s AS (SELECT 1) MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE': {'merge', 'delete'},
            'EXPLAIN ANALYZE DELETE FROM t': {'delete'},
            'EXPLAIN (ANALYZE, BUFFERS) INSERT INTO t VALUES (1)': {'insert'},
            'explain analyze verbose update t set n = 2': {'update'},
            'EXPLAIN ANALYZE WITH d AS (DELETE FROM t RETURNING *) SELECT 1': {'delete'},
            'SELECT * INTO new_table FROM t': {'select into'},
            "SELECT n FROM t INTO OUTFILE '/tmp/x'": {'select into'},
            'DELETE FROM t': {'delete'},
            'EXPLAIN DROP TABLE t': {'drop'},
        }
        for sql, expected in cases.items():
            with self.subTest(sql=sql):
                self.assertEqual(sqltools.write_operations(sql, 'postgres'), expected)
                self.assertFalse(sqltools.is_read_only(sql, 'postgres'))

    def test_reads_stay_reads(self):
        for sql, dialect in (
                ('SELECT * FROM t', 'postgres'),
                ("SELECT * FROM t WHERE action = 'delete' OR note = 'insert into x'", 'postgres'),
                ('SELECT "update", "delete" FROM t', 'postgres'),
                ('SELECT `insert` FROM t', 'mysql'),
                ('SELECT updated_at, deleted, insert_count FROM t', 'postgres'),
                ('SELECT * FROM t -- delete everything\nWHERE n = 1', 'postgres'),
                ('SELECT * FROM t /* update */', 'postgres'),
                ('SELECT * FROM t FOR UPDATE', 'postgres'),
                ('SELECT * FROM t FOR NO KEY UPDATE SKIP LOCKED', 'postgres'),
                ("SELECT replace(name, 'a', 'b') FROM t", 'postgres'),
                ("SELECT * FROM merge('db', '^t')", 'clickhouse'),
                ('WITH x AS (SELECT 1 AS n) SELECT n FROM x', 'duckdb'),
                ('EXPLAIN SELECT * FROM t', 'postgres'),
                ('EXPLAIN ANALYZE SELECT * FROM t', 'duckdb'),
                ('EXPLAIN QUERY PLAN SELECT * FROM t', 'sqlite'),
                ('EXPLAIN FORMAT=JSON SELECT * FROM t', 'mysql'),
                ('EXPLAIN PIPELINE SELECT 1', 'clickhouse'),
                ('EXPLAIN customers', 'mysql'),
                ('SHOW TABLES', 'mysql'),
                ('DESCRIBE t', 'duckdb'),
                ('VALUES (1), (2)', 'postgres')):
            with self.subTest(sql=sql):
                self.assertEqual(sqltools.write_operations(sql, dialect), set())

    def test_explain_inside_explain_is_refused_not_recursed_into(self):
        # Found by fuzzing (fuzz/fuzz_sql_guard.py): each EXPLAIN was one more level of recursion, re-scanning the
        # whole text - a few thousand in one statement raised RecursionError (a 500) after quadratic work. No database
        # runs EXPLAIN EXPLAIN, so it's refused as a write, failing closed, and nothing deeper is looked at.
        import time
        started = time.monotonic()
        for sql in ('EXPLAIN EXPLAIN SELECT 1', 'explain ' * 5000 + 'SELECT 1', 'EXPLAIN ANALYZE EXPLAIN SELECT 1'):
            with self.subTest(sql=sql[:40]):
                self.assertEqual(sqltools.write_operations(sql, 'postgres'), {'explain'})
                with self.assertRaises(Exception) as caught:
                    sqltools.validate_sql(sql, 'postgres', allow_writes=False)
                self.assertEqual(caught.exception.code, 'read_only')
        self.assertLess(time.monotonic() - started, 2)
        self.assertEqual(sqltools.write_operations('EXPLAIN SELECT 1', 'postgres'), set())  # one level still reads

    def test_allowed_write_ops_cover_hidden_writes_too(self):
        sql = 'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d'
        with self.assertRaises(Exception) as caught:
            sqltools.validate_sql(sql, 'postgres', allow_writes=True, allowed_write_ops=['insert'])
        self.assertEqual(caught.exception.code, 'write_op_not_allowed')
        sqltools.validate_sql(sql, 'postgres', allow_writes=True, allowed_write_ops=['delete'])


    def test_a_with_that_writes_is_never_paged(self):
        # a LIMIT after its INSERT is a syntax error, or - after INSERT ... SELECT - a cap on the rows written
        for sql in ('WITH p AS (INSERT INTO person (name) VALUES (:name) RETURNING id) '
                    'INSERT INTO contact (person_id, value) SELECT id, :value FROM p RETURNING id',
                    'WITH src AS (SELECT n FROM staging) INSERT INTO t SELECT n FROM src',
                    'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d',
                    'with u as (update t set n = 1 returning n) select count(*) from u'):
            for dialect in ('postgres', 'sqlite', 'duckdb', None):
                with self.subTest(sql=sql[:40], dialect=dialect):
                    self.assertFalse(sqltools.is_paginated(sql, dialect))
        # reads are paged as before - a write keyword in a literal or a name doesn't count
        for sql in ('SELECT * FROM t', 'WITH x AS (SELECT 1 AS n) SELECT * FROM x',
                    "WITH x AS (SELECT 'insert into t' AS note) SELECT * FROM x",
                    'with "update" as (select 1) select 1'):
            with self.subTest(sql=sql):
                self.assertTrue(sqltools.is_paginated(sql, 'postgres'))


class DuckDbTests(unittest.TestCase):
    """End to end on a DuckDB file - the engine that ran these."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        path = os.path.join(self.tmp.name, 'data.duckdb')
        conn = duckdb.connect(path)
        conn.execute('CREATE TABLE t (n INTEGER)')
        conn.execute('INSERT INTO t VALUES (1), (2)')
        conn.close()
        write_connections({'duck': {'db': 'duckdb', 'database': path, 'active': True}})
        self.client = create_app().test_client()

    def run_sql(self, sql, headers=ADMIN):
        return self.client.post('/execute_sql', headers=headers, json={'sql': sql, 'connection_name': 'duck'})

    def count(self):
        return self.run_sql('SELECT COUNT(*) AS n FROM t').get_json()[0]['n']

    def test_nothing_hidden_gets_through_with_writes_off(self):
        for sql in ('EXPLAIN ANALYZE DELETE FROM t', 'EXPLAIN ANALYZE INSERT INTO t VALUES (9)',
                    'WITH x AS (SELECT 3 AS n) INSERT INTO t SELECT n FROM x'):
            with self.subTest(sql=sql):
                res = self.run_sql(sql)
                self.assertEqual((res.status_code, res.get_json()['code']), (403, 'read_only'))
        self.assertEqual(self.count(), 2)
        self.assertEqual(self.run_sql('EXPLAIN ANALYZE SELECT * FROM t').status_code, 200)

    def test_a_key_limited_to_inserts_cannot_delete_through_explain(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_ALLOW_WRITES': '1'}):
            key = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='loader', connections=['duck'],
                                                     allow_writes=True, allowed_write_ops=['insert']))}
            res = self.run_sql('EXPLAIN ANALYZE DELETE FROM t', headers=key)
            self.assertEqual((res.status_code, res.get_json()['code']), (403, 'write_op_not_allowed'))
            self.assertEqual(self.run_sql('WITH x AS (SELECT 3 AS n) INSERT INTO t SELECT n FROM x',
                                          headers=key).status_code, 200)
        self.assertEqual(self.count(), 3)


    def test_a_saved_with_insert_writes_every_row_it_selects(self):
        # 25 rows: more than the page window the runner used to append, which capped them at 11
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_ALLOW_WRITES': '1'}):
            res = self.client.post('/api/v1/queries', headers=ADMIN, json={
                'name': 'load_range',
                'sql': 'WITH src AS (SELECT range AS n FROM range(25)) INSERT INTO t SELECT n FROM src',
                'parameters': {}, 'connection_name': 'duck', 'description': 'x', 'publish': True})
            self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
            for page in ('', '?page=2'):
                with self.subTest(page=page):
                    res = self.client.post('/q/load_range' + page, headers=ADMIN, json={})
                    self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(self.count(), 2 + 25 + 25)


@unittest.skipUnless(TEST_DATABASE_URL, 'set QUERYAPIGATE_TEST_DATABASE_URL to run')
class PostgresParentAndChildrenTests(unittest.TestCase):
    """A form's parent row and its children in one saved query, end to end on a real PostgreSQL: a writable CTE
    inserts the person and hands its id to the contacts' INSERT - one statement, so all of it or none."""
    SCHEMA = 'qag_parent_children'

    def setUp(self):
        import psycopg2
        self.raw = psycopg2.connect(TEST_DATABASE_URL)
        self.raw.autocommit = True
        self.addCleanup(self.raw.close)
        with self.raw.cursor() as cursor:
            cursor.execute(f'DROP SCHEMA IF EXISTS {self.SCHEMA} CASCADE; CREATE SCHEMA {self.SCHEMA}; '
                           f'CREATE TABLE {self.SCHEMA}.person (id serial PRIMARY KEY, full_name text NOT NULL); '
                           f'CREATE TABLE {self.SCHEMA}.contact (id serial PRIMARY KEY, '
                           f'person_id int NOT NULL REFERENCES {self.SCHEMA}.person (id), '
                           "kind text NOT NULL CHECK (kind IN ('email', 'phone')), value text NOT NULL)")
        self.addCleanup(self.drop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
                                               'QUERYAPIGATE_ALLOW_WRITES': '1'})
        patcher.start()
        self.addCleanup(patcher.stop)
        url = urlsplit(TEST_DATABASE_URL)
        write_connections({'pg': {'db': 'postgres', 'host': url.hostname, 'port': url.port or 5432,
                                  'user': url.username, 'password': url.password or '',
                                  'database': url.path.lstrip('/'), 'active': True}})
        self.client = create_app().test_client()
        self.addCleanup(history.flush)
        res = self.client.post('/api/v1/queries', headers=ADMIN, json={
            'name': 'register_person', 'connection_name': 'pg', 'description': 'x', 'publish': True,
            'sql': f'WITH p AS (INSERT INTO {self.SCHEMA}.person (full_name) VALUES (:full_name) RETURNING id) '
                   f'INSERT INTO {self.SCHEMA}.contact (person_id, kind, value) '
                   'SELECT p.id, c.kind, c.value FROM p, unnest(ARRAY[:kinds], ARRAY[:vals]) AS c(kind, value) '
                   'RETURNING person_id, kind, value',
            'parameters': {'full_name': {'type': 'str', 'required': True},
                           'kinds': {'type': 'list', 'items': 'str'}, 'vals': {'type': 'list', 'items': 'str'}}})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))

    def drop(self):
        with self.raw.cursor() as cursor:
            cursor.execute(f'DROP SCHEMA IF EXISTS {self.SCHEMA} CASCADE')

    def rows(self):
        with self.raw.cursor() as cursor:
            cursor.execute(f'SELECT p.full_name, c.kind, c.value FROM {self.SCHEMA}.person p '
                           f'JOIN {self.SCHEMA}.contact c ON c.person_id = p.id ORDER BY c.id')
            return cursor.fetchall()

    def register(self, full_name, contacts):
        return self.client.post('/q/register_person', headers=ADMIN, json={'params': {
            'full_name': full_name, 'kinds': [k for k, _ in contacts], 'vals': [v for _, v in contacts]}})

    def test_the_person_and_their_contacts_in_one_call(self):
        contacts = [('email', f'asha{n}@example.com') for n in range(15)] + [('phone', '+91 98450 00000')]
        res = self.register('Asha Rao', contacts)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(len(self.rows()), 16)  # every contact, not a page of them
        self.assertEqual(self.rows()[-1], ('Asha Rao', 'phone', '+91 98450 00000'))
        # the response is a page of what RETURNING gave - the rows written stay all of them
        returned = [(row['kind'], row['value']) for row in res.get_json()]
        self.assertTrue(returned)
        self.assertEqual(returned, contacts[:len(returned)])

    def test_a_child_the_database_refuses_leaves_no_parent(self):
        res = self.register('Ben Ito', [('email', 'ben@example.com'), ('fax', '123')])
        self.assertEqual((res.status_code, res.get_json()['code']), (500, 'query_failed'))
        with self.raw.cursor() as cursor:
            cursor.execute(f'SELECT count(*) FROM {self.SCHEMA}.person')
            self.assertEqual(cursor.fetchone()[0], 0)


if __name__ == '__main__':
    unittest.main()
