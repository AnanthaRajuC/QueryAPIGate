"""What a DuckDB connection uses of the machine: one in-memory DuckDB for all of a connection's sessions, a folder it
can spill to, a memory limit, and a time limit that covers a streamed query to its last row (duckfiles.py,
runners._DuckDB)."""
import os
import tempfile
import threading
import time
import unittest
from unittest import mock

import duckdb

from queryapigate import config, destinations, duckfiles, parquet, runners
from queryapigate.errors import ApiError

# Sorts about 300 MB, so it needs to spill to run within SMALL - with two threads, since each takes some of that.
BIG_SORT = ("SELECT count(*) FROM (SELECT row_number() OVER (ORDER BY 'name_' || hash(i)) AS r "
            'FROM range(6000000) t(i)) WHERE r > 10')
SMALL = '200MB'


class ResourcesTestCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = os.path.realpath(tmp.name)
        for folder in ('a', 'b'):
            os.mkdir(os.path.join(self.tmp, folder))
            with open(os.path.join(self.tmp, folder, 'rows.csv'), 'w') as f:
                f.write(f'name\n{folder}\n')

    def details(self, folder='a', **fields):
        return {'db': 'duckdb', 'database': ':memory:', 'allowed_paths': [f'{self.tmp}/{folder}/'], **fields}

    def open(self, details=None):
        conn = runners._DuckDB().connect(details or self.details(), True)
        self.addCleanup(conn.close)
        return conn


class SharedDatabaseTests(ResourcesTestCase):
    def test_the_sessions_of_a_connection_are_one_duckdb(self):
        first, second = self.open(), self.open()
        first.execute('CREATE TABLE seen AS SELECT 1 AS n')
        self.assertEqual(second.execute('SELECT n FROM seen').fetchall(), [(1,)])

    def test_a_connection_with_any_other_setting_is_another(self):
        first = self.open(self.details(user='u', password='one'))
        first.execute('CREATE TABLE seen AS SELECT 1 AS n')
        for other in (self.details('b', user='u', password='one'), self.details(user='u', password='two')):
            with self.subTest(other=other), self.assertRaises(duckdb.CatalogException):
                self.open(other).execute('SELECT n FROM seen')

    def test_what_a_session_that_may_write_makes_is_not_in_a_reader_s(self):
        writer = runners._DuckDB().connect(self.details(), False)
        self.addCleanup(writer.close)
        writer.execute('CREATE TABLE seen AS SELECT 1 AS n')
        writer.execute("CREATE MACRO lower(x) AS 'mine'")
        reader = self.open()
        with self.assertRaises(duckdb.CatalogException):
            reader.execute('SELECT n FROM seen')
        self.assertEqual(reader.execute("SELECT lower('A')").fetchone(), ('a',))

    def test_each_reads_only_its_own_paths_whoever_opened_first(self):
        conns = {folder: [self.open(self.details(folder)) for _ in range(2)] for folder in ('a', 'b')}
        for folder, other in (('a', 'b'), ('b', 'a')):
            for conn in conns[folder]:
                read = f"SELECT name FROM read_csv('{self.tmp}/%s/rows.csv')"
                self.assertEqual(conn.execute(read % folder).fetchall(), [(folder,)])
                with self.assertRaises(duckdb.PermissionException):
                    conn.execute(read % other)
                with self.assertRaises(duckdb.Error):
                    conn.execute("SET memory_limit = '1TB'")

    def test_the_lock_returns_with_the_next_first_session(self):
        runners._DuckDB().connect(self.details(), True).close()
        with self.assertRaises(duckdb.PermissionException):
            self.open().execute(f"SELECT * FROM read_csv('{self.tmp}/b/rows.csv')")

    def test_sessions_opened_at_once_are_all_locked(self):
        failed = []
        start = threading.Barrier(8)

        def one():
            start.wait()
            conn = runners._DuckDB().connect(self.details(), True)
            try:
                conn.execute(f"SELECT * FROM read_csv('{self.tmp}/b/rows.csv')")
                failed.append('read a file outside its paths')
            except duckdb.PermissionException:
                pass
            except Exception as error:  # noqa: BLE001 - the thread's failure is the test's
                failed.append(repr(error))
            finally:
                conn.close()

        threads = [threading.Thread(target=one) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(failed, [])

    def test_views_and_temporary_tables_stay_a_session_s_own(self):
        details = self.details(views={'rows': f"SELECT * FROM read_csv('{self.tmp}/a/rows.csv')"})
        first, second = self.open(details), self.open(details)
        first.execute('CREATE TEMP TABLE mine AS SELECT 1')
        with self.assertRaises(duckdb.CatalogException):
            second.execute('SELECT * FROM mine')
        for conn in (first, second):
            self.assertEqual(conn.execute('SELECT name FROM rows').fetchall(), [('a',)])

    def test_the_name_gives_away_nothing_of_the_password(self):
        with mock.patch.object(duckfiles, '_NAME_KEY', b'another server'):
            theirs = duckfiles.memory_database(self.details(password='secret'), True)
        self.assertNotEqual(theirs, duckfiles.memory_database(self.details(password='secret'), True))

    def test_a_database_broken_by_an_error_is_replaced(self):
        broken = duckfiles.memory_database(self.details(), True)
        real = runners._DuckDB._open

        def fail_on_the_broken_one(database, details):
            if database == broken:
                raise duckdb.FatalException('database has been invalidated')
            return real(database, details)

        with mock.patch.object(runners._DuckDB, '_open', staticmethod(fail_on_the_broken_one)), \
                self.assertLogs('queryapigate', level='WARNING'):
            self.assertEqual(self.open().execute('SELECT 1').fetchone(), (1,))
        replaced = duckfiles.memory_database(self.details(), True)
        self.assertNotEqual(replaced, broken)
        duckfiles.replace_memory_database(self.details(), True, broken)  # a second session that had found it broken
        self.assertEqual(duckfiles.memory_database(self.details(), True), replaced)


class SpillTests(ResourcesTestCase):
    def setUp(self):
        super().setUp()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_DUCKDB_MEMORY_LIMIT': SMALL})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_query_spills_where_the_working_directory_cannot_be_written(self):
        # DuckDB's own choice is .tmp there: a file of that name refuses even root, which may run these tests
        with open(os.path.join(self.tmp, '.tmp'), 'w'):
            pass
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.tmp)
        real = duckfiles.set_resources

        def with_two_threads(conn):
            conn.execute('SET threads = 2')
            real(conn)

        with mock.patch.object(duckfiles, 'set_resources', with_two_threads):
            conn = self.open()
        folder = conn.execute("SELECT current_setting('temp_directory')").fetchone()[0]
        self.assertEqual(conn.execute(BIG_SORT).fetchall(), [(5999990,)])
        self.assertTrue(os.path.isdir(folder), 'the query was expected to spill')
        conn.close()
        self.assertFalse(os.path.exists(folder))

    def test_no_connection_can_read_what_another_spills(self):
        first, second = self.open(self.details('a')), self.open(self.details('b'))
        folders = [c.execute("SELECT current_setting('temp_directory')").fetchone()[0] for c in (first, second)]
        self.assertNotEqual(*folders)
        root = os.path.dirname(folders[0])
        self.assertEqual(os.stat(root).st_mode & 0o777, 0o700)
        os.mkdir(folders[0])
        self.addCleanup(lambda: os.path.isdir(folders[0]) and os.rmdir(folders[0]))
        spilled = os.path.join(folders[0], 'spilled.csv')
        with open(spilled, 'w') as f:
            f.write('name\nsecret\n')
        self.addCleanup(lambda: os.path.exists(spilled) and os.unlink(spilled))
        for path in (spilled, f'{folders[1]}/../{os.path.basename(folders[0])}/spilled.csv'):
            with self.assertRaises(duckdb.PermissionException):
                second.execute(f"SELECT * FROM read_csv('{path}')")

    def test_the_folder_is_remade_if_a_cleaner_removed_it(self):
        first = duckfiles._spill_directory()
        os.rmdir(os.path.dirname(first))
        self.assertTrue(os.path.isdir(os.path.dirname(duckfiles._spill_directory())))

    def test_a_server_with_nowhere_to_write_still_connects(self):
        with mock.patch.object(duckfiles, '_spill_roots', {}), \
                mock.patch.object(tempfile, 'mkdtemp', side_effect=OSError('Read-only file system')), \
                self.assertLogs('queryapigate', level='WARNING') as logs:
            self.assertEqual(self.open().execute('SELECT 1').fetchone(), (1,))
        self.assertIn('TMPDIR', logs.output[0])

    def test_exports_spill_there_too(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_EXPORT_DIRS': self.tmp,
                                          'QUERYAPIGATE_HOME': os.path.join(self.tmp, 'home')}):
            conn, _ = destinations.open_writer({'name': 'out', 'url': f'file://{self.tmp}/a/', 'active': True})
        self.addCleanup(conn.close)
        folder = conn.execute("SELECT current_setting('temp_directory')").fetchone()[0]
        self.assertIn('queryapigate-duckdb-', folder)
        with mock.patch.object(duckfiles, 'set_resources') as set_resources:
            parquet.to_bytes(['n'], [(1,)])
        set_resources.assert_called_once()


class MemoryLimitTests(ResourcesTestCase):
    def limit(self, details, value):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_DUCKDB_MEMORY_LIMIT': value}):
            conn = runners._DuckDB().connect(details, True)
        try:
            return conn.execute("SELECT current_setting('memory_limit')").fetchone()[0]
        finally:
            conn.close()

    def test_it_is_each_duckdb_s(self):
        database = os.path.join(self.tmp, 'own.duckdb')
        duckdb.connect(database).close()
        for details in (self.details(), {'db': 'duckdb', 'database': database}):
            with self.subTest(database=details['database']):
                self.assertEqual(self.limit(details, '512MiB'), '512.0 MiB')
                self.assertNotEqual(self.limit(details, ''), '512.0 MiB')

    def test_a_value_duckdb_could_not_use_stops_the_server_starting(self):
        for value, good in (('2GB', True), ('512MiB', True), ('1.5 gb', True), ('80%', False), ('2', False),
                            ('0GB', False), ("1GB'; SELECT 1", False)):
            with self.subTest(value=value), \
                    mock.patch.dict(os.environ, {'QUERYAPIGATE_DUCKDB_MEMORY_LIMIT': value}):
                if good:
                    config.check_settings()
                    self.assertEqual(config.duckdb_memory_limit(), value)
                    self.limit(self.details(), value)
                else:
                    with self.assertRaisesRegex(ValueError, 'QUERYAPIGATE_DUCKDB_MEMORY_LIMIT'):
                        config.check_settings()
                    self.assertIsNone(config.duckdb_memory_limit())


class StreamTimeLimitTests(ResourcesTestCase):
    def stream(self, sql, timeout):
        stream = runners._stream_duckdb(self.details(), sql, {}, timeout=timeout)
        self.addCleanup(stream.close)
        return stream

    def test_it_covers_the_rows_after_the_first(self):
        # a row now and then, for minutes: its first ones come well within the limit
        stream = self.stream('SELECT i FROM range(300000000000) t(i) WHERE hash(i) % 20000 = 1', timeout=1)
        started = time.monotonic()
        with self.assertRaises(ApiError) as caught:
            for _ in stream:
                self.assertLess(time.monotonic() - started, 30, 'the time limit was never applied')
        self.assertEqual((caught.exception.status, caught.exception.code), (504, 'query_timeout'))

    def test_a_slow_reader_is_not_a_slow_query(self):
        rows = []
        for row in self.stream('SELECT i FROM range(5000) t(i)', timeout=1):
            if len(rows) % 1000 == 1:
                time.sleep(0.4)  # 2 seconds in all, outside DuckDB
            rows.append(row)
        self.assertEqual(rows, [('i',), *((i,) for i in range(5000))])

    def test_the_watching_thread_ends_with_the_stream(self):
        def watching():
            return [t for t in threading.enumerate() if t.name == 'queryapigate-duckdb-limit']

        ended, left = self.stream('SELECT 1', timeout=60), self.stream('SELECT i FROM range(5000) t(i)', timeout=60)
        list(ended)
        next(left)
        next(left)
        left.close()  # a client that went away
        for _ in range(100):
            if not watching():
                break
            time.sleep(0.05)
        self.assertEqual(watching(), [])

    def test_no_limit_is_no_thread(self):
        with mock.patch.object(threading, 'Thread') as thread:
            self.assertEqual(list(self.stream('SELECT 1 AS n', timeout=None)), [('n',), (1,)])
        thread.assert_not_called()

    def test_a_result_cut_short_without_an_error_is_still_a_timeout(self):
        limit = runners._WorkLimit(mock.Mock(), 0.05)
        self.addCleanup(limit.close)
        for _ in range(2):
            with limit:
                time.sleep(0.04)
        self.assertTrue(limit.expired)

    def test_time_between_pieces_of_work_does_not_count(self):
        interrupt = mock.Mock()
        limit = runners._WorkLimit(interrupt, 0.5)
        self.addCleanup(limit.close)
        with limit:
            pass
        time.sleep(0.8)
        with limit:
            pass
        self.assertFalse(limit.expired)
        interrupt.assert_not_called()


if __name__ == '__main__':
    unittest.main()
