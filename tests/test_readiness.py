"""GET /ready (2026-12-01): whether an instance can serve - its metadata store answers - for a load balancer or a
readinessProbe. /health stays the liveness check: before, it was the only one, and answered `ok` with the store down."""
import os
import tempfile
import unittest
from unittest import mock

from queryapigate import create_app, readiness
from tests.helpers import write_connections

try:
    import mcp  # noqa: F401
    HAVE_MCP_SDK = True
except ImportError:
    HAVE_MCP_SDK = False


class ReadinessTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop('QUERYAPIGATE_REDIS_URL', None)
        write_connections({})
        readiness.forget()
        self.addCleanup(readiness.forget)
        self.client = create_app().test_client()

    def test_ready_needs_no_key_and_names_each_check(self):
        res = self.client.get('/ready')
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.get_json(), {'status': 'ready', 'checks': {'metadata_store': 'ok'}})
        self.assertEqual(res.headers['Cache-Control'], 'no-store')

    def test_a_store_that_does_not_answer_is_not_ready_and_says_which_not_why(self):
        with mock.patch('queryapigate.readiness.db.connection',
                        side_effect=RuntimeError('could not connect to db.internal:5432')), \
                self.assertLogs('queryapigate', 'WARNING'):
            res = self.client.get('/ready')
        self.assertEqual(res.status_code, 503)
        self.assertEqual(res.get_json(), {'status': 'not_ready', 'checks': {'metadata_store': 'failed'}})
        self.assertNotIn('db.internal', res.get_data(as_text=True))
        # /health is liveness: the process answers, whatever the store does
        self.assertEqual(self.client.get('/health').status_code, 200)
        # and once the store answers again, so does /ready
        readiness.forget()
        self.assertEqual(self.client.get('/ready').status_code, 200)

    def test_redis_down_is_degraded_not_unready(self):
        # Everything that uses Redis falls back without it, so taking every instance out of rotation would make it worse
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_REDIS_URL': 'redis://127.0.0.1:1/0'}), \
                self.assertLogs('queryapigate', 'WARNING'):
            res = self.client.get('/ready')
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.get_json(), {'status': 'degraded',
                                          'checks': {'metadata_store': 'ok', 'redis': 'failed'}})

    def test_answers_in_a_burst_cost_the_store_one_query(self):
        with mock.patch('queryapigate.readiness._store_ok', return_value=True) as store_ok:
            for _ in range(5):
                self.assertEqual(self.client.get('/ready').status_code, 200)
        self.assertEqual(store_ok.call_count, 1)

    def test_not_rate_limited(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_RATE_LIMIT': '2/minute'}):
            client = create_app().test_client()
            self.assertEqual([client.get('/ready').status_code for _ in range(5)], [200] * 5)

    def test_in_the_openapi_spec(self):
        spec = self.client.get('/openapi.json', headers={'X-API-Key': 'admin-key'}).get_json()
        self.assertIn('/ready', spec['paths'])
        self.assertEqual(set(spec['paths']['/ready']['get']['responses']), {'200', '503'})

    @unittest.skipUnless(HAVE_MCP_SDK, 'the mcp package is not installed')
    def test_the_mcp_server_has_it_too(self):
        from starlette.testclient import TestClient

        from queryapigate import mcp_server
        with TestClient(mcp_server.build_asgi_app(create_app())) as client:
            res = client.get('/ready')
        self.assertEqual((res.status_code, res.json()), (200, {'status': 'ready', 'checks': {'metadata_store': 'ok'}}))


if __name__ == '__main__':
    unittest.main()
