"""Saved queries with a cache_ttl, served by the data plane from Python's response cache in Redis (ADR 0036).

The same calls go through the data plane and to Python directly, each path to its own copy of a query (the cache is
keyed by name), and must come back the same - status, headers, body - on a miss, on a hit, on a 304, gzipped or not.
Plus:

- one cache across both paths: an entry the data plane stored is Python's hit, and one Python stored is the data
  plane's - answered there, not forwarded;
- the data plane's hits and misses reach Python's /metrics;
- without QUERYAPIGATE_REDIS_URL, a cached query is Python's, and the data plane is told why;
- with Redis cut, a cached query is Python's, answered as Python answers it then.

    cargo build --release --manifest-path dataplane/Cargo.toml
    QUERYAPIGATE_DATAPLANE_TEST_POSTGRES=127.0.0.1:55435:postgres:pw:postgres \\
    QUERYAPIGATE_DATAPLANE_TEST_REDIS_URL=redis://127.0.0.1:56379/0 \\
    .venv/bin/python dataplane/tests/test_cache.py
"""
import gzip
import json
import os
import re
import sys
import tempfile
import time
import unittest
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from test_forwarding import IGNORED, Pair, binary, request  # noqa: E402
from test_queries import details  # noqa: E402
from test_rate_limits import Relay  # noqa: E402

ADMIN = 'cache-admin-key'
POSTGRES = 'QUERYAPIGATE_DATAPLANE_TEST_POSTGRES'
REDIS = os.environ.get('QUERYAPIGATE_DATAPLANE_TEST_REDIS_URL')
COMPARED_HEADERS = IGNORED | {'server'}
ITEM = 'SELECT id, name FROM cache_item WHERE id = :id'
# A page big enough to gzip (compression.MIN_BYTES): n rows of padded text
WIDE = "SELECT id, name, repeat('x', 40) AS pad FROM cache_item WHERE id <= :n ORDER BY id"


def load(settings):
    import psycopg2
    conn = psycopg2.connect(host=settings['host'], port=settings['port'], user=settings['user'],
                            password=settings['password'], dbname=settings['database'])
    conn.autocommit = True
    cur = conn.cursor()
    cur.execute('DROP TABLE IF EXISTS cache_item; CREATE TABLE cache_item (id int PRIMARY KEY, name text)')
    cur.executemany('INSERT INTO cache_item VALUES (%s, %s)', [(i, f'item {i}') for i in range(1, 101)])
    conn.close()


def strip(headers):
    return {k: v for k, v in headers.items() if k not in COMPARED_HEADERS}


def header(answer, name):
    values = answer[1].get(name.lower())
    return values[0] if values else None


@unittest.skipIf(binary() is None, 'build the data plane first')
@unittest.skipIf(details(POSTGRES) is None, f'set {POSTGRES}')
@unittest.skipIf(REDIS is None, 'set QUERYAPIGATE_DATAPLANE_TEST_REDIS_URL')
class CacheTestCase(unittest.TestCase):
    """A gunicorn and the data plane in front of it, sharing one Redis - through a relay a test can cut."""

    redis = True

    @classmethod
    def setUpClass(cls):
        import redis
        settings = details(POSTGRES)
        load(settings)
        redis.Redis.from_url(REDIS).flushdb()
        cls.relay = Relay(REDIS)
        cls.tmp = tempfile.TemporaryDirectory()
        cls.pair = Pair(Path(cls.tmp.name), {'QUERYAPIGATE_API_KEY': ADMIN,
                                             **({'QUERYAPIGATE_REDIS_URL': cls.relay.url} if cls.redis else {})})
        status, _h, body = cls.api('POST', '/api/v1/connections', {'name': 'shop', 'db': 'postgres', **settings,
                                                                    'active': True})
        assert status == 201, body
        cls.secret = cls.key('cache-caller')

    @classmethod
    def tearDownClass(cls):
        cls.pair.stop()
        cls.relay.cut()
        cls.tmp.cleanup()

    @classmethod
    def api(cls, method, path, body=None):
        return request('127.0.0.1', cls.pair.python_port, method, path, {'X-API-Key': ADMIN}, body)

    @classmethod
    def key(cls, name):
        status, _h, body = cls.api('POST', '/api/v1/api-keys', {'name': name, 'connections': ['shop']})
        assert status == 201, body
        return json.loads(body)['secret']

    @classmethod
    def query(cls, name, sql, parameters, cache_ttl=60):
        status, _h, body = cls.api('POST', '/api/v1/queries', {'name': name, 'connection_name': 'shop',
                                                                'description': name, 'sql': sql,
                                                                'parameters': parameters, 'publish': True,
                                                                'cache_ttl': cache_ttl})
        assert status == 201, (name, body)

    def call(self, port, query, params, rid, headers=None, secret=None):
        path = f'/q/{query}?' + urllib.parse.urlencode(params)
        return request('127.0.0.1', port, 'GET', path, {'X-API-Key': secret or self.secret, 'X-Request-Id': rid,
                                                        **(headers or {})})

    def through(self, query, params, rid, headers=None, secret=None):
        return self.call(self.pair.port, query, params, rid, headers, secret)

    def direct(self, query, params, rid, headers=None):
        return self.call(self.pair.python_port, query, params, rid, headers)

    def answered_here(self, rid):
        """Whether the data plane answered the call with this request ID itself: its own request log line."""
        log = (self.pair.home / 'dataplane.log').read_text()
        return re.search(rf'\[{re.escape(rid)} ', log) is not None

    def planned(self, query, values):
        """Calls through the data plane until it holds a plan for `query`: the key's use recorded, then a miss that
        Python answers with the plan (a hit carries none). `values`: a fresh parameter set for each call."""
        for n, params in enumerate(values):
            rid = f'plan-{query}-{n}-{time.monotonic_ns()}'
            answer = self.through(query, params, rid)
            self.assertEqual(answer[0], 200, answer[2][:200])
            if self.answered_here(rid):
                return
        self.fail(f'the data plane never served {query} itself')


class ServedFromTheCacheTests(CacheTestCase):
    def same(self, through, direct, through_query, direct_query):
        """The two answers alike, each query's name aside - gzipped ones once unpacked: the two encoders' bytes differ
        (test_serving.py), and so their Content-Length."""
        def read(answer, query):
            headers, body = strip(answer[1]), answer[2]
            if headers.get('content-encoding') == ['gzip']:
                headers.pop('content-length', None)
                body = gzip.decompress(body)
            return answer[0], headers, body.replace(query.encode(), b'Q')

        self.assertEqual(read(through, through_query), read(direct, direct_query))

    def test_a_miss_a_hit_and_a_304_as_python_answers_them(self):
        for name in ('ci_dp', 'ci_py'):
            self.query(name, ITEM, {'id': 'int'})
        self.planned('ci_dp', [{'id': n} for n in range(90, 100)])
        rid = f'ci-{time.monotonic_ns()}'
        miss = (self.through('ci_dp', {'id': 7}, rid + '-1'), self.direct('ci_py', {'id': 7}, rid + '-1'))
        self.assertTrue(self.answered_here(rid + '-1'), 'the data plane forwarded the miss')
        self.assertEqual(header(miss[0], 'X-Cache'), 'MISS')
        self.same(*miss, 'ci_dp', 'ci_py')
        hit = (self.through('ci_dp', {'id': 7}, rid + '-2'), self.direct('ci_py', {'id': 7}, rid + '-2'))
        self.assertTrue(self.answered_here(rid + '-2'), 'the data plane forwarded the hit')
        self.assertEqual(header(hit[0], 'X-Cache'), 'HIT')
        self.same(*hit, 'ci_dp', 'ci_py')
        self.assertEqual(header(hit[0], 'ETag'), header(miss[0], 'ETag'))
        etag = header(hit[0], 'ETag')
        for n, sent in enumerate((etag, f'W/{etag}', f'"other", {etag}', '*')):
            with self.subTest(if_none_match=sent):
                asked = {'If-None-Match': sent}
                pair = (self.through('ci_dp', {'id': 7}, f'{rid}-n{n}', asked),
                        self.direct('ci_py', {'id': 7}, f'{rid}-n{n}', asked))
                self.assertTrue(self.answered_here(f'{rid}-n{n}'))
                self.assertEqual(pair[0][0], 304)
                self.same(*pair, 'ci_dp', 'ci_py')
        other = {'If-None-Match': '"other"'}
        pair = (self.through('ci_dp', {'id': 7}, rid + '-o', other), self.direct('ci_py', {'id': 7}, rid + '-o', other))
        self.assertEqual(pair[0][0], 200)
        self.same(*pair, 'ci_dp', 'ci_py')

    def test_gzipped_and_paged_as_python_answers_them(self):
        for name in ('cw_dp', 'cw_py'):
            self.query(name, WIDE, {'n': 'int'})
        self.planned('cw_dp', [{'n': n} for n in range(1, 11)])
        accepts = {'Accept-Encoding': 'gzip'}
        for step, params in enumerate(({'n': 60, 'page_size': 50}, {'n': 60, 'page_size': 50, 'page': 2},
                                       {'n': 60, 'page_size': 50})):
            for n, headers in enumerate((accepts, None, accepts)):  # a miss or a hit, then hits
                rid = f'cw-{step}-{n}-{time.monotonic_ns()}'
                pair = (self.through('cw_dp', params, rid, headers), self.direct('cw_py', params, rid, headers))
                with self.subTest(step=step, call=n):
                    self.assertTrue(self.answered_here(rid))
                    self.same(*pair, 'cw_dp', 'cw_py')
        big = self.through('cw_dp', {'n': 60, 'page_size': 50}, f'cw-big-{time.monotonic_ns()}', accepts)
        self.assertEqual(header(big, 'Content-Encoding'), 'gzip')
        self.assertEqual(len(json.loads(gzip.decompress(big[2]))), 50)

    def test_one_cache_across_both_paths(self):
        self.query('cs_shared', ITEM, {'id': 'int'})
        self.planned('cs_shared', [{'id': n} for n in range(90, 100)])
        rid = f'cs-{time.monotonic_ns()}'
        stored_here = self.through('cs_shared', {'id': 11}, rid + '-a')
        self.assertEqual((self.answered_here(rid + '-a'), header(stored_here, 'X-Cache')), (True, 'MISS'))
        python_hit = self.direct('cs_shared', {'id': 11}, rid + '-b')
        self.assertEqual(header(python_hit, 'X-Cache'), 'HIT')
        self.assertEqual((python_hit[2], header(python_hit, 'ETag')), (stored_here[2], header(stored_here, 'ETag')))
        stored_there = self.direct('cs_shared', {'id': 12}, rid + '-c')
        self.assertEqual(header(stored_there, 'X-Cache'), 'MISS')
        here_hit = self.through('cs_shared', {'id': 12}, rid + '-d')
        self.assertEqual((self.answered_here(rid + '-d'), header(here_hit, 'X-Cache')), (True, 'HIT'))
        self.assertEqual((here_hit[2], header(here_hit, 'ETag')), (stored_there[2], header(stored_there, 'ETag')))
        # The values as resolved key it, as in Python: '13' in the query string and 13 in a body are one entry
        self.through('cs_shared', {'id': 13}, rid + '-e')
        body = request('127.0.0.1', self.pair.port, 'POST', '/q/cs_shared', {'X-API-Key': self.secret,
                                                                              'X-Request-Id': rid + '-f'},
                       {'params': {'id': 13}})
        self.assertEqual((self.answered_here(rid + '-f'), header(body, 'X-Cache')), (True, 'HIT'))

    def test_a_hot_url_gets_its_plan(self):
        # Only a run makes a plan, and a cached query's calls are hits: a call that asks for a plan is run instead,
        # refreshing the entry. Before, with one hot URL every call that asked was a hit - so the data plane, losing its
        # plan each minute (a key's recorded use changes its row), served almost none of them (measured on the first
        # build: 550 calls a second, Python's own rate)
        self.query('ch_hot', ITEM, {'id': 'int'})
        self.assertEqual(header(self.direct('ch_hot', {'id': 50}, f'ch-{time.monotonic_ns()}'), 'X-Cache'), 'MISS')
        secret = self.key(f'fresh-{time.monotonic_ns()}')
        rids = [f'ch-{n}-{time.monotonic_ns()}' for n in range(3)]
        answers = [self.through('ch_hot', {'id': 50}, rid, secret=secret) for rid in rids]
        # the key's use recorded (its row changes: that plan doesn't fit), then the plan, then served from the cache
        self.assertEqual([header(answer, 'X-Cache') for answer in answers], ['MISS', 'MISS', 'HIT'])
        self.assertEqual([self.answered_here(rid) for rid in rids], [False, False, True])

    def test_its_hits_and_misses_reach_python_s_metrics(self):
        self.query('cm_counted', ITEM, {'id': 'int'})
        self.planned('cm_counted', [{'id': n} for n in range(90, 100)])

        def counts():
            text = self.api('GET', '/metrics')[2].decode()
            found = dict(re.findall(r'^queryapigate_cache_(hits|misses)_total (\d+)$', text, re.M))
            # and by query, the run and the hits alike, by what the cache did: Home's and the Flow tab's traffic
            calls = dict(re.findall(r'^queryapigate_saved_query_calls_total'
                                    r'\{query="cm_counted",status="200",cache="(hit|miss)"\} (\d+)$', text, re.M))
            return (int(found.get('hits', 0)), int(found.get('misses', 0)), int(calls.get('hit', 0)),
                    int(calls.get('miss', 0)))

        time.sleep(1.5)  # the warm-up's own miss, reported first
        before = counts()
        rid = f'cm-{time.monotonic_ns()}'
        for n in range(4):  # a miss, then three hits - all the data plane's
            self.through('cm_counted', {'id': 21}, f'{rid}-{n}')
            self.assertTrue(self.answered_here(f'{rid}-{n}'))
        time.sleep(1.5)  # reported with the runs
        got = tuple(after - was for after, was in zip(counts(), before, strict=True))
        self.assertEqual(got, (3, 1, 3, 1))  # hits, misses, and the same by query


class WithRedisCutTests(CacheTestCase):
    def test_a_cached_query_is_python_s_and_answered_as_python_answers_it(self):
        self.query('cr_cut', ITEM, {'id': 'int'})
        self.planned('cr_cut', [{'id': n} for n in range(90, 100)])
        self.relay.cut()
        try:
            rid = f'cr-{time.monotonic_ns()}'
            answer = self.through('cr_cut', {'id': 31}, rid)
            self.assertEqual(answer[0], 200)
            self.assertFalse(self.answered_here(rid), 'answered without Redis')
            self.assertEqual(json.loads(answer[2]), [{'id': 31, 'name': 'item 31'}])
        finally:
            self.relay.restore()


class WithoutRedisTests(CacheTestCase):
    redis = False

    def test_a_cached_query_is_python_s_and_says_why(self):
        self.query('cn_python', ITEM, {'id': 'int'})
        rids = [f'cn-{n}-{time.monotonic_ns()}' for n in range(4)]
        for n, rid in enumerate(rids):
            self.assertEqual(self.through('cn_python', {'id': 40 + n}, rid)[0], 200)
        self.assertFalse(any(self.answered_here(rid) for rid in rids))
        log = (self.pair.home / 'python.log').read_text()
        self.assertIn('it has a cache_ttl, and no Redis holds the response cache', log)


del CacheTestCase  # runs only through its subclasses

if __name__ == '__main__':
    unittest.main()
