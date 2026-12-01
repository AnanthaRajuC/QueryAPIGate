"""Errors as RFC 9457 Problem Details (2026-12-01, problem.py): a client that asks for `application/problem+json` gets
every error as a problem document - the same error, its stable code as the type. Without asking, nothing changes."""
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import create_app, problem
from tests.helpers import save_query, write_connections

ADMIN = {'X-API-Key': 'admin-key'}
PROBLEM = {**ADMIN, 'Accept': 'application/problem+json'}


class AcceptTests(unittest.TestCase):
    def test_asked_for_by_name_never_by_a_wildcard(self):
        from werkzeug.datastructures import MIMEAccept
        from werkzeug.http import parse_accept_header
        for accept, wanted in (('application/problem+json', True), ('application/problem+json, application/json', True),
                               ('application/json;q=0.5, application/problem+json', True), ('*/*', False),
                               ('application/json', False), ('application/json, application/problem+json;q=0.5', False),
                               ('application/problem+json;q=0', False), ('', False)):
            self.assertEqual(problem.wanted(parse_accept_header(accept, MIMEAccept)), wanted, accept)


class ProblemTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        path = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(path)
        conn.execute('CREATE TABLE t (id INTEGER)')
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop('QUERYAPIGATE_RATE_LIMIT', None)
        write_connections({'a': {'db': 'sqlite', 'database': path, 'active': True}})
        self.client = create_app().test_client()

    def test_an_error_as_a_problem_document(self):
        res = self.client.get('/q/nope', headers=PROBLEM)
        self.assertEqual(res.status_code, 404)
        self.assertEqual(res.mimetype, 'application/problem+json')
        body = res.get_json(force=True)
        self.assertEqual({k: body[k] for k in ('type', 'title', 'status', 'detail', 'instance', 'code')},
                         {'type': 'urn:queryapigate:error:query_not_found', 'title': 'Not Found', 'status': 404,
                          'detail': "Saved query 'nope' not found", 'instance': '/q/nope', 'code': 'query_not_found'})
        self.assertEqual(body['request_id'], res.headers['X-Request-Id'])
        self.assertNotIn('error', body)

    def test_without_asking_nothing_changes(self):
        for headers in (ADMIN, {**ADMIN, 'Accept': '*/*'}, {**ADMIN, 'Accept': 'application/json'}):
            res = self.client.get('/q/nope', headers=headers)
            self.assertEqual(res.mimetype, 'application/json')
            self.assertEqual(res.get_json()['code'], 'query_not_found')

    def test_every_kind_of_error(self):
        # the gate's 401, a route's 405, a body's 400 with its extras, a rate limit's 429 with Retry-After
        res = self.client.get('/q/nope', headers={'Accept': 'application/problem+json'})
        self.assertEqual((res.status_code, res.get_json(force=True)['type']),
                         (401, 'urn:queryapigate:error:unauthorized'))
        res = self.client.delete('/health', headers=PROBLEM)
        self.assertEqual(res.get_json(force=True)['code'], 'method_not_allowed')
        save_query(self.client, {'filename': 'p', 'sql_query': 'SELECT * FROM t WHERE id = :id', 'connection_name': 'a',
                                 'description': 'd', 'query_parameters': {'id': 'integer'}}, headers=ADMIN)
        res = self.client.get('/q/p?id=abc', headers=PROBLEM)
        body = res.get_json(force=True)
        self.assertEqual((res.status_code, body['status'], body['code']), (400, 400, 'param_invalid'))
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_RATE_LIMIT': '1/minute'}):
            client = create_app().test_client()
            client.get('/q/p?id=1', headers=PROBLEM)
            res = client.get('/q/p?id=1', headers=PROBLEM)
        body = res.get_json(force=True)
        self.assertEqual((res.status_code, body['code'], res.headers['Retry-After']),
                         (429, 'rate_limited', str(body['retry_after'])))

    def test_a_database_s_own_text_is_cause(self):
        with self.assertLogs('queryapigate', 'ERROR'):
            res = self.client.post('/execute_sql', headers=PROBLEM,
                                   json={'sql': 'SELECT nope FROM t', 'connection_name': 'a'})
        body = res.get_json(force=True)
        self.assertEqual(body['code'], 'query_failed')
        self.assertIn('nope', body['cause'])
        self.assertEqual(body['detail'], 'An error occurred while executing the SQL query')

    def test_a_success_is_untouched_and_the_workspace_prefix_is_in_instance(self):
        res = self.client.get('/health', headers=PROBLEM)
        self.assertEqual(res.mimetype, 'application/json')
        res = self.client.get('/w/default/q/nope', headers=PROBLEM)
        self.assertEqual(res.get_json(force=True)['instance'], '/w/default/q/nope')

    def test_documented_in_openapi(self):
        spec = self.client.get('/openapi.json', headers=ADMIN).get_json()
        self.assertIn('application/problem+json', spec['components']['responses']['Error']['content'])
        self.assertIn('ProblemDetails', spec['components']['schemas'])


if __name__ == '__main__':
    unittest.main()
