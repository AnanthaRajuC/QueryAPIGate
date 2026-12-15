"""Tests for queryapigate.sqlflow: best-effort table/join extraction via sqlglot - always degrades to
an `error` string instead of raising, since this only feeds a visualization, never the execution path."""
import unittest
from unittest import mock

from queryapigate import sqlflow


class ExtractFlowTests(unittest.TestCase):
    def test_single_table(self):
        result = sqlflow.extract_flow('SELECT id, name FROM customers WHERE status = :status', 'postgres')
        self.assertEqual(result['tables'], ['customers'])
        self.assertEqual(result['joins'], [])
        self.assertIsNone(result['error'])
        self.assertIsNotNone(result['formatted'])

    def test_inner_and_left_join_with_condition_and_order(self):
        sql = ('SELECT a.id FROM orders a '
               'JOIN customers b ON a.customer_id = b.id '
               'LEFT JOIN regions r ON b.region_id = r.id')
        result = sqlflow.extract_flow(sql, 'mysql')
        self.assertEqual(result['tables'], ['orders', 'customers', 'regions'])
        self.assertEqual(result['joins'], [
            {'left': 'orders', 'right': 'customers', 'type': 'JOIN', 'on': 'a.customer_id = b.id'},
            {'left': 'customers', 'right': 'regions', 'type': 'LEFT JOIN', 'on': 'b.region_id = r.id'},
        ])
        self.assertIsNone(result['error'])

    def test_sources_keep_each_tables_schema_and_catalog_and_leave_out_ctes(self):
        sql = ('WITH recent AS (SELECT * FROM sales.orders WHERE day > :since) '
               'SELECT * FROM recent JOIN crm.customers c ON c.id = recent.customer_id '
               'JOIN regions r ON r.id = c.region_id')
        result = sqlflow.extract_flow(sql, 'mysql')
        self.assertEqual(result['sources'], [
            {'catalog': None, 'schema': 'sales', 'table': 'orders'},
            {'catalog': None, 'schema': 'crm', 'table': 'customers'},
            {'catalog': None, 'schema': None, 'table': 'regions'},
        ])
        self.assertIn('recent', result['tables'])  # `tables` stays as it was: every name, bare

    def test_sources_name_trinos_catalogs(self):
        sql = 'SELECT * FROM hive.web.events e JOIN iceberg.crm.customers c ON c.id = e.customer_id'
        self.assertEqual(sqlflow.extract_flow(sql, 'trino')['sources'], [
            {'catalog': 'hive', 'schema': 'web', 'table': 'events'},
            {'catalog': 'iceberg', 'schema': 'crm', 'table': 'customers'},
        ])

    def test_bound_and_legacy_placeholders_do_not_break_parsing(self):
        result = sqlflow.extract_flow('SELECT * FROM t WHERE a = :x AND b = {y}', 'sqlite')
        self.assertEqual(result['tables'], ['t'])
        self.assertIsNone(result['error'])
        self.assertIsNone(result['formatted'])  # the {y} legacy placeholder rules out pretty-printing

    def test_unsupported_dialect_returns_a_graceful_error(self):
        result = sqlflow.extract_flow('SELECT * FROM t', 'h2')
        self.assertEqual(result, {'tables': [], 'sources': [], 'joins': [], 'formatted': None,
                                  'error': "SQL analysis isn't available for 'h2' connections"})

    def test_jdbc_and_mongo_are_also_unsupported(self):
        for dialect in ('jdbc', 'mongo'):
            self.assertIsNotNone(sqlflow.extract_flow('SELECT * FROM t', dialect)['error'])

    def test_malformed_sql_returns_a_graceful_error_not_a_raise(self):
        result = sqlflow.extract_flow('SELEC BAD SQL(((', 'postgres')
        self.assertEqual(result, {'tables': [], 'sources': [], 'joins': [], 'formatted': None,
                                  'error': 'Could not analyze this query'})

    def test_missing_sqlglot_degrades_gracefully(self):
        with mock.patch.dict('sys.modules', {'sqlglot': None}):
            result = sqlflow.extract_flow('SELECT * FROM t', 'postgres')
        self.assertEqual(result, {'tables': [], 'sources': [], 'joins': [], 'formatted': None,
                                  'error': 'sqlglot is not installed'})


class DescribeFlowTests(unittest.TestCase):
    """describe_flow(): what the SQL does with what it reads - checked on sqlglot 25.2 and 30 in CI, which differ in
    how much they qualify without a schema."""

    TOP = ('SELECT * FROM (SELECT f.title, f.category, COUNT(*) AS rentals, RANK() OVER (ORDER BY COUNT(*) DESC) '
           'AS rank FROM rental r JOIN film f ON f.film_id = r.film_id WHERE (:category IS NULL OR f.category = '
           ':category) GROUP BY f.film_id) WHERE rank <= :top_n ORDER BY rank, title')

    def setUp(self):
        sqlflow._detail_cached.cache_clear()

    def test_columns_read_from_each_table_through_a_subquery(self):
        flow = sqlflow.describe_flow(self.TOP, 'sqlite')
        self.assertEqual(flow['tables'], ['rental', 'film'])  # extract_flow's answer is all still there
        self.assertEqual(flow['columns'], [{'table': 'film', 'columns': ['title', 'category', 'film_id']},
                                           {'table': 'rental', 'columns': ['film_id']}])
        self.assertEqual(flow['clauses'], ['SUBQUERY', 'JOIN', 'WHERE', 'GROUP BY', 'WINDOW', 'ORDER BY'])

    def test_where_each_parameter_is_used_as_written(self):
        self.assertEqual(sqlflow.describe_flow(self.TOP, 'sqlite')['parameters'], [
            {'name': 'category', 'clause': 'WHERE', 'text': ':category IS NULL'},
            {'name': 'category', 'clause': 'WHERE', 'text': 'f.category = :category'},
            {'name': 'top_n', 'clause': 'WHERE', 'text': 'rank <= :top_n'},
        ])

    def test_result_columns_traced_to_their_sources_or_what_computes_them(self):
        self.assertEqual(sqlflow.describe_flow(self.TOP, 'sqlite')['outputs'], [
            {'name': 'title', 'sources': ['film.title'], 'expression': None},
            {'name': 'category', 'sources': ['film.category'], 'expression': None},
            {'name': 'rentals', 'sources': [], 'expression': 'COUNT(*)'},
            {'name': 'rank', 'sources': [], 'expression': 'RANK() OVER (ORDER BY COUNT(*) DESC)'},
        ])

    def test_a_lone_tables_bare_columns_and_a_computed_alias_in_group_by(self):
        # sqlglot 30 leaves a lone table's columns bare, and refuses `GROUP BY month` without a schema
        flow = sqlflow.describe_flow("SELECT strftime('%Y-%m', day) AS month, SUM(amount) AS total FROM sales "
                                     'WHERE day >= :since GROUP BY month', 'sqlite')
        self.assertEqual(flow['columns'], [{'table': 'sales', 'columns': ['day', 'amount']}])
        self.assertEqual([(o['name'], o['sources']) for o in flow['outputs']],
                         [('month', ['sales.day']), ('total', ['sales.amount'])])
        self.assertEqual(flow['parameters'], [{'name': 'since', 'clause': 'WHERE', 'text': 'day >= :since'}])

    def test_ctes_limits_and_having_in_every_dialect(self):
        sql = ('WITH recent AS (SELECT o.customer_id, o.total FROM sales.orders o WHERE o.created_at >= :since) '
               'SELECT c.name, SUM(r.total) AS spent FROM recent r JOIN customers c ON c.id = r.customer_id '
               "WHERE c.region IN (:region, 'EU') GROUP BY c.name HAVING SUM(r.total) > :min "
               'ORDER BY spent DESC LIMIT :n')
        for dialect in ('postgres', 'mysql', 'sqlite', 'duckdb', 'clickhouse', 'trino'):
            with self.subTest(dialect=dialect):
                flow = sqlflow.describe_flow(sql, dialect)
                self.assertEqual(flow['ctes'], [{'name': 'recent', 'reads': ['orders']}])
                self.assertEqual(flow['reads'], ['recent', 'customers'])
                self.assertEqual([(p['name'], p['clause']) for p in flow['parameters']],
                                 [('since', 'WHERE'), ('region', 'WHERE'), ('min', 'HAVING'), ('n', 'LIMIT')])
                self.assertEqual(flow['outputs'][1]['sources'], ['orders.total'])
                self.assertIn('LIMIT', flow['clauses'])

    def test_a_union_traces_each_column_to_both_sides(self):
        flow = sqlflow.describe_flow('SELECT id, email FROM users WHERE id = :id UNION ALL '
                                     'SELECT id, email FROM admins WHERE id = :id', 'postgres')
        self.assertEqual(flow['outputs'][1], {'name': 'email', 'sources': ['users.email', 'admins.email'],
                                              'expression': None})
        self.assertEqual(flow['parameters'], [{'name': 'id', 'clause': 'WHERE', 'text': 'id = :id'}])  # once
        self.assertIn('UNION', flow['clauses'])

    def test_each_join_is_to_the_table_its_condition_names(self):
        sql = ('SELECT r.id FROM rental r JOIN film f ON f.film_id = r.film_id '
               'JOIN customer c ON c.customer_id = r.customer_id JOIN store s USING (store_id)')
        self.assertEqual([(j['left'], j['right']) for j in sqlflow.describe_flow(sql, 'postgres')['joins']],
                         [('rental', 'film'), ('rental', 'customer'), ('customer', 'store')])  # USING: as it was
        # extract_flow() itself keeps the table before it
        self.assertEqual(sqlflow.extract_flow(sql, 'postgres')['joins'][1]['left'], 'film')

    def test_a_legacy_brace_placeholder_is_a_parameter_too(self):
        self.assertEqual(sqlflow.describe_flow('SELECT a FROM t WHERE b = {x}', 'sqlite')['parameters'],
                         [{'name': 'x', 'clause': 'WHERE', 'text': 'b = :x'}])

    def test_what_cant_be_analyzed_has_every_part_empty(self):
        for sql, dialect in (('SELECT * FROM t', 'h2'), ('SELEC BAD SQL(((', 'postgres')):
            with self.subTest(dialect=dialect):
                flow = sqlflow.describe_flow(sql, dialect)
                self.assertIsNotNone(flow['error'])
                for part in ('columns', 'parameters', 'outputs', 'ctes', 'reads', 'clauses', 'changes'):
                    self.assertEqual(flow[part], [])

    def changes(self, sql, dialect='postgres'):
        return sqlflow.describe_flow(sql, dialect)['changes']

    def test_an_insert_says_what_goes_into_each_column(self):
        sql = ("INSERT INTO crm.customer (id, email, country) VALUES (:id, lower(:email), 'India') "
               'ON CONFLICT (id) DO UPDATE SET email = :email RETURNING id')
        for dialect in ('postgres', 'sqlite', 'duckdb'):
            with self.subTest(dialect=dialect):
                self.assertEqual(self.changes(sql, dialect), [{
                    'operation': 'INSERT', 'cte': None, 'schema': 'crm', 'table': 'customer',
                    'rows': 1, 'gives': ['id'],
                    'columns': [{'name': 'id', 'value': ':id', 'parameters': ['id'], 'sources': []},
                                {'name': 'email', 'value': 'LOWER(:email)', 'parameters': ['email'], 'sources': []},
                                {'name': 'country', 'value': "'India'", 'parameters': [], 'sources': []}],
                    'where': [],
                    'conflict': {'text': 'ON CONFLICT(id) DO UPDATE SET email = :email', 'parameters': ['email']}}])
        self.assertEqual({(p['name'], p['clause']) for p in sqlflow.describe_flow(sql, 'postgres')['parameters']},
                         {('id', 'VALUES'), ('email', 'VALUES'), ('email', 'ON CONFLICT')})

    def test_an_insert_from_a_select_traces_each_column(self):
        change, = self.changes('INSERT INTO tag (name, n) SELECT f.category || :suffix, minutes FROM film f')
        self.assertEqual([(c['name'], c['value'], c['parameters'], c['sources']) for c in change['columns']],
                         [('name', 'f.category || :suffix', ['suffix'], ['film.category']),
                          ('n', 'minutes', [], ['film.minutes'])])
        self.assertIsNone(change['rows'])

    def test_an_insert_that_names_no_columns_or_copies_every_one(self):
        change, = self.changes('INSERT INTO t VALUES (:a, 1), (:b, 2)')
        self.assertEqual([(c['name'], c['value']) for c in change['columns']], [(None, ':a'), (None, '1')])
        self.assertEqual(change['rows'], 2)
        change, = self.changes('INSERT INTO t (a) SELECT * FROM u')
        self.assertEqual(change['columns'], [{'name': 'a', 'value': None, 'parameters': [], 'sources': []}])

    def test_an_update_and_a_delete_say_which_rows(self):
        change, = self.changes('UPDATE film SET (a, b) = (:a, 2), n = n + :n FROM shop '
                               'WHERE film.shop = shop.id AND (shop.x = :x OR shop.y = 1)')
        self.assertEqual([(c['name'], c['value'], c['parameters']) for c in change['columns']],
                         [('a', ':a', ['a']), ('b', '2', []), ('n', 'n + :n', ['n'])])
        self.assertEqual([(w['text'], w['parameters']) for w in change['where']],
                         [('film.shop = shop.id', []), ('shop.x = :x OR shop.y = 1', ['x'])])
        change, = self.changes('DELETE FROM film WHERE id = :id', 'mysql')
        self.assertEqual((change['operation'], change['where']),
                         ('DELETE', [{'text': 'id = :id', 'parameters': ['id'], 'sources': ['film.id']}]))
        self.assertEqual(self.changes('DELETE FROM film')[0]['where'], [])  # every row

    def test_a_writable_cte_comes_before_the_statement_that_reads_it(self):
        first, second = self.changes('WITH p AS (INSERT INTO person (name) VALUES (:name) RETURNING id) '
                                     "INSERT INTO contact (person_id, kind) SELECT p.id, 'phone' FROM p")
        self.assertEqual((first['cte'], first['table'], first['gives']), ('p', 'person', ['id']))
        self.assertEqual((second['cte'], second['columns'][0]['sources']), (None, ['p.id']))
        only, = self.changes('WITH p AS (INSERT INTO person (name) VALUES (:name) RETURNING id) SELECT id FROM p')
        self.assertEqual(only['cte'], 'p')

    def test_changes_are_read_where_the_rest_is_not(self):
        flow = sqlflow.describe_flow('SELECT id FROM FINAL TABLE (INSERT INTO t (n) VALUES (:n))', 'h2')
        self.assertIsNotNone(flow['error'])
        change, = flow['changes']
        self.assertEqual((change['table'], change['columns'][0]['parameters'], change['gives']), ('t', ['n'], ['id']))
        change, = self.changes('INSERT INTO t (n) OUTPUT INSERTED.id VALUES (:n)', 'jdbc')  # SQL Server
        self.assertEqual((change['table'], change['gives']), ('t', ['id']))
        self.assertEqual(self.changes('MERGE INTO t VALUES ((', 'jdbc'), [])

    def test_a_steps_changes_name_its_values_as_written(self):
        flow = sqlflow.describe_steps([
            {'name': 'person', 'sql': 'INSERT INTO person (name) VALUES (:name) RETURNING id'},
            {'name': 'contacts', 'for_each': 'contacts', 'as': 'c',
             'sql': 'INSERT INTO contact (person_id, kind) VALUES (:person.id, upper(:c.kind))'}], 'sqlite')
        self.assertEqual([(c['name'], c['value'], c['parameters']) for c in flow['steps'][1]['changes'][0]['columns']],
                         [('person_id', ':person.id', ['person.id']), ('kind', 'UPPER(:c.kind)', ['c.kind'])])
        self.assertEqual(flow['changes'], [])  # the top level has no detail of its own

    def test_one_part_that_fails_leaves_the_rest(self):
        with mock.patch.object(sqlflow, '_outputs', side_effect=RecursionError):
            flow = sqlflow.describe_flow('SELECT a FROM t WHERE b = :x', 'postgres')
        self.assertEqual(flow['outputs'], [])
        self.assertEqual(flow['columns'], [{'table': 't', 'columns': ['a', 'b']}])

    def test_cached_answers_are_not_shared(self):
        first = sqlflow.describe_flow('SELECT a FROM t', 'postgres')
        first['columns'][0]['columns'].append('changed')
        self.assertEqual(sqlflow.describe_flow('SELECT a FROM t', 'postgres')['columns'],
                         [{'table': 't', 'columns': ['a']}])


class PrettyPrintTests(unittest.TestCase):
    def test_formats_and_round_trips_a_bound_parameter(self):
        result = sqlflow.pretty_print('SELECT id FROM t WHERE a = :status', 'postgres')
        self.assertIn('SELECT', result)
        self.assertIn(':status', result)
        self.assertIn('\n', result)

    def test_a_bound_parameter_stays_as_written_in_every_dialect(self):
        # each dialect prints a placeholder its own way ($status, {status: }, %(status)s) - none of which binds
        for dialect in ('postgres', 'mysql', 'sqlite', 'duckdb', 'clickhouse', 'trino'):
            with self.subTest(dialect=dialect):
                result = sqlflow.pretty_print("SELECT id FROM t WHERE a = :status AND b = ':kept'", dialect)
                if result is None:  # no formatting (ClickHouse on sqlglot 25.2 can't parse :status) - never a wrong one
                    continue
                self.assertIn('a = :status', result)
                self.assertIn("':kept'", result)
                self.assertNotIn('%(', result)

    def test_unsupported_dialect_returns_none(self):
        self.assertIsNone(sqlflow.pretty_print('SELECT * FROM t', 'h2'))

    def test_legacy_brace_placeholder_returns_none(self):
        self.assertIsNone(sqlflow.pretty_print('SELECT * FROM t WHERE a = {x}', 'postgres'))

    def test_unparseable_sql_returns_none(self):
        self.assertIsNone(sqlflow.pretty_print('SELEC BAD SQL(((', 'postgres'))

    def test_missing_sqlglot_returns_none(self):
        with mock.patch.dict('sys.modules', {'sqlglot': None}):
            self.assertIsNone(sqlflow.pretty_print('SELECT * FROM t', 'postgres'))


if __name__ == '__main__':
    unittest.main()
