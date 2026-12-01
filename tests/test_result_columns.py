"""Typed result columns (ADR 0034, resultcolumns.py): a saved query's columns and their types, known before it runs -
described when a version is saved, kept beside it, served per caller in /openapi.json, MCP and /catalog, kept by
exports, and compared when a new version changes them. These run on SQLite and DuckDB files; the real-database
conformance test - every engine's kinds, every row fitting its schema - is IntegrationBase's in test_integration.py."""
import json
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import apikeys, create_app, mcp_server, resultcolumns, scope

ADMIN = {'X-API-Key': 'admin-key'}


class MappingTests(unittest.TestCase):
    """Each engine's types, as its driver hands the values over."""

    def test_clickhouse(self):
        for name, kind in (('Nullable(Int64)', 'integer'), ('UInt64', 'integer'), ('Decimal(18, 2)', 'decimal'),
                           ('LowCardinality(Nullable(String))', 'string'), ("DateTime('UTC')", 'timestamptz'),
                           ('DateTime64(3)', 'timestamp'), ('Map(String, UInt8)', 'json'), ('Bool', 'boolean'),
                           ('Array(Nullable(String))', ('array', 'string')), ('Nothing', 'unknown')):
            with self.subTest(name):
                self.assertEqual(resultcolumns._clickhouse_kind(name), kind)
        self.assertEqual(resultcolumns._unwrap('Nullable(LowCardinality(String))', 'Nullable', 'LowCardinality'),
                         ('String', True))

    def test_duckdb_trino_jdbc_sqlite(self):
        self.assertEqual(resultcolumns._duckdb_kind('TIMESTAMP WITH TIME ZONE'), 'timestamptz')
        self.assertEqual(resultcolumns._duckdb_kind('INTEGER[][]'), ('array', ('array', 'integer')))
        self.assertEqual(resultcolumns._duckdb_kind('STRUCT(a INTEGER)'), 'json')
        self.assertEqual(resultcolumns._trino_kind('timestamp(3) with time zone'), 'timestamptz')
        self.assertEqual(resultcolumns._trino_kind('array(varchar)'), ('array', 'string'))
        self.assertEqual(resultcolumns._trino_kind('time(3) with time zone'), 'unknown')
        self.assertEqual(resultcolumns._jdbc_kind('DECIMAL'), 'float')  # JayDeBeApi's float
        self.assertEqual(resultcolumns._jdbc_kind('TIMESTAMP WITH TIME ZONE'), 'unknown')  # a Java object
        for declared, kind in (('INTEGER', 'integer'), ('VARCHAR(10)', 'string'), ('BLOB', 'binary'),
                               ('DOUBLE', 'float'), ('TIMESTAMP', 'string'), ('BOOLEAN', 'integer'),
                               ('DECIMAL(10,2)', 'decimal'), ('', 'unknown')):
            with self.subTest(declared=declared):
                self.assertEqual(resultcolumns._sqlite_kind(declared), kind)

    def test_mysql(self):
        from mysql.connector import FieldType
        self.assertEqual(resultcolumns._mysql_kind(FieldType.TINY, 63), ('integer', 'TINY'))  # BOOLEAN too
        self.assertEqual(resultcolumns._mysql_kind(FieldType.BLOB, 63)[0], 'binary')
        self.assertEqual(resultcolumns._mysql_kind(FieldType.BLOB, 255)[0], 'string')  # TEXT
        self.assertEqual(resultcolumns._mysql_kind(FieldType.JSON, 63)[0], 'string')
        self.assertEqual(resultcolumns._mysql_kind(FieldType.TIME, 63)[0], 'interval')


class SchemaTests(unittest.TestCase):
    RECORD = {'columns': [
        {'name': 'id', 'kind': 'integer', 'db_type': 'int8', 'nullable': False},
        {'name': 'email', 'kind': 'string', 'db_type': 'text', 'nullable': True},
        {'name': 'at', 'kind': 'timestamp', 'db_type': 'timestamp', 'nullable': True},
        {'name': 'tags', 'kind': 'array', 'db_type': 'text[]', 'nullable': True, 'items': 'string'},
        {'name': 'blob', 'kind': 'unknown', 'db_type': None, 'nullable': True}]}

    def test_openapi_and_json_flavours(self):
        schema = resultcolumns.row_schema(self.RECORD, {'email': 'Where to write'})
        self.assertEqual(schema['required'], ['id', 'email', 'at', 'tags', 'blob'])
        self.assertNotIn('additionalProperties', schema)  # open: a result that drifted isn't rejected outright
        self.assertEqual(schema['properties']['id'], {
            'type': 'integer', 'format': 'int64', 'x-queryapigate-kind': 'integer', 'x-queryapigate-db-type': 'int8'})
        self.assertEqual(schema['properties']['email']['description'], 'Where to write')
        self.assertTrue(schema['properties']['email']['nullable'])
        self.assertEqual(schema['properties']['tags']['type'], 'string')  # an array is its JSON text on the wire
        self.assertNotIn('type', schema['properties']['blob'])
        flat = resultcolumns.row_schema(self.RECORD, flavor='json')
        self.assertEqual(flat['properties']['email'], {'type': ['string', 'null']})
        self.assertEqual(flat['properties']['id'], {'type': 'integer', 'format': 'int64'})

    def test_masking_changes_what_a_caller_is_told(self):
        schema = resultcolumns.row_schema(self.RECORD, masked={'id': 'hash', 'email': 'drop', 'at': 'mask',
                                                                'tags': 'null'}, flavor='json')
        self.assertNotIn('email', schema['properties'])
        self.assertEqual(schema['properties']['id']['pattern'], '^[0-9a-f]{16}$')
        self.assertNotIn('type', schema['properties']['at'])  # mask on a non-string: always null
        self.assertIn('Always null', schema['properties']['tags']['description'])
        self.assertIsNone(resultcolumns.row_schema({'columns': []}))

    def test_comparing_versions(self):
        before = {'columns': [{'name': 'a', 'kind': 'integer'}, {'name': 'b', 'kind': 'string'},
                              {'name': 'c', 'kind': 'date', 'nullable': True}]}
        after = {'columns': [{'name': 'c', 'kind': 'date', 'nullable': False}, {'name': 'a', 'kind': 'string'},
                             {'name': 'd', 'kind': 'unknown'}]}
        changes = {(c['column'], c['change']): c for c in resultcolumns.compare(before, after)}
        self.assertTrue(changes[('b', 'removed')]['breaking'])
        self.assertEqual((changes[('a', 'kind')]['from'], changes[('a', 'kind')]['to']), ('integer', 'string'))
        self.assertTrue(changes[('c', 'nullable')]['breaking'])
        self.assertFalse(changes[('d', 'added')]['breaking'])
        self.assertFalse(changes[(None, 'order')]['breaking'])
        self.assertEqual(resultcolumns.compare(None, after), [])
        # an unknown kind on either side isn't a change of kind
        self.assertEqual(resultcolumns.compare({'columns': [{'name': 'x', 'kind': 'unknown'}]},
                                               {'columns': [{'name': 'x', 'kind': 'integer'}]}), [])


class ApiTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = os.path.join(self.tmp.name, 'shop.db')
        conn = sqlite3.connect(self.db)
        conn.execute('CREATE TABLE orders (id INTEGER NOT NULL, email TEXT, amount DECIMAL(10,2), placed TIMESTAMP)')
        conn.executemany('INSERT INTO orders VALUES (?, ?, ?, ?)',
                         [(i, f'u{i}@example.com', i * 1.5, f'2026-12-0{i} 10:00:00') for i in range(1, 4)])
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.app = create_app()
        self.client = self.app.test_client()
        self.post('/api/v1/connections', {'name': 'shop', 'db': 'sqlite', 'database': self.db, 'active': True})

    def post(self, path, body, status=201, headers=ADMIN):
        res = self.client.post(path, json=body, headers=headers)
        self.assertEqual(res.status_code, status, res.get_data(as_text=True))
        return res.get_json()

    def save(self, name='orders', sql='SELECT id, email, amount, placed FROM orders ORDER BY id', status=201,
             **fields):
        return self.post('/api/v1/queries', {'name': name, 'connection_name': 'shop', 'description': 'd', 'sql': sql,
                                             'publish': True, **fields}, status)

    def record(self, name='orders', version=-1):
        detail = self.client.get(f'/api/v1/queries/{name}', headers=ADMIN).get_json()
        return detail['versions'][version]['result_columns']

    def kinds(self, name='orders'):
        return [(c['name'], c['kind']) for c in self.record(name)['columns']]


class DescribeTests(ApiTestCase):
    def test_a_saved_version_is_described(self):
        self.save()
        record = self.record()
        self.assertEqual((record['source'], record['error']), ('describe', None))
        self.assertEqual(self.kinds(), [('id', 'integer'), ('email', 'string'), ('amount', 'decimal'),
                                        ('placed', 'string')])  # SQLite keeps an ISO timestamp as its text
        self.assertTrue(record['columns'][0]['nullable'])  # a view's columns don't carry SQLite's NOT NULL

    def test_parameters_bind_to_null_and_expressions_stay_unknown(self):
        self.save(sql="SELECT id, email || '!' AS shout, :n AS n FROM orders WHERE id = :id AND email <> ':x'",
                  parameters={'id': 'int', 'n': 'int'})
        self.assertEqual(self.kinds(), [('id', 'integer'), ('shout', 'unknown'), ('n', 'unknown')])

    def test_what_cant_be_described_says_why_and_still_saves(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_ALLOW_WRITES': '1'}):
            self.save('fix', sql='UPDATE orders SET email = :e WHERE id = :id', parameters={'e': 'str', 'id': 'int'})
        self.assertIn('writes', self.record('fix')['error'])
        self.save('broken', sql='SELECT nope FROM orders')
        self.assertIn('nope', self.record('broken')['error'])
        self.assertEqual(self.record('broken')['columns'], [])
        self.save('pick', sql='SELECT {col} FROM orders', parameters={'col': {'type': 'str', 'enum': ['id', 'email']}})
        self.assertIn('{col}', self.record('pick')['error'])
        self.save('picked', sql='SELECT {col} FROM orders',
                  parameters={'col': {'type': 'str', 'enum': ['id', 'email'], 'default': 'email'}})
        self.assertEqual(self.kinds('picked'), [('email', 'string')])

    def test_column_types_fill_only_what_is_unknown(self):
        self.save(sql="SELECT id, email || '!' AS shout FROM orders", column_types={'shout': 'string'})
        self.assertEqual(self.kinds(), [('id', 'integer'), ('shout', 'string')])
        self.assertTrue(self.record()['columns'][1]['declared'])
        refused = self.save('wrong', sql='SELECT id FROM orders', column_types={'id': 'string'}, status=400)
        self.assertIn('the database says integer', refused['error'])
        refused = self.save('missing', sql='SELECT id FROM orders', column_types={'nope': 'string'}, status=400)
        self.assertIn('nope', refused['error'])
        self.save('bad', sql='SELECT id FROM orders', column_types={'id': 'number'}, status=400)

    def test_a_refresh_describes_again_audited(self):
        self.save(sql='SELECT * FROM orders')
        conn = sqlite3.connect(self.db)
        conn.execute('ALTER TABLE orders ADD COLUMN note TEXT')
        conn.commit()
        conn.close()
        self.assertNotIn('note', [c['name'] for c in self.record()['columns']])
        detail = self.post('/api/v1/queries/orders/versions/1/describe', {}, 200)
        self.assertIn(('note', 'string'), [(c['name'], c['kind']) for c in detail['versions'][-1]['result_columns']
                                           ['columns']])
        entry = self.client.get('/api/v1/audit?action=describe_query', headers=ADMIN).get_json()['items'][0]
        self.assertEqual(entry['changes']['changes'][0]['change'], 'added')
        self.post('/api/v1/queries/orders/versions/9/describe', {}, 404)

    def test_the_first_run_describes_a_version_saved_without(self):
        head = {'format': 'queryapigate-config', 'format_version': 1}
        self.post('/api/v1/config/apply', {**head, 'queries': [
            {'name': 'filed', 'connection_name': 'shop', 'description': 'd', 'sql': 'SELECT id FROM orders'}]}, 200)
        self.assertIsNone(self.record('filed'))  # configuration as code doesn't describe
        self.assertEqual(self.client.get('/q/filed', headers=ADMIN).status_code, 200)
        self.assertEqual(self.record('filed')['source'], 'run')
        self.assertEqual(self.kinds('filed'), [('id', 'integer')])

    def test_the_cli_describes_what_isnt(self):
        from queryapigate import cli, configcode
        head = {'format': 'queryapigate-config', 'format_version': 1}
        self.post('/api/v1/config/apply', {**head, 'queries': [
            {'name': 'filed', 'connection_name': 'shop', 'description': 'd', 'sql': 'SELECT id FROM orders'}]}, 200)
        self.assertTrue(configcode)
        with mock.patch('sys.stdout') as out:
            self.assertEqual(cli.main(['describe', '--home', self.tmp.name]), 0)
        self.assertIn('filed v1: 1 column(s), 1 typed', ''.join(c.args[0] for c in out.write.call_args_list))
        self.assertEqual(self.record('filed')['source'], 'describe')
        with mock.patch('sys.stdout'), mock.patch('sys.stderr'):
            self.assertEqual(cli.main(['describe', 'nope', '--home', self.tmp.name]), 1)

    def test_a_version_deleted_takes_its_columns(self):
        from queryapigate import db
        self.save()
        self.post('/api/v1/queries/orders/versions', {'sql': 'SELECT id FROM orders', 'connection_name': 'shop',
                                                     'description': 'd', 'publish': True})
        count = lambda: db.connection().execute('SELECT COUNT(*) FROM query_result_columns').fetchone()[0]  # noqa
        self.assertEqual(count(), 2)
        etag = self.client.get('/api/v1/queries/orders', headers=ADMIN).headers['ETag']
        self.client.delete('/api/v1/queries/orders/versions/1', headers={**ADMIN, 'If-Match': etag})
        self.assertEqual(count(), 1)
        etag = self.client.get('/api/v1/queries/orders', headers=ADMIN).headers['ETag']
        self.client.delete('/api/v1/queries/orders', headers={**ADMIN, 'If-Match': etag})
        self.assertEqual(count(), 0)

    def test_two_workspaces_same_named_queries_keep_their_own(self):
        self.save()
        self.post('/api/v1/workspaces', {'name': 'team-b'})
        self.post('/w/team-b/api/v1/connections', {'name': 'shop', 'db': 'sqlite', 'database': self.db,
                                                   'active': True})
        self.post('/w/team-b/api/v1/queries', {'name': 'orders', 'connection_name': 'shop', 'description': 'd',
                                               'sql': 'SELECT email FROM orders', 'publish': True})
        self.assertEqual(len(self.kinds()), 4)
        with self.app.test_request_context('/'), scope.using('team-b'):
            self.assertEqual([c['name'] for c in resultcolumns.load('orders', 1)['columns']], ['email'])


class ChangeTests(ApiTestCase):
    def validate(self, sql, name='orders'):
        return self.post('/api/v1/queries/validate', {'name': name, 'connection_name': 'shop', 'description': 'd',
                                                      'sql': sql}, 200)

    def test_validate_reports_what_breaks_and_who_ran_it(self):
        self.save()
        key = self.post('/api/v1/api-keys', {'name': 'partner', 'connections': ['shop']})['secret']
        self.assertEqual(self.client.get('/q/orders', headers={'X-API-Key': key}).status_code, 200)
        from queryapigate import history
        history.flush()
        # amount becomes the integer id: a plain column, typed by every SQLite (a CAST's type is lost before 3.37)
        body = self.validate('SELECT id, email AS mail, id AS amount, placed FROM orders')
        found = {(c['column'], c['change']) for c in body['changes']['changes'] if c['breaking']}
        self.assertEqual(found, {('email', 'removed'), ('amount', 'kind')})
        self.assertEqual(body['changes']['against'], 1)
        self.assertEqual(body['changes']['callers'], ['partner'])
        self.assertIsNone(self.validate('SELECT id FROM orders', name='new_one')['changes'])

    def test_a_breaking_version_is_audited_with_its_callers(self):
        self.save()
        self.post('/api/v1/queries/orders/versions', {'sql': 'SELECT id FROM orders', 'connection_name': 'shop',
                                                     'description': 'd', 'publish': True})
        entries = self.client.get('/api/v1/audit?action=save_query', headers=ADMIN).get_json()['items']
        changed = entries[0]['changes']['result_columns']
        self.assertEqual(changed['against'], 1)
        self.assertEqual({c['column'] for c in changed['breaking']}, {'email', 'amount', 'placed'})


class SurfaceTests(ApiTestCase):
    def test_openapi_types_each_querys_rows_and_stays_valid(self):
        from openapi_spec_validator import validate
        self.save()
        spec = self.client.get('/openapi.json', headers=ADMIN).get_json()
        items = spec['paths']['/q/orders']['get']['responses']['200']['content']['application/json']['schema']['items']
        self.assertEqual(items, {'$ref': '#/components/schemas/run_orders_row'})
        row = spec['components']['schemas']['run_orders_row']
        self.assertEqual(row['properties']['amount']['x-queryapigate-kind'], 'decimal')
        validate(spec)

    def test_a_callers_masking_is_in_their_schema_mcp_and_catalog(self):
        self.save()
        key = self.post('/api/v1/api-keys', {'name': 'masked', 'connections': ['shop'],
                                             'mask': [{'column': 'orders.email', 'action': 'hash'},
                                                      {'column': 'orders.amount', 'action': 'drop'}]})['secret']
        headers = {'X-API-Key': key}
        row = self.client.get('/openapi.json', headers=headers).get_json()['components']['schemas']['run_orders_row']
        self.assertNotIn('amount', row['properties'])
        self.assertEqual(row['properties']['email']['pattern'], '^[0-9a-f]{16}$')
        rows = self.client.get('/q/orders', headers=headers).get_json()
        import jsonschema
        jsonschema.validate(rows, {'type': 'array', 'items': resultcolumns.row_schema(
            self.record(), masked={'email': 'hash', 'amount': 'drop'}, flavor='json')})
        catalog = self.client.get('/catalog', headers=headers).get_json()['queries'][0]['columns']
        self.assertEqual([(c['name'], c['kind']) for c in catalog],
                         [('id', 'integer'), ('email', 'string'), ('placed', 'string')])
        permission = apikeys.authenticate(key)
        tool = next(t for t in mcp_server.list_tools_for(permission) if t['name'] == 'orders')
        self.assertEqual(tool['outputSchema']['properties']['rows']['items']['properties']['id'],
                         {'type': ['integer', 'null'], 'format': 'int64'})


class ParquetTests(ApiTestCase):
    def duck(self):
        import duckdb
        path = os.path.join(self.tmp.name, 'shop.duckdb')
        conn = duckdb.connect(path)
        conn.execute('CREATE TABLE orders (id BIGINT, amount DECIMAL(10,2), placed TIMESTAMP, note VARCHAR)')
        conn.execute("INSERT INTO orders VALUES (1, 1.50, '2026-12-01 10:00:00', NULL)")
        conn.close()
        self.post('/api/v1/connections', {'name': 'duck', 'db': 'duckdb', 'database': path, 'active': True})
        return path

    def schema_of(self, content):
        import duckdb
        path = os.path.join(self.tmp.name, 'out.parquet')
        with open(path, 'wb') as f:
            f.write(content)
        return [(name, kind) for name, kind, *_ in duckdb.connect().execute(
            f"DESCRIBE SELECT * FROM read_parquet('{path}')").fetchall()]

    def test_an_empty_page_and_a_column_of_nulls_keep_the_querys_schema(self):
        self.duck()
        self.post('/api/v1/queries', {'name': 'sales', 'connection_name': 'duck', 'description': 'd',
                                      'sql': 'SELECT id, amount, placed, note FROM orders WHERE id > :after',
                                      'parameters': {'after': 'int'}, 'publish': True})
        typed = [('id', 'BIGINT'), ('amount', 'DECIMAL(38,2)'), ('placed', 'TIMESTAMP'), ('note', 'VARCHAR')]
        empty = self.client.get('/q/sales?after=100&format=parquet', headers=ADMIN)
        self.assertEqual(empty.status_code, 200)
        self.assertEqual(self.schema_of(empty.data), typed)
        streamed = self.client.get('/q/sales?after=100&format=parquet&stream=true', headers=ADMIN)
        self.assertEqual(self.schema_of(streamed.data), typed)
        # SQLite doesn't enforce its types: the values say, as before - nothing, VARCHAR
        self.save('lite', sql='SELECT id, amount FROM orders WHERE id > 100')
        self.assertEqual(self.schema_of(self.client.get('/q/lite?format=parquet', headers=ADMIN).data),
                         [('id', 'VARCHAR'), ('amount', 'VARCHAR')])

    def test_a_value_that_no_longer_fits_fails_the_export(self):
        self.duck()
        self.post('/api/v1/queries', {'name': 'sales', 'connection_name': 'duck', 'description': 'd',
                                      'sql': 'SELECT id, note FROM orders', 'publish': True})
        with self.app.test_request_context('/'):
            from queryapigate import db
            record = resultcolumns.load('sales', 1)
            record['columns'][1].update(kind='integer', db_type='BIGINT')  # as if the column changed type since
            db.connection().execute('UPDATE query_result_columns SET columns_json = ?',
                                    (json.dumps(record['columns']),))
        import duckdb
        conn = duckdb.connect(os.path.join(self.tmp.name, 'shop.duckdb'))
        conn.execute("UPDATE orders SET note = 'not a number'")
        conn.close()
        res = self.client.get('/q/sales?format=parquet', headers=ADMIN)
        self.assertEqual((res.status_code, res.get_json()['code']), (500, 'result_shape_changed'))


class ExamplesTests(unittest.TestCase):
    def test_the_examples_are_described_as_they_load(self):
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': home,
                                                                                  'QUERYAPIGATE_API_KEY': 'k'}):
            app = create_app()
            with app.test_request_context('/'):
                from queryapigate import examples
                examples.load()
                records = resultcolumns.load_all()
                self.assertTrue(records)
                self.assertTrue(all(r['error'] is None for r in records.values()), records)
                with scope.using(examples.WORKSPACE):
                    self.assertTrue(resultcolumns.load_all())


if __name__ == '__main__':
    unittest.main()
