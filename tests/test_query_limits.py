"""A saved query's own limits (2026-12-01, limits.QueryLimits): `max_concurrent`, `rate_limit` and `rate_limit_burst`
on a version, counted across every caller - administrators too - to protect the database behind the query whoever
calls. Before, a heavy query could be protected only through every key that might call it.

Counted only for the run app.run_saved() hands them to: a cached answer, or a schema lookup made on the way (masking's),
never spends them. A query with them is never planned for the data plane, so Python counts every call."""
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import alerts, create_app, limits
from queryapigate.errors import ApiError

ADMIN = {'X-API-Key': 'admin-key'}


class QueryLimitsTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        db = os.path.join(self.tmp.name, 'shop.db')
        conn = sqlite3.connect(db)
        conn.execute('CREATE TABLE orders (id INTEGER, email TEXT, amount REAL)')
        conn.executemany('INSERT INTO orders VALUES (?, ?, ?)', [(i, f'u{i}@example.com', i * 10.0) for i in range(5)])
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ('QUERYAPIGATE_REDIS_URL', 'QUERYAPIGATE_RATE_LIMIT'):
            os.environ.pop(name, None)
        self.app = create_app()
        self.client = self.app.test_client()
        res = self.client.post('/api/v1/connections', json={'name': 'shop', 'db': 'sqlite', 'database': db,
                                                            'active': True}, headers=ADMIN)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        with alerts._lock:
            alerts._refusals.clear()

    def save(self, name='heavy', sql='SELECT id, amount FROM orders ORDER BY id', **fields):
        res = self.client.post('/api/v1/queries', json={'name': name, 'connection_name': 'shop', 'description': 'd',
                                                        'sql': sql, 'publish': True, **fields}, headers=ADMIN)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))

    def key(self, name):
        res = self.client.post('/api/v1/api-keys', json={'name': name, 'connections': ['shop']}, headers=ADMIN)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        return {'X-API-Key': res.get_json()['secret']}

    def version(self, name='heavy'):
        return self.client.get(f'/api/v1/queries/{name}', headers=ADMIN).get_json()['versions'][-1]


class DefinitionTests(QueryLimitsTestCase):
    def test_a_version_carries_them(self):
        self.save(max_concurrent=2, rate_limit='100/minute', rate_limit_burst=5)
        version = self.version()
        self.assertEqual((version['max_concurrent'], version['rate_limit'], version['rate_limit_burst']),
                         (2, '100/minute', 5))
        self.save('plain')
        plain = self.version('plain')
        self.assertEqual((plain['max_concurrent'], plain['rate_limit'], plain['rate_limit_burst']), (None, None, None))

    def test_bad_ones_are_refused(self):
        for label, fields, needle in (
                ('zero at once', {'max_concurrent': 0}, 'max_concurrent'),
                ('too many at once', {'max_concurrent': 1001}, 'max_concurrent'),
                ('a boolean', {'max_concurrent': True}, 'max_concurrent'),
                ('a bad limit', {'rate_limit': 'fast'}, 'rate_limit must look like'),
                ('a burst alone', {'rate_limit_burst': 3}, 'needs a rate limit'),
                ('a burst over the count', {'rate_limit': '2/minute', 'rate_limit_burst': 3}, 'at most')):
            with self.subTest(label):
                res = self.client.post('/api/v1/queries', json={'name': 'q', 'connection_name': 'shop',
                                                                'description': 'd', 'sql': 'SELECT 1', **fields},
                                       headers=ADMIN)
                self.assertEqual(res.status_code, 400, res.get_data(as_text=True))
                self.assertIn(needle, res.get_json()['error'])

    def test_a_new_version_keeps_them_unless_it_says_otherwise(self):
        self.save(rate_limit='100/minute', max_concurrent=3)
        res = self.client.post('/api/v1/queries/heavy/versions', json={'sql': 'SELECT id FROM orders',
                                                                       'connection_name': 'shop', 'description': 'd',
                                                                       'publish': True}, headers=ADMIN)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        self.assertEqual((self.version()['rate_limit'], self.version()['max_concurrent']), ('100/minute', 3))
        res = self.client.post('/api/v1/queries/heavy/versions', json={'sql': 'SELECT id FROM orders',
                                                                       'connection_name': 'shop', 'description': 'd',
                                                                       'rate_limit': None, 'publish': True},
                               headers=ADMIN)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        self.assertEqual((self.version()['rate_limit'], self.version()['max_concurrent']), (None, 3))

    def test_they_change_in_place_on_a_version_audited(self):
        self.save()
        patch = lambda body: self.client.patch('/api/v1/queries/heavy/versions/1', json=body, headers=ADMIN)  # noqa: E731
        res = patch({'rate_limit': '10/minute', 'rate_limit_burst': 2, 'max_concurrent': 4})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual([v['version'] for v in res.get_json()['versions']], [1])  # no new version
        self.assertEqual((self.version()['rate_limit'], self.version()['rate_limit_burst'],
                          self.version()['max_concurrent']), ('10/minute', 2, 4))
        self.assertEqual(self.client.get('/q/heavy', headers=ADMIN).status_code, 200)  # in effect at once
        # clearing the limit clears its burst; a burst over a lowered limit is refused, and nothing changes
        self.assertEqual(patch({'rate_limit': '1/minute'}).status_code, 400)
        self.assertEqual(self.version()['rate_limit'], '10/minute')
        self.assertEqual(patch({'rate_limit': None}).status_code, 200)
        self.assertEqual((self.version()['rate_limit'], self.version()['rate_limit_burst']), (None, None))
        self.assertEqual(self.version()['max_concurrent'], 4)
        entries = self.client.get('/api/v1/audit?action=set_query_limits', headers=ADMIN).get_json()['items']
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0]['changes']['rate_limit'], {'from': '10/minute', 'to': None})

    def test_configuration_as_code_carries_and_keeps_them(self):
        head = {'format': 'queryapigate-config', 'format_version': 1}
        query = {'name': 'heavy', 'connection_name': 'shop', 'description': 'd', 'sql': 'SELECT id FROM orders'}
        res = self.client.post('/api/v1/config/apply', json={**head, 'queries': [
            {**query, 'rate_limit': '30/minute', 'rate_limit_burst': 2}]}, headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual((self.version()['rate_limit'], self.version()['rate_limit_burst']), ('30/minute', 2))
        from queryapigate import configcode
        with self.app.app_context():
            exported = {q['name']: q for q in configcode.export()[0]['queries']}
        self.assertEqual((exported['heavy']['rate_limit'], exported['heavy']['rate_limit_burst']), ('30/minute', 2))
        self.assertNotIn('max_concurrent', exported['heavy'])  # none: left out, as other unset fields are
        # a file that leaves them out - one written before they existed - never lifts them
        res = self.client.post('/api/v1/config/apply', json={**head, 'queries': [query]}, headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(self.version()['rate_limit'], '30/minute')


class RateLimitTests(QueryLimitsTestCase):
    def test_one_budget_across_every_caller_administrators_too(self):
        self.save(rate_limit='3/minute')
        a, b = self.key('a'), self.key('b')
        statuses = [self.client.get('/q/heavy', headers=h).status_code for h in (a, b, ADMIN, a)]
        self.assertEqual(statuses, [200, 200, 200, 429])
        refused = self.client.get('/q/heavy', headers=b)
        body = refused.get_json()
        self.assertEqual((refused.status_code, body['code']), (429, 'query_rate_limited'))
        self.assertIn("'heavy' runs at most 3/minute across all callers", body['error'])
        self.assertGreaterEqual(int(refused.headers['Retry-After']), 1)

    def test_a_burst_caps_the_runs_at_once(self):
        # 6/minute refills one call in 10 s: never during the three, however slow the runner (600/minute, one every
        # 0.1 s, let the third through when a call took 0.18 s under FIPS)
        self.save(rate_limit='6/minute', rate_limit_burst=2)
        self.assertEqual([self.client.get('/q/heavy', headers=ADMIN).status_code for _ in range(3)], [200, 200, 429])

    def test_a_cached_answer_is_not_a_run(self):
        self.save(rate_limit='1/minute', cache_ttl=60)
        self.assertEqual([self.client.get('/q/heavy', headers=ADMIN).status_code for _ in range(3)], [200, 200, 200])
        # another page is another run - and the budget is spent
        self.assertEqual(self.client.get('/q/heavy?page=2&page_size=2', headers=ADMIN).status_code, 429)

    def test_a_schema_lookup_on_the_way_is_not_a_run(self):
        # masking traces the result to its source columns with the connection's schema - read through the engine
        self.save(rate_limit='1/minute', sql='SELECT id, email FROM orders',
                  mask=[{'column': 'orders.email', 'action': 'hash'}])
        res = self.client.get('/q/heavy', headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(self.client.get('/q/heavy', headers=ADMIN).status_code, 429)

    def test_a_stream_is_a_run(self):
        self.save(rate_limit='1/minute')
        self.assertEqual(self.client.get('/q/heavy?stream=true&format=csv', headers=ADMIN).status_code, 200)
        self.assertEqual(self.client.get('/q/heavy?stream=true&format=csv', headers=ADMIN).status_code, 429)

    def test_ad_hoc_sql_on_the_same_tables_is_not_the_query(self):
        self.save(rate_limit='1/minute')
        self.client.get('/q/heavy', headers=ADMIN)
        res = self.client.post('/execute_sql', json={'sql': 'SELECT id, amount FROM orders', 'connection_name': 'shop'},
                               headers=ADMIN)
        self.assertEqual(res.status_code, 200)

    def test_an_mcp_call_is_a_run(self):
        from queryapigate import apikeys, mcp_server
        self.save(rate_limit='1/minute')
        self.assertEqual(self.client.get('/q/heavy', headers=ADMIN).status_code, 200)
        permission = apikeys.authenticate('admin-key')
        result = mcp_server.call_tool_for(self.app, permission, 'heavy', {})
        self.assertTrue(result.get('isError'))
        self.assertEqual(result['structuredContent']['code'], 'query_rate_limited')

    def test_its_refusals_raise_an_alert(self):
        self.save(rate_limit='1/minute')
        for _ in range(11):
            self.client.get('/q/heavy', headers=ADMIN)
        found = {a['id']: a for a in self.client.get('/api/v1/alerts', headers=ADMIN).get_json()['items']}
        self.assertIn('query_limited:heavy', found)
        self.assertEqual(found['query_limited:heavy']['target'], {'type': 'query', 'name': 'heavy'})


class ConcurrencyTests(QueryLimitsTestCase):
    def limits_of(self, maximum):
        with self.app.test_request_context('/'):
            return limits.for_query('heavy', {'max_concurrent': maximum})

    def test_more_runs_at_once_than_it_allows_are_refused(self):
        query = self.limits_of(1)
        with self.app.test_request_context('/'):
            held = limits.acquire(5, query)
            with self.assertRaises(ApiError) as refused:
                limits.acquire(5, query)
            self.assertEqual((refused.exception.status, refused.exception.code), (429, 'query_busy'))
            self.assertIn("'heavy' already has 1 runs in progress", refused.exception.message)
            held.release()
            limits.acquire(5, query).release()  # free again

    def test_a_refusal_gives_back_the_callers_own_slot(self):
        from flask import g

        from queryapigate import apikeys
        query = self.limits_of(1)
        with self.app.test_request_context('/'):
            g.permission = apikeys.OPEN._replace(admin=False, name='k', max_concurrent=1)
            held = limits.acquire(5, query)  # the caller's one slot, and the query's
            with self.assertRaises(ApiError):
                limits.acquire(5, limits.for_query('heavy', {'max_concurrent': 1}))
            held.release()
            # the caller's slot came back when the query's was refused: both are free now
            limits.acquire(5, query).release()

    def test_names_repeat_across_workspaces_so_budgets_carry_the_workspace(self):
        with self.app.test_request_context('/'):
            self.assertEqual(limits.for_query('heavy', {'rate_limit': '5/minute'}).budget, 'default~heavy')
        self.assertIsNone(limits.for_query('heavy', {}))
        self.assertIsNone(limits.for_query('heavy', {'rate_limit': 'nonsense', 'max_concurrent': 0}))  # read leniently


@unittest.skipUnless(os.environ.get('QUERYAPIGATE_TEST_REDIS_URL'), 'set QUERYAPIGATE_TEST_REDIS_URL to run')
class SharedTests(QueryLimitsTestCase):
    def test_one_budget_across_instances(self):
        import uuid

        import redis
        url = os.environ['QUERYAPIGATE_TEST_REDIS_URL']
        name = f'heavy-{uuid.uuid4().hex[:8]}'
        self.save(name, rate_limit='3/minute')
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_REDIS_URL': url}):
            a, b = create_app().test_client(), create_app().test_client()
        statuses = [(a, b)[i % 2].get(f'/q/{name}', headers=ADMIN).status_code for i in range(4)]
        self.assertEqual(statuses, [200, 200, 200, 429])
        bucket = f'qag:ratelimit:query:3/60:default~{name}'
        client = redis.Redis.from_url(url)
        self.addCleanup(client.delete, bucket)
        self.assertTrue(client.exists(bucket))


class DataPlaneTests(QueryLimitsTestCase):
    def test_a_query_with_its_own_limits_is_never_planned(self):
        from queryapigate import dataplane
        saved = {'connection_name': 'shop', 'rate_limit': '5/minute', 'sql_query': 'SELECT 1'}
        result = mock.Mock(prepared={'details': {'db': 'postgres'}, 'sql': 'SELECT 1', 'mask_plan': None,
                                     'search_path': None})
        permission = mock.Mock(admin=False, claims=None, role=None, claim_binding=False, workspace='default',
                               rate_limit=None, quota=None, max_concurrent=None)
        record = {(kind, None): {'x'} for kind in dataplane._ROWS}
        for limited in ({'rate_limit': '5/minute'}, {'max_concurrent': 2}):
            with self.subTest(limited):
                self.assertIsNone(dataplane.build(record, permission, 'heavy', 1, {**saved, **limited}, 'shop', result,
                                                  False))


if __name__ == '__main__':
    unittest.main()
