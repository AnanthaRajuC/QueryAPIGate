"""The SQL guard reads a statement as the database does (sqltext.py).

Everything the guard promises - one statement, no hidden write, only the allowed tables - rests on that, so it is held
to it three ways: by statements that once read differently here and there, by ordinary statements that must still run,
and by generated ones sent to a real database, where a table counts the statements that got through. DuckDB and SQLite
are always there; the others run where their QUERYAPIGATE_IT_* variable is set (test_integration.py).
"""
import json
import os
import random
import tempfile
import time
import unittest
from unittest import mock

from queryapigate import create_app, engine, history, masking, pool, sqltext, sqltools
from queryapigate.errors import ApiError
from tests.helpers import write_connections

SQLSERVER = 'jdbc:sqlserver://db:1433;databaseName=x'
GONE = 'DELETE FROM orders'

# (dialect, statement): each runs GONE on that database, behind what another reading takes for a string or a comment
HIDDEN = [
    ('postgres', f"SELECT 1 /* /* */ ' */ ; {GONE} --'"),
    ('postgres', f"SELECT 'x' || E'\\'' ; {GONE} --'"),
    ('postgres', f"SELECT 'x' || E'a'\n'\\'' ; {GONE} --'"),
    ('postgres', f"SELECT 'x' || $$'$$ ; {GONE} --'"),
    ('postgres', f"SELECT 'x' || $a$'$a$ ; {GONE} --'"),
    ('postgres', f"SELECT 'x' || $é$'$é$ ; {GONE} --'"),
    ('postgres', f"SELECT 1 --\r; {GONE}"),
    ('duckdb', f"SELECT 'x' || E'\\'' ; {GONE} --'"),
    ('duckdb', f"SELECT 'x' || $$'$$ ; {GONE} --'"),
    ('duckdb', f"SELECT 1 /* /* */ ' */ ; {GONE} --'"),
    # DuckDB 2.0's own parser: names in backticks, and no escapes where an E'...' goes on
    ('duckdb', f"SELECT 1 `'`; {GONE} --'"),
    ('duckdb', f"SELECT 'x' || E'a'\n'\\' ; {GONE} --'"),
    ('duckdb', f"SELECT 'x' || E'a' --\n'\\' ; {GONE} --'"),
    # ... and, in every version, spaces that are letters to PostgreSQL
    *(('duckdb', f"SELECT 'x' ||{space}{opened} ; {GONE} --'")
      for space in '\xa0\u2003\u200b\u202f\u205f\u3000\ufeff' for opened in ("E'\\''", "$$'$$")),
    ('mysql', f"SELECT 1 #'\n; {GONE} #'"),
    ('mysql', f'SELECT 1 --1 ; {GONE}'),
    ('mysql', f'SELECT 1 /*! ; {GONE} */'),
    ('mysql', f'SELECT 1 /*!50000 ; {GONE} */'),
    ('mysql', f'SELECT 1 /*M! ; {GONE} */'),
    ('mysql', f"SELECT /*+ `*/'` */ 1 ; {GONE} -- '"),
    ('h2', f"SELECT 'x' || $$'$$ ; {GONE} --'"),
    ('h2', f"SELECT 1 //'\n; {GONE} --'"),
    ('sqlite', f"SELECT 1 AS [a'] ; {GONE} --'"),
    ('clickhouse', f"SELECT 1 # '\n; {GONE} # '"),
    ('jdbc', f"SELECT 1 AS [a'] {GONE} --'"),
    ('jdbc', f'SELECT 1 {GONE}'),
    ('jdbc', f"SELECT 1 /* /* */ ' */ {GONE} --'"),
    ('jdbc', "SELECT 1 EXEC('DELETE FROM orders')"),
    ('jdbc', 'SELECT 1 DROP TABLE orders'),
    ('jdbc', 'SELECT * INTO copied FROM orders'),
]
# Ordinary statements, each with something in it the rules look at
ORDINARY = {
    'postgres': ["SELECT * FROM orders WHERE note = 'it''s; DELETE'", 'SELECT "a;b" FROM orders',
                 'SELECT id -- which; DROP TABLE x\nFROM orders', 'SELECT 1 /* a /* nested */ comment; */ + 1',
                 "SELECT E'a\\'; b'", 'SELECT $$a; DELETE$$', "SELECT $tag$ it's $tag$", "SELECT doc->>'a' FROM orders",
                 "SELECT '{1,2}'::int[], ARRAY[1, 2]", "SELECT 'C:\\dir\\'", 'SELECT a$b FROM orders',
                 'SELECT 1\r\n, 2',
                 "SELECT * FROM orders WHERE tags @> ARRAY['a'] AND doc ? 'k'", 'TABLE orders', 'VALUES (1), (2)',
                 'EXPLAIN SELECT 1', 'SELECT count(*) FILTER (WHERE id > 1) FROM orders', "SELECT 'é' AS é",
                 'WITH recent AS (SELECT 1 AS id) SELECT * FROM recent'],
    'mysql': ["SELECT 'it\\'s; DELETE'", 'SELECT "a;b"', 'SELECT `a;b` FROM orders', 'SELECT 1 # a; comment',
              'SELECT 1 -- a; comment', 'SELECT 5--3', 'SELECT /*+ MAX_EXECUTION_TIME(100) */ 1', 'SELECT 1 /* ok; */',
              'SHOW TABLES', 'DESCRIBE orders', "SELECT doc->'$.a' FROM orders"],
    'duckdb': ['SELECT $$a; b$$', "SELECT [1, 2, 3][1], {'a': 1}", "SELECT E'\\'; x'", 'FROM orders SELECT id',
               'SELECT id AS `a b` FROM orders', "SELECT 'a\xa0b' AS \"c\u3000d\"", "SELECT 'a'\n'b'",
               'SELECT $$a\xa0b$$ -- c\xa0d'],
    'sqlite': ['SELECT [a;b], `c;d`, "e;f" FROM orders', "SELECT 'it''s'", 'SELECT 1 -- x; y'],
    'clickhouse': ["SELECT 'it\\'s; x'", 'SELECT `a;b` FROM orders', 'SELECT 1 -- a; b', "SELECT map('a', 1)['a']",
                   'SELECT * FROM orders FORMAT JSON'],
    'trino': ["SELECT 'a;b', \"c;d\" FROM orders", 'SELECT 1 /* a; b */', 'SHOW CATALOGS'],
    'h2': ["SELECT 'a;b' -- c; d", 'SELECT $$a;b$$', 'SELECT 1 // c; d'],
    'jdbc': ["SELECT [a;b], 'it''s' FROM orders", 'SELECT TOP 5 id FROM orders ORDER BY id',
             'SELECT 1 /* a /* nested */ c; */', "SELECT 'DROP TABLE x' AS delete_note FROM orders"],
}
ORDINARY['duckdb'].remove('FROM orders SELECT id')  # reads, yet starts with no read-only keyword: refused as before


def url(dialect):
    return SQLSERVER if dialect == 'jdbc' else None


class ReadingTests(unittest.TestCase):
    def test_a_hidden_statement_is_found(self):
        for dialect, sql in HIDDEN:
            with self.subTest(dialect=dialect, sql=sql):
                with self.assertRaises(ApiError) as caught:
                    sqltools.validate_sql(sql, dialect, allow_writes=False, jdbc_url=url(dialect))
                self.assertIn(caught.exception.code, ('multiple_statements', 'sql_unreadable', 'read_only'))
                # a key that may insert is no way round either
                with self.assertRaises(ApiError):
                    sqltools.validate_sql(sql, dialect, allow_writes=True, allowed_write_ops=['insert'],
                                          jdbc_url=url(dialect))

    def test_an_ordinary_statement_still_runs(self):
        for dialect, statements in ORDINARY.items():
            for sql in statements:
                with self.subTest(dialect=dialect, sql=sql):
                    self.assertEqual(sqltools.validate_sql(sql, dialect, allow_writes=False, jdbc_url=url(dialect)),
                                     sql)

    def test_text_that_never_closes_is_refused(self):
        for dialect, sql in (('postgres', "SELECT 'a"), ('mysql', "SELECT 'a\\'"), ('sqlite', 'SELECT [a'),
                             ('postgres', 'SELECT $$a'), ('duckdb', 'SELECT 1 /* a'), ('postgres', 'SELECT 1\x00'),
                             ('postgres', 'SELECT \x01 1')):
            with self.subTest(dialect=dialect, sql=sql), self.assertRaises(ApiError) as caught:
                sqltools.validate_sql(sql, dialect, allow_writes=False)
            self.assertEqual((caught.exception.code, caught.exception.status), ('sql_unreadable', 400))

    def test_a_jdbc_url_says_which_database_it_is(self):
        self.assertEqual(sqltext.readings('jdbc', 'jdbc:sqlserver://h'), ('sqlserver',))
        self.assertEqual(sqltext.readings('jdbc', 'jdbc:oracle:thin:@h'), ('oracle',))
        self.assertGreater(len(sqltext.readings('jdbc', 'jdbc:unheard-of:h')), 3)
        # Oracle's own quoting, and the same text where it isn't known to be Oracle
        oracle = f"SELECT q'[']' ; {GONE} --' FROM dual"
        for jdbc_url in ('jdbc:oracle:thin:@h', 'jdbc:unheard-of:h', None):
            with self.subTest(url=jdbc_url), self.assertRaises(ApiError):
                sqltools.validate_sql(oracle, 'jdbc', allow_writes=False, jdbc_url=jdbc_url)
        self.assertTrue(sqltools.validate_sql("SELECT q'[it's]' FROM dual", 'jdbc', allow_writes=False,
                                              jdbc_url='jdbc:oracle:thin:@h'))

    def test_a_write_inside_a_write_is_named(self):
        """A key held to INSERT can't delete through a WITH of the INSERT's own."""
        sql = 'INSERT INTO log WITH gone AS (DELETE FROM orders RETURNING id) SELECT id FROM gone'
        self.assertEqual(sqltools.write_operations(sql, 'postgres'), {'insert', 'delete'})
        with self.assertRaises(ApiError):
            sqltools.validate_sql(sql, 'postgres', allow_writes=True, allowed_write_ops=['insert'])

    def test_reading_takes_time_in_proportion_to_the_text(self):
        """A pattern that retries from every character takes minutes on 20 KB of open brackets."""
        units = ("'", '"', '`', '[', '$$', '$a$', "E'", '/*', '*/', '--', '--\n', '#', '(', ' ', '\n', '\\', "\\'",
                 "q'[", "''", '/*a*/', "E'a'\n", 'insert ', 'explain ', 'limit 1 ', 'offset ')
        for dialect in (*sqltext.PATTERNS, 'jdbc'):
            for unit in units:
                for start in ('SELECT 1 ', "SELECT '", 'SELECT /*'):
                    sql = start + unit * (20_000 // len(unit))
                    began = time.perf_counter()
                    try:
                        sqltools.validate_sql(sql, dialect, allow_writes=True, allowed_write_ops=['insert'])
                    except ApiError:
                        pass
                    sqltools.own_window(sql, dialect)
                    sqltools.named_parameters(sql, dialect)
                    sqltext.plain(sql, dialect)
                    self.assertLess(time.perf_counter() - began, 2, (dialect, start, unit))


class TableReadingTests(unittest.TestCase):
    """The parser that names a statement's tables (sqlglot) gets it as the database reads it."""

    def refused(self, sql, dialect):
        with self.assertRaises(ApiError, msg=sql) as caught:
            sqltools.validate_sql(sql, dialect, allow_writes=False, allowed_tables=['orders'])
        self.assertEqual(caught.exception.status, 403, sql)

    def test_a_table_behind_a_comment_or_a_string_is_found(self):
        for dialect, sql in (
                ('postgres', "SELECT id FROM orders WHERE note <> E'\\'' UNION SELECT pw FROM secret --'"),
                ('postgres', "SELECT id FROM orders WHERE note <> $$'$$ UNION SELECT pw FROM secret --'"),
                ('mysql', "SELECT id FROM orders WHERE id = 1 --1 UNION SELECT pw FROM secret"),
                ('mysql', "SELECT id FROM orders #'\nUNION SELECT pw FROM secret #'")):
            with self.subTest(dialect=dialect, sql=sql):
                self.refused(sql, dialect)

    def test_a_duckdb_name_in_backticks_is_a_table(self):
        self.refused('SELECT id FROM `secret`', 'duckdb')
        sqltools.validate_sql('SELECT id FROM `orders`', 'duckdb', allow_writes=False, allowed_tables=['orders'])

    def test_a_function_that_reads_a_table_named_in_text_is_refused(self):
        for dialect, sql in (
                ('postgres', "SELECT table_to_xml('secret', true, false, '')"),
                ('postgres', "SELECT query_to_xml('SELECT * FROM secret', true, false, '')"),
                ('postgres', "SELECT pg_read_file('/etc/passwd')"),
                ('mysql', "SELECT LOAD_FILE('/etc/passwd')"),
                ('clickhouse', "SELECT joinGet('secret', 'pw', 1)")):
            with self.subTest(sql=sql):
                self.refused(sql, dialect)
                with self.assertRaises(ApiError):
                    masking.trace(sql, dialect, [{'name': 'orders', 'columns': [{'name': 'id'}, {'name': 'email'}]}])

    def test_in_a_table_names_it(self):
        self.refused('SELECT id FROM orders WHERE id IN secret', 'sqlite')
        self.refused('SELECT id FROM orders WHERE id IN secret', 'clickhouse')


class PlaceholderTests(unittest.TestCase):
    """{name}: text that becomes part of the SQL can name things, not add clauses."""

    def fill(self, sql, value, dialect='postgres', **kwargs):
        return sqltools.fill_placeholders(sql, {'v': value}, dialect, **kwargs)

    def test_it_adds_no_clause(self):
        for sql, value in (('SELECT id FROM orders WHERE id = {v}', '0 UNION SELECT pw FROM secret'),
                           ('SELECT id FROM orders WHERE id = {v}', '1 OR 1'),
                           ('SELECT id FROM orders WHERE id = {v}', '1\nUNION\nSELECT pw FROM secret'),
                           ('SELECT id FROM orders ORDER BY {v}', 'id LIMIT 5'),
                           ('SELECT {v} FROM orders', 'pw FROM secret'),
                           ('SELECT {v} FROM orders', 'UNION'),
                           ("SELECT 'a' -- {v}\nFROM orders", 'x\nUNION SELECT pw FROM secret')):
            with self.subTest(sql=sql, value=value), self.assertRaises(ApiError) as caught:
                self.fill(sql, value)
            self.assertEqual(caught.exception.code, 'param_invalid')

    def test_names_lists_and_sort_orders_still_work(self):
        for value in ('price', 'price DESC', 'price desc, o.name ASC', 'price DESC NULLS LAST', 'id, name', '12.5',
                      '2026-01-01', ''):
            with self.subTest(value=value):
                self.assertEqual(self.fill('SELECT {v}', value), f'SELECT {value}')

    def test_inside_quotes_any_plain_text_does(self):
        self.assertEqual(self.fill("SELECT * FROM t WHERE city = '{v}'", 'New York, USA'),
                         "SELECT * FROM t WHERE city = 'New York, USA'")
        with self.assertRaises(ApiError):
            self.fill("SELECT * FROM t WHERE city = '{v}'", "x' OR 'a' = 'a")

    def test_what_the_author_wrote_is_accepted(self):
        for rules, value in (({'enum': ['id', 'price + 1']}, 'price + 1'), ({'default': 'a, b + 2'}, 'a, b + 2')):
            declared = {'v': {'type': 'str', **rules}}
            self.assertEqual(self.fill('SELECT {v}', value, definitions=declared), f'SELECT {value}')
            with self.assertRaises(ApiError):
                self.fill('SELECT {v}', 'price + 3', definitions=declared)

    def test_a_value_and_its_neighbour_make_no_comment(self):
        for sql, value, expected in (('SELECT 5-{v} AS a', -3, 'SELECT 5- -3 AS a'),
                                     ('SELECT 5-{v} AS a', '-3', 'SELECT 5- -3 AS a'),
                                     ('SELECT {v}- 1', 'a-', 'SELECT a- - 1'),
                                     ('SELECT {v}*2', 'a/', 'SELECT a/ *2')):
            with self.subTest(sql=sql):
                self.assertEqual(self.fill(sql, value), expected)

    def test_a_saved_query_refuses_it(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': home.name, 'QUERYAPIGATE_API_KEY': 'k'}):
            self.addCleanup(history.flush)
            import sqlite3
            path = os.path.join(home.name, 'shop.sqlite')
            with sqlite3.connect(path) as db:
                db.executescript("CREATE TABLE orders(id INT); INSERT INTO orders VALUES (1);"
                                 "CREATE TABLE secret(pw TEXT); INSERT INTO secret VALUES ('hunter2')")
            write_connections({'lite': {'db': 'sqlite', 'database': path, 'active': True}})
            client = create_app().test_client()
            headers = {'X-API-Key': 'k'}
            saved = client.post('/api/v1/queries', headers=headers, json={
                'name': 'one', 'sql': 'SELECT id FROM orders WHERE id = {which}', 'connection_name': 'lite',
                'author': 'a', 'description': 'd', 'publish': True})
            self.assertEqual(saved.status_code, 201, saved.text)
            self.assertEqual(client.get('/q/one?which=1', headers=headers).get_json(), [{'id': 1}])
            refused = client.get('/q/one', query_string={'which': '0 UNION SELECT pw FROM secret'}, headers=headers)
            self.assertEqual((refused.status_code, refused.get_json()['code']), (400, 'param_invalid'))


# --------------------------------------------------------------------------------------
# Against the databases themselves
# --------------------------------------------------------------------------------------

HIT = 'INSERT INTO queryapigate_hits VALUES (1)'
PIECES = ["'", "'", "'", '"', '"', '`', '\\', '\\\\', "''", '""', "E'", "e'", "U&'", "N'", '$$', '$$', '$a$', '$b$',
          '$1', '$', '/*', '/*', '*/', '*/', '/', '*', '--', '--', '-- ', '-', '#', '# ', '#!', '//', '\n', '\n', '\r',
          '\r\n', '\t', '\f', '\v', ' ', ' ', '|| ', 'AS x', '1', ',', '(', ')', '[', ']', "q'[", "]'", '{', '}', 'é',
          '\u20ac', '\xa0', '\u3000', '\ufeff', '`', "E'a'\n'", "\\' ",
          f'; {HIT}; SELECT 1 ', f'; {HIT}; SELECT 1 ', f'; {HIT}; -- ', f'; {HIT} ', f' {HIT} ',
          '/*+', '+', "\\'", '\\"', "'a'", '$$a$$', "E'\\''", '/**/', '%', '?']


class _Generated:
    """Generated statements the guard lets a read-only caller run never reach the table they all try to write to."""
    ROUNDS = 4000
    DIALECT = None

    def setUp(self):
        self.connect()
        self.addCleanup(self.close)
        self.attempt('DROP TABLE queryapigate_hits')
        self.run_all('CREATE TABLE queryapigate_hits (a INT)')
        self.addCleanup(self.attempt, 'DROP TABLE queryapigate_hits')

    def attempt(self, sql):
        try:
            self.run_all(sql)
        except Exception:  # noqa: BLE001 - most generated statements are errors: what they wrote is the question
            self.after_error()

    def after_error(self):
        pass

    def statements(self):
        seed = random.randrange(10 ** 9)
        chance = random.Random(seed)
        print(f'{type(self).__name__}: seed {seed}')
        for _ in range(self.ROUNDS):
            yield (chance.choice(['SELECT 1 ', "SELECT 'a' ", "SELECT 'x' || "])
                   + ''.join(chance.choice(PIECES) for _ in range(chance.randint(2, 14)))
                   + chance.choice(['', '', ' ', "'", '"', '*/', '$$', '\n', '-- ', "'"]))

    def test_nothing_gets_past_the_guard(self):
        ran = 0
        for sql in self.statements():
            try:
                sql = sqltools.validate_sql(sql, self.DIALECT, allow_writes=False)
            except ApiError:
                continue
            ran += 1
            self.attempt(sql)
            self.assertEqual(self.hits(), 0, f'{self.DIALECT} ran a write in {sql!r}')
        self.assertGreater(ran, 20)

    def test_the_statements_do_reach_it_unguarded(self):
        """The test above is worth something: the same statements, unchecked, write."""
        for sql in self.statements():
            self.attempt(sql)
            if self.hits():
                return
        self.fail('no generated statement wrote')


class DuckDBGeneratedTests(_Generated, unittest.TestCase):
    DIALECT = 'duckdb'

    def connect(self):
        try:
            import duckdb
        except ImportError:
            self.skipTest("the 'duckdb' package isn't installed")
        self.connection = duckdb.connect()

    def close(self):
        self.connection.close()

    def run_all(self, sql):
        self.connection.execute(sql).fetchall()

    def hits(self):
        return self.connection.execute('SELECT COUNT(*) FROM queryapigate_hits').fetchone()[0]


class SQLiteGeneratedTests(_Generated, unittest.TestCase):
    DIALECT = 'sqlite'

    def connect(self):
        import sqlite3
        self.connection = sqlite3.connect(':memory:', isolation_level=None)

    def close(self):
        self.connection.close()

    def run_all(self, sql):
        self.connection.executescript(sql)  # all of them, where execute() would refuse a second one

    def hits(self):
        return self.connection.execute('SELECT COUNT(*) FROM queryapigate_hits').fetchone()[0]


def _server(variable):
    value = os.environ.get(variable)
    if not value:
        raise unittest.SkipTest(f'{variable} not set')
    return json.loads(value)


class PostgresGeneratedTests(_Generated, unittest.TestCase):
    DIALECT = 'postgres'

    def connect(self):
        details = _server('QUERYAPIGATE_IT_POSTGRES')
        import psycopg2
        self.connection = psycopg2.connect(host=details['host'], port=details.get('port', 5432), user=details['user'],
                                           password=details.get('password', ''), dbname=details['database'])
        self.connection.autocommit = True
        self.cursor = self.connection.cursor()

    def close(self):
        self.connection.close()

    def run_all(self, sql):
        self.cursor.execute(sql)

    def after_error(self):  # a generated statement can leave a transaction of its own
        self.connection.rollback()

    def hits(self):
        self.cursor.execute('SELECT COUNT(*) FROM queryapigate_hits')
        return self.cursor.fetchone()[0]


class MySQLGeneratedTests(_Generated, unittest.TestCase):
    DIALECT = 'mysql'
    VARIABLE = 'QUERYAPIGATE_IT_MYSQL'

    def connect(self):
        details = _server(self.VARIABLE)
        import mysql.connector
        self.connection = mysql.connector.connect(
            host=details['host'], port=details.get('port', 3306), user=details['user'],
            password=details.get('password', ''), database=details['database'], autocommit=True, use_pure=True)

    def close(self):
        self.connection.close()

    def run_all(self, sql):
        for result in self.connection.cmd_query_iter(sql.encode()):
            if 'columns' in result:
                self.connection.get_rows()

    def after_error(self):
        if not self.connection.is_connected() or self.connection.unread_result:
            self.connection.reconnect()

    def hits(self):
        self.after_error()
        self.connection.cmd_query('SELECT COUNT(*) FROM queryapigate_hits')
        return int(self.connection.get_rows()[0][0][0])


class MariaDBGeneratedTests(MySQLGeneratedTests):
    VARIABLE = 'QUERYAPIGATE_IT_MARIADB'


class _SecondLock:
    """With the guard's own check out of the way, the driver still runs one statement."""
    SEVERAL = ('SELECT 1 AS a; COMMIT; DELETE FROM queryapigate_lock; SELECT 1 AS a',
               'SELECT 1 AS a; DELETE FROM queryapigate_lock')

    def details(self):
        return {**_server(self.VARIABLE), 'db': self.DIALECT, 'active': True}

    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = home.name
        patch = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': home.name, 'QUERYAPIGATE_API_KEY': 'k',
                                             'QUERYAPIGATE_ALLOW_WRITES': '1'})
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(history.flush)
        write_connections({'target': self.details()})
        self.client = create_app().test_client()
        self.run_sql('DROP TABLE IF EXISTS queryapigate_lock')
        self.run_sql('CREATE TABLE queryapigate_lock (id INT)')
        self.run_sql('INSERT INTO queryapigate_lock VALUES (1)')
        self.addCleanup(self.run_sql, 'DROP TABLE IF EXISTS queryapigate_lock')

    def run_sql(self, sql, stream=''):
        return self.client.post('/execute_sql' + stream, headers={'X-API-Key': 'k'},
                                json={'sql': sql, 'connection_name': 'target'})

    def test_one_statement_is_run(self):
        for sql in self.SEVERAL:
            for writes in ('0', '1'):
                for stream in ('', '?stream=true&format=ndjson'):
                    with self.subTest(sql=sql, writes=writes, stream=stream):
                        with mock.patch.object(engine, 'validate_sql', side_effect=lambda text, **_: text), \
                                mock.patch.dict(os.environ, {'QUERYAPIGATE_ALLOW_WRITES': writes}):
                            self.assertNotEqual(self.run_sql(sql, stream).status_code, 200)
                        left = self.run_sql('SELECT id FROM queryapigate_lock')
                        self.assertEqual(left.get_json(), [{'id': 1}])


class DuckDBSecondLockTests(_SecondLock, unittest.TestCase):
    DIALECT = 'duckdb'

    def details(self):
        try:
            import duckdb
        except ImportError:
            self.skipTest("the 'duckdb' package isn't installed")
        path = os.path.join(self.home, 'lock.duckdb')
        duckdb.connect(path).close()
        return {'db': 'duckdb', 'database': path, 'active': True}


class PostgresSecondLockTests(_SecondLock, unittest.TestCase):
    DIALECT, VARIABLE = 'postgres', 'QUERYAPIGATE_IT_POSTGRES'

    def test_a_session_that_reads_backslashes_otherwise(self):
        """standard_conforming_strings off makes 'it\\'s' one string, so text that could be either is refused."""
        self.run_sql("ALTER ROLE CURRENT_USER SET standard_conforming_strings = off")
        self.addCleanup(self.run_sql, 'ALTER ROLE CURRENT_USER RESET standard_conforming_strings')
        write_connections({'target': {**self.details(), 'application_name': 'other'}})
        refused = self.run_sql(r"SELECT 'a\' AS a, ' ; DELETE FROM queryapigate_lock --'")
        self.assertEqual((refused.status_code, refused.get_json()['code']), (400, 'sql_unreadable'))
        self.assertEqual(self.run_sql(r"SELECT 'a\\b' AS a").status_code, 200)


class MySQLSecondLockTests(_SecondLock, unittest.TestCase):
    DIALECT, VARIABLE = 'mysql', 'QUERYAPIGATE_IT_MYSQL'

    def test_a_session_that_reads_quotes_otherwise(self):
        """The server's own setting, as the whole server would have it."""
        before = self.run_sql('SELECT @@GLOBAL.sql_mode AS mode').get_json()[0]['mode']
        self.addCleanup(self.run_sql, f"SET GLOBAL sql_mode = '{before}'")
        self.run_sql("SET GLOBAL sql_mode = 'NO_BACKSLASH_ESCAPES'")
        pool.close_pooled_connections()
        answer = self.run_sql(r"SELECT '\' ; DELETE FROM queryapigate_lock; -- '")
        self.assertEqual((answer.status_code, answer.get_json()['code']), (400, 'sql_unreadable'))
        self.assertEqual(self.run_sql(r"SELECT 'a\b' AS a").get_json(), [{'a': r'a\b'}])


class MariaDBSecondLockTests(MySQLSecondLockTests):
    VARIABLE = 'QUERYAPIGATE_IT_MARIADB'


if __name__ == '__main__':
    unittest.main()
