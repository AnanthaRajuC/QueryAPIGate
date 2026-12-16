"""What a connection over files can reach: its own file, its own allowed paths, its own storage server."""
import os
import sqlite3
import tempfile
import types
import unittest
from unittest import mock

from queryapigate import config, create_app, duckfiles, history, store
from queryapigate.errors import ApiError
from tests.helpers import write_connections

ADMIN = {'X-API-Key': 'k'}


class FileCase(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = home.name
        patch = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': home.name, 'QUERYAPIGATE_API_KEY': 'k',
                                             'QUERYAPIGATE_ALLOW_WRITES': '1'})
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(history.flush)
        self.data = os.path.join(home.name, 'data.sqlite')
        with sqlite3.connect(self.data) as conn:
            conn.execute('CREATE TABLE t (a INT)')
        conn.close()
        write_connections({'lite': {'db': 'sqlite', 'database': self.data, 'active': True}})
        self.client = create_app().test_client()

    def run_sql(self, sql, **body):
        return self.client.post('/execute_sql', headers=ADMIN, json={'sql': sql, 'connection_name': 'lite', **body})


class OwnStoreTests(FileCase):
    """No connection opens the store that holds every key and role, by any name the file has."""

    def refused(self, database, db='sqlite'):
        with self.assertRaises(ApiError, msg=database) as caught:
            store.refuse_store_access({'db': db, 'database': database})
        self.assertEqual(caught.exception.code, 'store_not_allowed')

    def test_by_a_relative_path(self):
        """The drivers look for one under QUERYAPIGATE_HOME, whatever folder the server was started in."""
        self.assertNotEqual(os.path.realpath(os.getcwd()), os.path.realpath(self.home))
        for name in ('queryapigate.db', './queryapigate.db', 'queryapigate.db-wal',
                     f'../{os.path.basename(self.home)}/queryapigate.db'):
            with self.subTest(name=name):
                self.refused(name)
                self.refused(name, 'duckdb')
        res = self.client.post('/api/v1/connections', headers=ADMIN, json={
            'name': 'mine', 'db': 'sqlite', 'database': 'queryapigate.db'})
        self.assertEqual((res.status_code, res.get_json()['code']), (403, 'store_not_allowed'))

    def test_by_a_link(self):
        config.db_file().touch()  # with the PostgreSQL store, it is only what an earlier SQLite one left
        os.symlink(config.db_file(), os.path.join(self.home, 'soft.db'))
        os.link(config.db_file(), os.path.join(self.home, 'hard.db'))
        for name in ('soft.db', 'hard.db', os.path.join(self.home, 'hard.db')):
            with self.subTest(name=name):
                self.refused(name)

    def test_its_own_files_are_fine(self):
        for name in ('data.sqlite', self.data, 'not-there.db'):
            store.refuse_store_access({'db': 'sqlite', 'database': name})


class OneFileTests(FileCase):
    """A SQLite connection is one file, with writes on too."""

    def test_no_other_file_is_opened_or_written(self):
        for sql, name in ((f"ATTACH '{self.home}/other.db' AS o", 'other.db'),
                          (f"VACUUM INTO '{self.home}/copy.db'", 'copy.db'),
                          (f"ATTACH '{self.home}/queryapigate.db' AS o", None)):
            with self.subTest(sql=sql):
                self.assertNotEqual(self.run_sql(sql).status_code, 200)
                self.assertFalse(name and os.path.exists(os.path.join(self.home, name)))

    def test_its_own_writes_and_vacuum_still_run(self):
        self.assertEqual(self.run_sql('INSERT INTO t VALUES (1)').status_code, 200)
        self.assertEqual(self.run_sql('SELECT a FROM t').get_json(), [{'a': 1}])
        from queryapigate import runners
        conn = runners._open_sqlite({'database': self.data}, False)
        self.addCleanup(conn.close)
        conn.execute('VACUUM')


class ObjectStorageTests(unittest.TestCase):
    """A path in DuckDB SQL can carry the server to ask - `s3://b/x?s3_endpoint=...` - and its `..` is resolved by the
    HTTP client, after the allowed prefix was compared."""

    def setUp(self):
        try:
            import duckdb
        except ImportError:
            self.skipTest("the 'duckdb' package isn't installed")
        conn = duckdb.connect()
        self.addCleanup(conn.close)
        self.session = types.SimpleNamespace(conn=conn, state={'reads_object_storage': True})

    def check(self, sql, args=None):
        duckfiles.refuse_rerouted(self.session, sql, args)

    def test_what_names_another_server_or_folder_is_refused(self):
        elsewhere = 's3://b/pub/x.parquet?s3_endpoint=10.0.0.1'
        for sql, args in (
                (f"SELECT * FROM read_parquet('{elsewhere}')", None), (f"SELECT * FROM '{elsewhere}'", None),
                (f'SELECT * FROM "{elsewhere}"', None), (f"SELECT * FROM read_text(['s3://b/a', '{elsewhere}'])", None),
                ("SELECT * FROM read_parquet('s3://b/' || ?)", ['x?s3_endpoint=10.0.0.1']),
                ("SELECT * FROM read_text('s3://b/x' || chr(63) || 's3_endpoint=h')", None),
                ("SELECT * FROM read_text(E's3://b/x\\x3fs3_endpoint=h')", None),
                ("SELECT * FROM read_text('s3://b/' || (SELECT '?'))", None),
                (f"WITH a AS (SELECT * FROM read_text('{elsewhere}')) SELECT 1", None),
                (f"SELECT (SELECT max(content) FROM read_text('{elsewhere}'))", None),
                (f"DESCRIBE SELECT * FROM read_text('{elsewhere}')", None),
                (f"EXPLAIN ANALYZE SELECT * FROM read_text('{elsewhere}')", None),
                (f"INSERT INTO t SELECT * FROM read_text('{elsewhere}')", None), (f"COPY t TO '{elsewhere}'", None),
                ("SELECT * FROM query('SELECT 1')", None),
                ("SELECT * FROM read_text('s3://b/pub/../priv/x')", None),
                ("SELECT * FROM read_text('s3://b/pub/.' || './priv/x')", None),
                ("SELECT * FROM read_text('s3://b/pub/' || ? || '/x')", ['..'])):
            with self.subTest(sql=sql, args=args):
                with self.assertRaises(ApiError) as caught:
                    self.check(sql, args)
                self.assertEqual((caught.exception.code, caught.exception.status), ('path_not_allowed', 403))

    def test_ordinary_reads_are_not(self):
        for sql, args in (
                ("SELECT * FROM read_parquet('s3://b/pub/**/*.parquet', hive_partitioning = true)", None),
                ("SELECT * FROM read_csv('s3://b/' || ? || '.csv', delim = '?', decimal_separator = '.') WHERE n = ?",
                 ['2026-12', 'why?']),
                ("SELECT * FROM read_text('s3://b/' || strftime(now(), '%Y-%m') || '/x.txt')", None),
                ("SELECT '?' AS q, '..' AS d FROM t WHERE note LIKE 'a?' ORDER BY chr(63)", None),
                ("SELECT * FROM range(3), duckdb_settings()", None), ('SHOW TABLES', None), ('DESCRIBE t', None),
                ("INSERT INTO t VALUES (?, 'a')", ['what?']), ('UPDATE t SET a = (SELECT max(b) FROM u)', None),
                ("COPY (SELECT 1) TO 's3://b/pub/x.parquet'", None),
                ("INSERT INTO t SELECT * FROM read_text('s3://b/' || ?)", ['x'])):
            with self.subTest(sql=sql):
                self.check(sql, args)

    def test_a_duckdb_that_describes_a_statement_otherwise_is_refused(self):
        """2.0 changed how, and the paths it named went unseen."""
        def parse(text):
            return [{'node': {'from_table': {'type': 'TABLE_FUNCTION', 'function': {'function_name': 'read_text'}}}}]
        with self.assertRaises(ApiError) as caught:
            duckfiles._require_readable(parse)
        self.assertEqual(caught.exception.code, 'path_not_allowed')

    def test_only_a_connection_with_an_object_storage_folder_is_asked(self):
        import duckdb
        for allowed, asked in ((['/tmp/'], False), (['s3://b/pub/'], True), (['gs://b/'], True), ([], False)):
            conn = duckdb.connect()
            self.addCleanup(conn.close)
            conn.execute('SET allowed_directories = [' + ', '.join(f"'{path}'" for path in allowed) + ']')
            conn.execute('SET enable_external_access = false')
            session = types.SimpleNamespace(conn=conn, state={})
            duckfiles.refuse_rerouted(session, 'SELECT 1', None)
            self.assertEqual(session.state['reads_object_storage'], asked, allowed)


if __name__ == '__main__':
    unittest.main()
