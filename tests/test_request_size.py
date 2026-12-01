"""Request bodies are capped (2026-12-01): QUERYAPIGATE_MAX_REQUEST_BYTES on every endpoint, and the smaller
QUERYAPIGATE_MAX_QUERY_REQUEST_BYTES on query calls - /q/, /execute_sql, /execute_mongo and MCP.

Before, nothing capped a body but the live ingest endpoint's own. A body is read whole and parsed, which took about
three times its size in memory: measured on 0.53.0, a 1 GB body to /execute_sql peaked the process at 2.9 GB before
the request was refused for an unknown field. Any caller with a key could do it."""
import io
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import config, create_app, mcp_server
from tests.helpers import save_query, write_connections

try:
    import mcp  # noqa: F401
    HAVE_MCP_SDK = True
except ImportError:
    HAVE_MCP_SDK = False

ADMIN = {'X-API-Key': 'admin-key'}
MIB = 1024 * 1024


def padded(size, **fields):
    """A JSON object of about ``size`` bytes: ``fields``, and one more field padding it out."""
    import json
    head = json.dumps(fields)[:-1] + (', ' if fields else '') + '"pad": "'
    return (head + 'a' * max(0, size - len(head) - 2) + '"}').encode()


class RequestSizeTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db_path = os.path.join(self.tmp.name, 'test.db')
        conn = sqlite3.connect(self.db_path)
        conn.execute('CREATE TABLE t (id INTEGER)')
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ('QUERYAPIGATE_MAX_REQUEST_BYTES', 'QUERYAPIGATE_MAX_QUERY_REQUEST_BYTES'):
            os.environ.pop(name, None)
        write_connections({'a': {'db': 'sqlite', 'database': self.db_path, 'active': True}})

    def app(self, **env):
        with mock.patch.dict(os.environ, env):
            return create_app()

    def assertTooLarge(self, res, limit):
        self.assertEqual(res.status_code, 413, res.get_data(as_text=True))
        body = res.get_json()
        self.assertEqual(body['code'], 'payload_too_large')
        self.assertIn(f'({limit} bytes)', body['error'])
        self.assertIn('request_id', body)


class QueryCallTests(RequestSizeTestCase):
    def test_a_query_call_over_its_cap_is_refused_before_it_is_read(self):
        client = self.app().test_client()
        body = padded(MIB + 1, sql='SELECT 1', connection_name='a')
        self.assertTooLarge(client.post('/execute_sql', data=body, content_type='application/json', headers=ADMIN),
                            MIB)
        self.assertTooLarge(client.post('/q/anything', data=body, content_type='application/json', headers=ADMIN), MIB)

    def test_under_the_cap_it_runs_as_before(self):
        client = self.app().test_client()
        res = client.post('/execute_sql', json={'sql': 'SELECT 1 AS one', 'connection_name': 'a'}, headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        # just under the cap: read and parsed - refused for its padding, not its size
        res = client.post('/execute_sql', data=padded(MIB - 64, sql='SELECT 1', connection_name='a'),
                          content_type='application/json', headers=ADMIN)
        self.assertEqual((res.status_code, res.get_json()['code']), (400, 'unknown_field'))

    def test_a_saved_query_over_post_is_held_to_it_too(self):
        app = self.app(QUERYAPIGATE_MAX_QUERY_REQUEST_BYTES='65536')
        client = app.test_client()
        res = save_query(client, {'author': 'a', 'description': 'd', 'sql_query': 'SELECT id FROM t WHERE id = :id',
                                  'filename': 'q', 'connection_name': 'a', 'query_parameters': {'id': 'int'}},
                         headers=ADMIN)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        self.assertEqual(client.post('/q/q', json={'params': {'id': 1}}, headers=ADMIN).status_code, 200)
        self.assertTooLarge(client.post('/q/q', data=padded(70000, params={'id': 1}), content_type='application/json',
                                        headers=ADMIN), 65536)

    def test_a_chunked_body_is_counted_as_it_is_read(self):
        client = self.app(QUERYAPIGATE_MAX_QUERY_REQUEST_BYTES='65536').test_client()
        res = client.post('/execute_sql', input_stream=io.BytesIO(padded(70000, sql='SELECT 1', connection_name='a')),
                          content_type='application/json', headers={**ADMIN, 'Transfer-Encoding': 'chunked'},
                          environ_overrides={'wsgi.input_terminated': True})
        self.assertEqual(res.status_code, 413, res.get_data(as_text=True))
        self.assertEqual(res.get_json()['code'], 'payload_too_large')
        # under it, the body the gate read is the one the view parses
        body = b'{"sql": "SELECT 1 AS one", "connection_name": "a"}'
        res = client.post('/execute_sql', input_stream=io.BytesIO(body), content_type='application/json',
                          headers={**ADMIN, 'Transfer-Encoding': 'chunked'},
                          environ_overrides={'wsgi.input_terminated': True})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(res.get_json(), [{'one': 1}])

    def test_without_a_key_the_body_is_never_read(self):
        client = self.app().test_client()
        res = client.post('/execute_sql', data=padded(100, sql='SELECT 1'), content_type='application/json')
        self.assertEqual(res.status_code, 401)


class ServerWideTests(RequestSizeTestCase):
    def test_other_endpoints_take_more_than_a_query_call(self):
        client = self.app().test_client()
        res = client.post('/api/v1/api-keys', data=padded(2 * MIB, name='k', connections=[]),
                          content_type='application/json', headers=ADMIN)
        self.assertNotEqual(res.status_code, 413, res.get_data(as_text=True))  # read, and judged on its fields

    def test_every_endpoint_is_held_to_the_server_wide_cap(self):
        client = self.app(QUERYAPIGATE_MAX_REQUEST_BYTES='131072').test_client()
        self.assertTooLarge(client.post('/api/v1/api-keys', data=padded(140000, name='k'),
                                        content_type='application/json', headers=ADMIN), 131072)
        self.assertTooLarge(client.post('/api/v1/config/apply', data=b'x' * 140000, content_type='application/yaml',
                                        headers=ADMIN), 131072)

    def test_the_query_cap_never_exceeds_the_server_wide_one(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_MAX_REQUEST_BYTES': '131072',
                                          'QUERYAPIGATE_MAX_QUERY_REQUEST_BYTES': str(MIB)}):
            self.assertEqual(config.max_query_request_bytes(), 131072)
        self.assertEqual((config.max_request_bytes(), config.max_query_request_bytes()), (32 * MIB, MIB))

    def test_a_malformed_or_tiny_cap_stops_startup(self):
        for name in ('QUERYAPIGATE_MAX_REQUEST_BYTES', 'QUERYAPIGATE_MAX_QUERY_REQUEST_BYTES'):
            for raw in ('1mb', '-1', '65535', '0'):
                with self.subTest(name=name, raw=raw), mock.patch.dict(os.environ, {name: raw}):
                    with self.assertRaises(ValueError):
                        config.check_settings()


@unittest.skipUnless(HAVE_MCP_SDK, 'the mcp package is not installed')
class McpTests(RequestSizeTestCase):
    def setUp(self):
        super().setUp()
        from starlette.testclient import TestClient
        os.environ['QUERYAPIGATE_MAX_QUERY_REQUEST_BYTES'] = '65536'
        self.http = TestClient(mcp_server.build_asgi_app(create_app()))
        self.http.__enter__()
        self.addCleanup(self.http.__exit__, None, None, None)

    def post(self, content, headers=None):
        return self.http.post('/mcp/', content=content, headers={
            'Accept': 'application/json, text/event-stream', 'Content-Type': 'application/json', **ADMIN,
            **(headers or {})})

    def initialize(self, **extra):
        return padded(0, jsonrpc='2.0', id=1, method='initialize', params={
            'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 'test', 'version': '1'}},
            **extra)

    def test_a_message_under_the_cap_is_answered(self):
        self.assertEqual(self.post(self.initialize()).status_code, 200)

    def test_a_message_over_the_cap_is_refused(self):
        res = self.post(padded(70000, jsonrpc='2.0', id=1, method='tools/list'))
        self.assertEqual((res.status_code, res.json()['code']), (413, 'payload_too_large'))
        self.assertIn('(65536 bytes)', res.json()['error'])

    def test_a_chunked_message_over_the_cap_is_refused_as_it_passes_it(self):
        body = padded(140000, jsonrpc='2.0', id=1, method='tools/list')

        def chunks():
            for start in range(0, len(body), 10000):
                yield body[start:start + 10000]
        res = self.post(chunks())
        self.assertEqual((res.status_code, res.json()['code']), (413, 'payload_too_large'))

    def test_without_a_key_it_is_refused_unread(self):
        res = self.http.post('/mcp/', content=padded(5000), headers={
            'Accept': 'application/json, text/event-stream', 'Content-Type': 'application/json'})
        self.assertEqual(res.status_code, 401)


if __name__ == '__main__':
    unittest.main()
