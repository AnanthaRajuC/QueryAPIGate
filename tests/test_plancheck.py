"""A saved query's plan, checked (experimental, production-test gap 4): POST /api/v1/queries/<name>/versions/<v>/plan
runs EXPLAIN - never the query - and says where the plan reads a big table whole, sorts one, or leaves an index unused.
The analysis is tested on plans PostgreSQL 16, MySQL 8.4 and MariaDB 11 gave; the route on SQLite (not checked) and,
with QUERYAPIGATE_TEST_DATABASE_URL, on a real PostgreSQL."""
import json
import os
import sqlite3
import tempfile
import unittest
from unittest import mock
from urllib.parse import urlsplit

from queryapigate import create_app, history, plancheck
from queryapigate.errors import ApiError
from queryapigate.formats import ResultSetDTO
from tests import TEST_DATABASE_URL
from tests.helpers import write_connections

ADMIN = {'X-API-Key': 'admin-key'}


class SampleValueTests(unittest.TestCase):
    def test_default_then_example_then_enum_then_a_value_of_its_type(self):
        sql = ('SELECT 1 WHERE a = :a AND b = :b AND c = :c AND d = :d AND e = :e AND f = :f AND g = :g AND h = :h '
               'AND i IN (:i) AND j IN (:j) AND k = :k')
        self.assertEqual(plancheck.sample_values({
            'a': {'type': 'int', 'default': 7, 'example': 8},
            'b': {'type': 'str', 'example': 'ACME'},
            'c': {'type': 'str', 'enum': ['open', 'closed']},
            'd': {'type': 'int'},
            'e': {'type': 'float'},
            'f': {'type': 'str'},
            'g': {'type': 'bool'},
            'h': {'type': 'int', 'min': 100},
            'i': {'type': 'list', 'items': 'int'},
            'j': {'type': 'list', 'items': 'str', 'enum': ['x', 'y']},
        }, sql), {'a': 7, 'b': 'ACME', 'c': 'open', 'd': 1, 'e': 1.0, 'f': 'x', 'g': True, 'h': 100, 'i': (1,),
                  'j': ('x',), 'k': '1'})

    def test_never_null(self):
        values = plancheck.sample_values({'a': {'type': 'str', 'required': False}}, 'SELECT :a')
        self.assertEqual(values, {'a': 'x'})


def _result(columns, rows):
    return ResultSetDTO(rows, columns)


class PostgresAnalysisTests(unittest.TestCase):
    """The plans are PostgreSQL 16's EXPLAIN (FORMAT JSON) of a 50,000-row table with a primary key on id."""

    def analyze(self, plan, sizes=None):
        sizes = sizes or {'plan_big': 50_000}

        def run(sql, connection_name, values):
            if sql.startswith('EXPLAIN'):
                return _result(['QUERY PLAN'], [[[{'Plan': plan}]]])
            return _result(['reltuples'], [[sizes.get(values['table'], -1)]])
        with mock.patch.object(plancheck, '_run', side_effect=run) as calls:
            _, findings = plancheck._postgres('SELECT ...', 'pg', {}, plancheck.ROWS)
        return findings, calls

    @staticmethod
    def scan(relation='plan_big', **extra):
        return {'Node Type': 'Seq Scan', 'Relation Name': relation, 'Schema': 'public', 'Plan Rows': 250, **extra}

    def test_a_filter_on_a_big_table_is_a_full_scan(self):
        findings, _ = self.analyze({'Node Type': 'Limit', 'Plans': [self.scan(Filter="(code = 'x'::text)")]})
        self.assertEqual([(f['kind'], f['table'], f['rows']) for f in findings], [('full_scan', 'public.plan_big',
                                                                                     50_000)])
        self.assertIn("keeping rows where (code = 'x'::text) - an index on what it filters by", findings[0]['message'])

    def test_a_page_of_a_whole_table_is_not(self):
        findings, calls = self.analyze({'Node Type': 'Limit', 'Plans': [self.scan()]})
        self.assertEqual(findings, [])
        self.assertEqual(calls.call_count, 1)  # its size wasn't even needed

    def test_a_big_sort_and_the_scan_under_it(self):
        findings, _ = self.analyze({'Node Type': 'Limit', 'Plans': [
            {'Node Type': 'Sort', 'Sort Key': ['plan_big.code'], 'Plans': [self.scan(**{'Plan Rows': 50_000})]}]})
        self.assertEqual([f['kind'] for f in findings], ['big_sort', 'full_scan'])
        self.assertIn('by plan_big.code', findings[0]['message'])
        self.assertNotIn('filters by', findings[1]['message'])

    def test_small_tables_and_index_scans_are_not_findings(self):
        findings, _ = self.analyze({'Node Type': 'Limit', 'Plans': [
            {'Node Type': 'Nested Loop', 'Plans': [
                self.scan('small', Filter='(x = 1)'),
                {'Node Type': 'Index Scan', 'Relation Name': 'plan_big', 'Schema': 'public', 'Plan Rows': 1}]}]},
            {'plan_big': 50_000, 'small': 20})
        self.assertEqual(findings, [])

    def test_a_table_never_analyzed_counts_as_big(self):
        findings, _ = self.analyze({'Node Type': 'Limit', 'Plans': [self.scan('fresh', Filter='(x = 1)')]})
        self.assertEqual(findings[0]['rows'], None)
        self.assertIn('never analyzed', findings[0]['message'])

    def test_each_table_size_is_looked_up_once(self):
        _, calls = self.analyze({'Node Type': 'Hash Join', 'Plans': [
            self.scan(Filter='(a = 1)'), {'Node Type': 'Hash', 'Plans': [self.scan(Filter='(b = 1)')]}]})
        self.assertEqual(calls.call_count, 2)


class MysqlAnalysisTests(unittest.TestCase):
    """The rows are MySQL 8.4's EXPLAIN FORMAT=TRADITIONAL (MariaDB's EXPLAIN has the same columns, without
    partitions and filtered) of plan_big (50,000 rows; utf8mb3 code, indexed) and plan_other (utf8mb4 code)."""
    COLUMNS = ['id', 'select_type', 'table', 'partitions', 'type', 'possible_keys', 'key', 'key_len', 'ref', 'rows',
               'filtered', 'Extra']

    def analyze(self, rows, version='8.4.7'):
        sent = []

        def run(sql, connection_name, values):
            sent.append(sql)
            if sql == 'SELECT VERSION()':
                return _result(['VERSION()'], [[version]])
            return _result(self.COLUMNS, rows)
        with mock.patch.object(plancheck, '_run', side_effect=run):
            plan, findings = plancheck._mysql('SELECT ...', 'my', {}, plancheck.ROWS)
        return plan, findings, sent

    def test_a_filter_read_whole(self):
        _, findings, sent = self.analyze(
            [[1, 'SIMPLE', 'plan_big', None, 'ALL', None, None, None, None, 49260, 10.0, 'Using where']])
        self.assertEqual([(f['kind'], f['table'], f['rows']) for f in findings], [('full_scan', 'plan_big', 49260)])
        self.assertEqual(sent[1], 'EXPLAIN FORMAT=TRADITIONAL SELECT ...')

    def test_mariadb_gets_plain_explain(self):
        _, _, sent = self.analyze([], version='11.4.5-MariaDB-ubu2404')
        self.assertEqual(sent[1], 'EXPLAIN SELECT ...')

    def test_a_join_that_reads_a_whole_index(self):
        _, findings, _ = self.analyze([
            [1, 'SIMPLE', 'o', None, 'const', 'PRIMARY', 'PRIMARY', '4', 'const', 1, 100.0, None],
            [1, 'SIMPLE', 'b', None, 'index', 'code', 'code', '123', None, 49260, 10.0, 'Using where; Using index']])
        self.assertEqual([f['kind'] for f in findings], ['full_index_scan'])
        self.assertIn('character set or collation', findings[0]['message'])

    def test_a_sort_of_a_whole_table(self):
        _, findings, _ = self.analyze(
            [[1, 'SIMPLE', 'plan_big', None, 'ALL', None, None, None, None, 49260, 100.0, 'Using filesort']])
        self.assertEqual([f['kind'] for f in findings], ['full_scan', 'big_sort'])

    def test_an_index_left_unused_and_a_temporary_table(self):
        _, findings, _ = self.analyze([[1, 'SIMPLE', 'plan_big', None, 'ALL', 'code', None, None, None, 49260, 50.0,
                                        'Using where; Using temporary']])
        self.assertEqual([f['kind'] for f in findings], ['full_scan', 'index_unused', 'temporary_table'])

    def test_a_page_of_a_whole_table_and_small_tables_are_not_findings(self):
        _, findings, _ = self.analyze([
            [1, 'SIMPLE', 'plan_big', None, 'ALL', None, None, None, None, 49260, 100.0, None],
            ])
        self.assertEqual(findings, [])
        _, findings, _ = self.analyze([
            [1, 'SIMPLE', 'small', None, 'ALL', None, None, None, None, 20, 10.0, 'Using where; Using filesort']])
        self.assertEqual(findings, [])


class EndpointTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
                                               'QUERYAPIGATE_ALLOW_WRITES': 'true'})
        patcher.start()
        self.addCleanup(patcher.stop)
        data = os.path.join(self.tmp.name, 'data.db')
        sqlite3.connect(data).execute('CREATE TABLE film (id INTEGER PRIMARY KEY, title TEXT)').connection.close()
        write_connections({'films': {'db': 'sqlite', 'database': data, 'active': True}})
        self.client = create_app().test_client()
        self.addCleanup(history.flush)

    def save(self, name, sql):
        res = self.client.post('/api/v1/queries', headers=ADMIN, json={
            'name': name, 'sql': sql, 'connection_name': 'films', 'description': 'x'})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))

    def test_another_connection_type_answers_that_it_isnt_checked(self):
        self.save('films', 'SELECT id FROM film WHERE title = :title')
        res = self.client.post('/api/v1/queries/films/versions/1/plan', headers=ADMIN)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual(body['error'], 'Plans are checked on PostgreSQL and MySQL connections, not sqlite')
        self.assertEqual((body['query'], body['version'], body['dialect'], body['findings'], body['rows']),
                         ('films', 1, 'sqlite', [], 10_000))

    def test_a_write_an_unknown_version_and_a_bad_rows(self):
        self.save('films', 'SELECT id FROM film')
        self.save('wipe', 'DELETE FROM film')
        with mock.patch.object(plancheck, 'DIALECTS', ('sqlite',)):
            res = self.client.post('/api/v1/queries/wipe/versions/1/plan', headers=ADMIN)
        self.assertEqual((res.status_code, res.get_json()['code']), (400, 'not_checked'))
        res = self.client.post('/api/v1/queries/films/versions/9/plan', headers=ADMIN)
        self.assertEqual((res.status_code, res.get_json()['code']), (404, 'version_not_found'))
        for rows in ('0', 'x', '-1'):
            res = self.client.post(f'/api/v1/queries/films/versions/1/plan?rows={rows}', headers=ADMIN)
            self.assertEqual(res.status_code, 400, rows)

    def test_a_database_error_is_the_checks_error_not_a_500(self):
        self.save('films', 'SELECT id FROM film')
        with mock.patch.object(plancheck, 'DIALECTS', ('sqlite',)), \
                mock.patch.object(plancheck, '_mysql', side_effect=ApiError('An error occurred', 500,
                                                                             detail='no such table: film\nmore')):
            body = self.client.post('/api/v1/queries/films/versions/1/plan', headers=ADMIN).get_json()
        self.assertEqual(body['error'], 'An error occurred: no such table: film')

    def test_a_mongo_query_isnt_checked(self):
        with self.assertRaises(ApiError) as caught:
            plancheck.check({'query_type': 'mongo', 'mongo': {}, 'connection_name': 'm'})
        self.assertEqual(caught.exception.code, 'not_checked')

    def cli(self, *args):
        import contextlib
        import io

        from queryapigate import cli
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(['check-plans', *args, '--home', self.tmp.name])
        return code, out.getvalue(), err.getvalue()

    def test_the_cli_checks_every_published_query(self):
        self.save('films', 'SELECT id FROM film')
        self.assertEqual(self.client.post('/api/v1/queries/films/publish', headers=ADMIN,
                                          json={'version': 1}).status_code, 200)
        self.save('draft', 'SELECT id FROM film')
        code, out, _ = self.cli()
        self.assertEqual(code, 0)
        self.assertIn('films v1: not checked - Plans are checked on PostgreSQL and MySQL connections, not sqlite', out)
        self.assertNotIn('draft', out)
        self.assertIn('1 checked, 0 with findings, 0 failed.', out)

        found = {'kind': 'full_scan', 'table': 'film', 'rows': 50_000, 'message': 'reads film whole'}
        answer = {'dialect': 'postgres', 'checked_at': 'now', 'rows': 5, 'values': {}, 'findings': [found],
                  'plan': [{}], 'error': None}
        with mock.patch.object(plancheck, 'check', return_value=answer) as check:
            code, out, _ = self.cli('--rows', '5')
            self.assertEqual(check.call_args.args[1], 5)
            self.assertEqual(code, 0)
            self.assertIn('films v1: 1 finding(s)\n  full_scan: reads film whole', out)
            self.assertEqual(self.cli('--fail-on-findings')[0], 1)
            code, out, _ = self.cli('--json')
            self.assertEqual(json.loads(out), [{'query': 'films', 'version': 1, 'dialect': 'postgres',
                                                'checked_at': 'now', 'rows': 5, 'values': {}, 'findings': [found],
                                                'error': None}])
        with mock.patch.object(plancheck, 'check', return_value={**answer, 'findings': [], 'error': 'boom'}):
            self.assertEqual(self.cli()[0], 1)  # the database's own error: the check failed
        code, _, err = self.cli('nope')
        self.assertEqual(code, 1)
        self.assertIn('nope has no published version', err)
        with self.assertRaises(SystemExit):
            with mock.patch('sys.stderr'):
                self.cli('--rows', '0')


@unittest.skipUnless(TEST_DATABASE_URL, 'set QUERYAPIGATE_TEST_DATABASE_URL to run')
class PostgresEndpointTests(unittest.TestCase):
    """The route end to end on a real PostgreSQL: a table of 20,000 rows, in a schema of its own."""
    SCHEMA = 'qag_plan_check'

    @classmethod
    def setUpClass(cls):
        import psycopg2
        cls.raw = psycopg2.connect(TEST_DATABASE_URL)
        cls.raw.autocommit = True
        with cls.raw.cursor() as cursor:
            cursor.execute(f'DROP SCHEMA IF EXISTS {cls.SCHEMA} CASCADE; CREATE SCHEMA {cls.SCHEMA}; '
                           f'CREATE TABLE {cls.SCHEMA}.orders (id int PRIMARY KEY, customer text, total int); '
                           f"INSERT INTO {cls.SCHEMA}.orders SELECT n, 'c' || (n % 500), n FROM "
                           'generate_series(1, 20000) n; '
                           f'ANALYZE {cls.SCHEMA}.orders')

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

    def check(self, name, sql, parameters=None, rows=None):
        res = self.client.post('/api/v1/queries', headers=ADMIN, json={
            'name': name, 'sql': sql, 'parameters': parameters or {}, 'connection_name': 'pg', 'description': 'x'})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        path = f'/api/v1/queries/{name}/versions/1/plan' + (f'?rows={rows}' if rows else '')
        res = self.client.post(path, headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        return res.get_json()

    def test_what_reads_or_sorts_the_table_and_what_doesnt(self):
        orders = f'{self.SCHEMA}.orders'
        body = self.check('by_customer', f'SELECT id FROM {orders} WHERE customer = :customer',
                          {'customer': {'type': 'str', 'example': 'c7'}})
        self.assertEqual(body['values'], {'customer': 'c7'})
        self.assertEqual([(f['kind'], f['table']) for f in body['findings']], [('full_scan', orders)])
        self.assertEqual(body['plan'][0]['Plan']['Node Type'], 'Limit')
        self.assertEqual(self.check('by_id', f'SELECT * FROM {orders} WHERE id = :id', {'id': {'type': 'int'}})
                         ['findings'], [])
        self.assertEqual(self.check('page', f'SELECT * FROM {orders}')['findings'], [])
        self.assertEqual({f['kind'] for f in self.check('sorted', f'SELECT * FROM {orders} ORDER BY total')
                          ['findings']}, {'big_sort', 'full_scan'})
        self.assertEqual(self.check('in_ids', f'SELECT * FROM {orders} WHERE id IN (:ids)',
                                    {'ids': {'type': 'list', 'items': 'int'}})['findings'], [])
        # a bigger threshold: 20,000 rows isn't big
        self.assertEqual(self.check('by_customer_2', f'SELECT id FROM {orders} WHERE customer = :customer',
                                    {'customer': {'type': 'str'}}, rows=50_000)['findings'], [])

    def test_a_missing_table_is_the_checks_error(self):
        body = self.check('missing', f'SELECT * FROM {self.SCHEMA}.nope')
        self.assertIn('does not exist', body['error'])
        self.assertEqual((body['findings'], body['plan']), ([], None))


if __name__ == '__main__':
    unittest.main()
