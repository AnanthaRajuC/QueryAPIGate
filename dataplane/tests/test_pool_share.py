"""A saved query's share of a connection's pool in the data plane (QUERYAPIGATE_DATAPLANE_QUERY_SHARE, ADR 0036).

The production test (2026-12-04) saw a few slow scans hold all 16 of the data plane's connections to one database, so
every other query waited behind them. With a share, a slow query's calls wait for each other: here a pool of 4 and the
default share (half), so one query holds at most 2 connections, and another query is answered at once beside it.

    cargo build --release --manifest-path dataplane/Cargo.toml
    QUERYAPIGATE_DATAPLANE_TEST_POSTGRES=127.0.0.1:55435:postgres:pw:postgres \\
    .venv/bin/python dataplane/tests/test_pool_share.py
"""
import json
import re
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from test_forwarding import Pair, binary, request  # noqa: E402
from test_queries import details  # noqa: E402

ADMIN = 'share-admin-key'
POSTGRES = 'QUERYAPIGATE_DATAPLANE_TEST_POSTGRES'
SLOW = 'SELECT pg_sleep(:s) IS NULL AS slept'
FAST = 'SELECT 1 AS one WHERE :n = :n'


@unittest.skipIf(binary() is None, 'build the data plane first')
@unittest.skipIf(details(POSTGRES) is None, f'set {POSTGRES}')
class PoolShareTests(unittest.TestCase):
    share = None  # the default: half the pool

    @classmethod
    def setUpClass(cls):
        settings = details(POSTGRES)
        cls.tmp = tempfile.TemporaryDirectory()
        cls.pair = Pair(Path(cls.tmp.name), {'QUERYAPIGATE_API_KEY': ADMIN},
                        dataplane_env={'QUERYAPIGATE_DATAPLANE_POOL_SIZE': '4',
                                       **({'QUERYAPIGATE_DATAPLANE_QUERY_SHARE': cls.share} if cls.share else {})})
        status, _h, body = cls.api('POST', '/api/v1/connections', {'name': 'shop', 'db': 'postgres', **settings,
                                                                    'active': True})
        assert status == 201, body
        for name, sql, parameters in (('slow', SLOW, {'s': 'float'}), ('fast', FAST, {'n': 'int'})):
            status, _h, body = cls.api('POST', '/api/v1/queries', {'name': name, 'connection_name': 'shop',
                                                                    'description': name, 'sql': sql,
                                                                    'parameters': parameters, 'publish': True})
            assert status == 201, (name, body)
        status, _h, body = cls.api('POST', '/api/v1/api-keys', {'name': 'caller', 'connections': ['shop']})
        assert status == 201, body
        cls.secret = json.loads(body)['secret']

    @classmethod
    def tearDownClass(cls):
        cls.pair.stop()
        cls.tmp.cleanup()

    @classmethod
    def api(cls, method, path, body=None):
        return request('127.0.0.1', cls.pair.python_port, method, path, {'X-API-Key': ADMIN}, body)

    def call(self, query, value, rid):
        name = 's' if query == 'slow' else 'n'
        return request('127.0.0.1', self.pair.port, 'GET', f'/q/{query}?{name}={value}',
                       {'X-API-Key': self.secret, 'X-Request-Id': rid})

    def answered_here(self, rid):
        return re.search(rf'\[{re.escape(rid)} ', (self.pair.home / 'dataplane.log').read_text()) is not None

    def warm(self):
        """Both queries' plans held: the key's use recorded, then a plan for each."""
        for query in ('fast', 'slow', 'fast', 'slow', 'fast', 'slow'):
            self.assertEqual(self.call(query, 0, f'warm-{query}-{time.monotonic_ns()}')[0], 200)
        rid = f'warm-check-{time.monotonic_ns()}'
        self.call('fast', 0, rid)
        self.assertTrue(self.answered_here(rid))

    def test_a_slow_query_holds_its_share_and_another_is_answered_beside_it(self):
        self.warm()
        answers = {}

        def slow(n):
            answers[n] = self.call('slow', 1.0, f'slow-{n}-{time.monotonic_ns()}')

        started = time.monotonic()
        threads = [threading.Thread(target=slow, args=(n,)) for n in range(4)]
        for thread in threads:
            thread.start()
        time.sleep(0.3)  # the slow query holds its 2 connections, and 2 of its calls wait for them
        rid = f'fast-{time.monotonic_ns()}'
        fast_started = time.monotonic()
        fast = self.call('fast', 1, rid)
        fast_seconds = time.monotonic() - fast_started
        for thread in threads:
            thread.join()
        took = time.monotonic() - started
        self.assertEqual(fast[0], 200)
        self.assertTrue(self.answered_here(rid), 'the data plane forwarded the fast call')
        self.assertLess(fast_seconds, 0.5, 'the fast query waited behind the slow one')
        self.assertEqual(sorted(answer[0] for answer in answers.values()), [200] * 4)
        self.assertGreaterEqual(took, 1.9, 'the slow query held more than its share')  # two at a time: 2 rounds
        log = (self.pair.home / 'dataplane.log').read_text()
        self.assertIn("Saved query 'slow' holds its share of connection 'shop' in the data plane (2 of its 4", log)


class WithoutAShareTests(PoolShareTests):
    """QUERYAPIGATE_DATAPLANE_QUERY_SHARE=1: the whole pool, as before - the slow query's calls all run at once."""

    share = '1'

    def test_a_slow_query_holds_its_share_and_another_is_answered_beside_it(self):
        self.warm()
        started = time.monotonic()
        threads = [threading.Thread(target=self.call, args=('slow', 1.0, f'slow-{n}')) for n in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertLess(time.monotonic() - started, 1.8)
        self.assertNotIn('holds its share', (self.pair.home / 'dataplane.log').read_text())


if __name__ == '__main__':
    unittest.main()
