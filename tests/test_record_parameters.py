"""Keeping each run's parameter values in run history, per saved query (2026-12-02): the Console's History tab shows
them. Off unless a version says so (`record_parameters`) - run history kept no values before this, and a value may be
personal data (DATA_PROTECTION.md). Switched in place, like cache_ttl and mcp; kept by a new version, a configuration
file and a bundle that don't name it."""
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import bundle, configcode, create_app, dataplane, history
from queryapigate.errors import ApiError
from tests.helpers import write_connections

ADMIN = {'X-API-Key': 'admin-key'}


class RecordParametersTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        data = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(data)
        conn.execute('CREATE TABLE film (id INTEGER PRIMARY KEY, title TEXT)')
        conn.executemany('INSERT INTO film VALUES (?, ?)', [(1, 'Alien'), (2, 'Brazil')])
        conn.commit()
        conn.close()
        write_connections({'films': {'db': 'sqlite', 'database': data, 'active': True}})
        self.client = create_app().test_client()
        self.addCleanup(history.flush)
        self.create()

    def create(self, **extra):
        res = self.client.post('/api/v1/queries', headers=ADMIN, json={
            'name': 'film', 'sql': 'SELECT title FROM film WHERE id = :id AND title LIKE :like',
            'parameters': {'id': {'type': 'integer', 'required': True},
                           'like': {'type': 'string', 'default': '%'}},
            'connection_name': 'films', 'description': 'A film', 'publish': True, **extra})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))

    def etag(self):
        return self.client.get('/api/v1/queries/film', headers=ADMIN).headers['ETag']

    def switch(self, on, version=1):
        return self.client.patch(f'/api/v1/queries/film/versions/{version}', json={'record_parameters': on},
                                 headers={**ADMIN, 'If-Match': self.etag()})

    def runs(self):
        return self.client.get('/api/v1/queries/film/history?limit=100', headers=ADMIN).get_json()['items']

    def version(self, number=1):
        return self.client.get(f'/api/v1/queries/film/versions/{number}', headers=ADMIN).get_json()

    def test_off_unless_asked_so_history_keeps_no_value(self):
        self.assertFalse(self.version()['record_parameters'])
        self.assertEqual(self.client.get('/q/film?id=1', headers=ADMIN).status_code, 200)
        self.assertNotIn('parameters', self.runs()[0])

    def test_switched_on_each_run_keeps_its_values_as_bound(self):
        before = self.etag()
        res = self.switch(True)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertNotEqual(self.etag(), before)  # an If-Match from before the change is refused
        self.client.get('/q/film?id=2&like=B%25', headers=ADMIN)
        self.client.get('/q/film?id=1', headers=ADMIN)  # the default is bound too
        newest, older = self.runs()[:2]
        self.assertEqual(newest['parameters'], {'id': 1, 'like': '%'})
        self.assertEqual(older['parameters'], {'id': 2, 'like': 'B%'})
        audit = self.client.get('/api/v1/audit', headers=ADMIN).get_json()['items']
        self.assertEqual(next(e for e in audit if e['action'] == 'set_record_parameters')['changes'],
                         {'version': 1, 'record_parameters': True})
        self.assertEqual(self.switch(False).status_code, 200)
        self.client.get('/q/film?id=2', headers=ADMIN)
        self.assertNotIn('parameters', self.runs()[0])

    def test_a_failed_run_keeps_them_too_and_a_refused_call_is_no_run(self):
        self.switch(True)
        self.assertEqual(self.client.get('/q/film?id=x', headers=ADMIN).status_code, 400)  # never ran
        self.assertEqual(self.runs(), [])
        failure = ApiError('the database went away', 502, code='database_error')
        with mock.patch('queryapigate.engine.execute_sql', side_effect=failure):
            self.assertEqual(self.client.get('/q/film?id=2', headers=ADMIN).status_code, 502)
        run = self.runs()[0]
        self.assertEqual((run['status'], run['parameters']), ('error', {'id': 2, 'like': '%'}))

    def test_long_text_is_cut(self):
        self.switch(True)
        self.client.get('/q/film?id=1&like=' + 'x' * 500, headers=ADMIN)
        kept = self.runs()[0]['parameters']['like']
        self.assertEqual(len(kept), history.MAX_RECORDED_TEXT + 1)
        self.assertTrue(kept.endswith('…'))

    def test_only_a_boolean(self):
        res = self.switch('yes')
        self.assertEqual((res.status_code, res.get_json()['code']), (400, 'invalid_body'))

    def test_on_from_the_start_and_kept_by_a_new_version(self):
        self.client.delete('/api/v1/queries/film', headers=ADMIN)
        self.create(record_parameters=True)
        self.assertTrue(self.version()['record_parameters'])
        res = self.client.post('/api/v1/queries/film/versions', headers=ADMIN, json={
            'sql': 'SELECT title FROM film WHERE id = :id', 'parameters': {'id': {'type': 'integer'}},
            'description': 'v2', 'publish': True})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        self.assertTrue(self.version(2)['record_parameters'])  # a new version doesn't stop keeping them unasked
        res = self.client.post('/api/v1/queries/film/versions', headers=ADMIN, json={
            'sql': 'SELECT title FROM film WHERE id = :id', 'parameters': {'id': {'type': 'integer'}},
            'description': 'v3', 'record_parameters': False, 'publish': True})
        self.assertFalse(self.version(3)['record_parameters'])

    def test_in_a_configuration_file_and_a_bundle(self):
        self.switch(True)
        document, _, _ = configcode.export()
        film = next(q for q in document['queries'] if q['name'] == 'film')
        self.assertIs(film['record_parameters'], True)
        # a file that leaves it out keeps the query's own
        del film['record_parameters']
        film['description'] = 'A film, described again'
        res = self.client.post('/api/v1/config/apply', headers=ADMIN, json=document)
        self.assertIn(res.status_code, (200, 201), res.get_data(as_text=True))
        self.assertTrue(self.client.get('/api/v1/queries/film', headers=ADMIN).get_json()['versions'][-1]
                        ['record_parameters'])
        self.client.patch('/api/v1/queries/film', headers={**ADMIN, 'If-Match': self.etag()},
                          json={'collection': 'films'})
        exported = bundle.export_bundle('films')
        self.assertIs(exported['queries'][0]['record_parameters'], True)

    def test_served_by_python_not_the_data_plane(self):
        self.assertIsNone(dataplane.build({}, None, 'film', 1, {'record_parameters': True, 'connection_name': 'a',
                                                                 'sql_query': 'SELECT 1'}, 'a', None, False))


if __name__ == '__main__':
    unittest.main()
