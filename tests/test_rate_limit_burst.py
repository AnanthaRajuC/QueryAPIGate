"""Bursts on rate limits (2026-12-01): `rate_limit_burst` on a key or role, `QUERYAPIGATE_RATE_LIMIT_BURST` for the
server-wide limit.

A bucket starts full, so before this a `1000/hour` key could spend all 1000 calls in its first second. A burst is the
bucket's size: `1000/hour` with a burst of 20 allows 20 calls at once, then one every 3.6 seconds - and never more than
1000 an hour. The Redis tests run when QUERYAPIGATE_TEST_REDIS_URL is set, as test_shared_rate_limit's do."""
import os
import tempfile
import unittest
import uuid
from unittest import mock

from queryapigate import apikeys, config, create_app, ratelimit
from queryapigate.ratelimit import KeyRateLimiters, RateLimiter
from tests.helpers import create_key, secret_of

REDIS_URL = os.environ.get('QUERYAPIGATE_TEST_REDIS_URL')
ADMIN = {'X-API-Key': 'admin-key'}


class BucketTests(unittest.TestCase):
    """The in-process limiter, on a fake clock."""

    def setUp(self):
        self.now = 1000.0
        self.limiter = RateLimiter(clock=lambda: self.now)

    def hits(self, n, burst=20):
        return [self.limiter.hit('a', 1000, 3600, burst)[0] for _ in range(n)]

    def test_a_burst_caps_the_calls_at_once_and_refills_at_the_limits_rate(self):
        self.assertEqual(self.hits(21), [True] * 20 + [False])
        self.now += 3.6  # 1000/hour: one call every 3.6 seconds
        self.assertEqual(self.hits(2), [True, False])
        self.now += 3600  # an hour idle refills only the burst, not the whole count
        self.assertEqual(self.hits(21), [True] * 20 + [False])

    def test_never_more_than_the_limit_over_its_period(self):
        allowed = 0
        for _ in range(3600):  # an hour, a second at a time, asking ten times a second
            allowed += sum(self.hits(10))
            self.now += 1
        self.assertLessEqual(allowed, 1000 + 20)  # the rate, plus the bucket it started with
        self.assertGreaterEqual(allowed, 1000)

    def test_without_a_burst_the_bucket_holds_the_whole_count_as_before(self):
        self.assertEqual(sum(self.limiter.hit('a', 50, 60)[0] for _ in range(51)), 50)

    def test_a_changed_burst_starts_again(self):
        self.hits(20)
        self.assertEqual(self.hits(1, burst=10), [True])  # a fresh bucket of the new size

    def test_retry_after_is_the_limits_pace(self):
        self.hits(20)
        self.assertEqual(self.limiter.hit('a', 1000, 3600, 20)[2], 4)  # 3.6 s, rounded up

    def test_keys_with_different_bursts_are_counted_apart(self):
        limiters = KeyRateLimiters(clock=lambda: self.now)
        self.assertEqual([limiters.hit('k1', 100, 60, 2)[0] for _ in range(3)], [True, True, False])
        self.assertEqual([limiters.hit('k2', 100, 60, 5)[0] for _ in range(3)], [True, True, True])

    def test_the_bucket_key_names_its_burst(self):
        self.assertEqual(ratelimit.bucket_key('key', 1000, 3600, 20, 'default~k'),
                         'qag:ratelimit:key:1000/3600b20:default~k')
        self.assertEqual(ratelimit.bucket_key('key', 1000, 3600, None, 'default~k'),
                         'qag:ratelimit:key:1000/3600:default~k')  # unchanged without one


class AppTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ('QUERYAPIGATE_RATE_LIMIT', 'QUERYAPIGATE_RATE_LIMIT_BURST', 'QUERYAPIGATE_REDIS_URL'):
            os.environ.pop(name, None)
        self.client = create_app().test_client()

    def post(self, path, body):
        return self.client.post(path, json=body, headers=ADMIN)

    def patch(self, path, body):
        return self.client.patch(path, json=body, headers=ADMIN)


class GrantTests(AppTestCase):
    def test_a_key_with_a_burst_gets_that_many_at_once(self):
        # 6/minute refills one call in 10 s: never during the four calls, however slow the runner (600/minute refilled
        # one every 0.1 s, and a slow PostgreSQL job let the fourth through)
        res = self.post('/api/v1/api-keys', {'name': 'k', 'connections': [], 'rate_limit': '6/minute',
                                             'rate_limit_burst': 3})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        headers = {'X-API-Key': res.get_json()['secret']}
        statuses = [self.client.get('/catalog', headers=headers).status_code for _ in range(4)]
        self.assertEqual(statuses, [200, 200, 200, 429])
        self.assertEqual(self.client.get('/api/v1/api-keys/k', headers=ADMIN).get_json()['rate_limit_burst'], 3)

    def test_a_burst_must_fit_its_limit(self):
        for label, body, needle in (
                ('no limit', {'rate_limit_burst': 5}, 'needs a rate limit'),
                ('over the count', {'rate_limit': '10/minute', 'rate_limit_burst': 11}, 'at most'),
                ('zero', {'rate_limit': '10/minute', 'rate_limit_burst': 0}, 'at least 1'),
                ('not a number', {'rate_limit': '10/minute', 'rate_limit_burst': '5'}, 'whole number'),
                ('a boolean', {'rate_limit': '10/minute', 'rate_limit_burst': True}, 'whole number')):
            with self.subTest(label):
                res = self.post('/api/v1/api-keys', {'name': 'k', 'connections': [], **body})
                self.assertEqual(res.status_code, 400, res.get_data(as_text=True))
                self.assertIn(needle, res.get_json()['error'])
                self.assertIn('rate_limit_burst', res.get_json()['error'])

    def test_clearing_the_limit_clears_its_burst(self):
        self.post('/api/v1/api-keys', {'name': 'k', 'connections': [], 'rate_limit': '10/minute',
                                       'rate_limit_burst': 2})
        self.assertEqual(self.patch('/api/v1/api-keys/k', {'rate_limit': None}).status_code, 200)
        key = self.client.get('/api/v1/api-keys/k', headers=ADMIN).get_json()
        self.assertEqual((key['rate_limit'], key['rate_limit_burst']), (None, None))
        # but a request that clears the limit and sets a burst is refused: a burst of nothing
        res = self.patch('/api/v1/api-keys/k', {'rate_limit': None, 'rate_limit_burst': 2})
        self.assertEqual(res.status_code, 400)

    def test_lowering_the_limit_below_its_burst_is_refused(self):
        self.post('/api/v1/api-keys', {'name': 'k', 'connections': [], 'rate_limit': '10/minute',
                                       'rate_limit_burst': 8})
        res = self.patch('/api/v1/api-keys/k', {'rate_limit': '5/minute'})
        self.assertEqual(res.status_code, 400, res.get_data(as_text=True))
        self.assertEqual(self.patch('/api/v1/api-keys/k', {'rate_limit': '5/minute', 'rate_limit_burst': 5})
                         .status_code, 200)

    def test_a_role_carries_one_and_a_key_made_from_it_copies_it(self):
        res = self.post('/api/v1/roles', {'name': 'partners', 'connections': [], 'rate_limit': '100/minute',
                                          'rate_limit_burst': 4})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        self.assertEqual(self.post('/api/v1/api-keys', {'name': 'k', 'role': 'partners'}).status_code, 201)
        self.assertEqual(self.client.get('/api/v1/api-keys/k', headers=ADMIN).get_json()['rate_limit_burst'], 4)
        self.assertEqual(self.patch('/api/v1/roles/partners', {'rate_limit_burst': None}).status_code, 200)
        self.assertIsNone(self.client.get('/api/v1/roles/partners', headers=ADMIN).get_json()['rate_limit_burst'])

    def test_a_stored_burst_that_no_longer_fits_is_read_as_none(self):
        # as a malformed stored rate_limit is read: never breaking authentication, never a bigger bucket
        entry = {'connections': [], 'rate_limit': '5/minute', 'rate_limit_burst': 50}
        self.assertIsNone(apikeys.permission_from_grants('k', entry).rate_limit_burst)
        self.assertEqual(apikeys.permission_from_grants('k', {**entry, 'rate_limit_burst': 2}).rate_limit_burst, 2)

    def test_configuration_as_code_carries_it(self):
        head = {'format': 'queryapigate-config', 'format_version': 1}
        document = {**head, 'roles': [{'name': 'partners', 'connections': [], 'rate_limit': '100/minute',
                                       'rate_limit_burst': 4}]}
        res = self.client.post('/api/v1/config/apply', json=document, headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(apikeys.list_roles()['partners']['rate_limit_burst'], 4)
        bad = {**head, 'roles': [{'name': 'other', 'connections': [], 'rate_limit_burst': 4}]}
        res = self.client.post('/api/v1/config/apply', json=bad, headers=ADMIN)
        self.assertEqual(res.status_code, 400, res.get_data(as_text=True))
        self.assertIn('rate_limit_burst', res.get_data(as_text=True))


class ServerWideTests(AppTestCase):
    def test_the_server_wide_burst_caps_a_clients_calls_at_once(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_RATE_LIMIT': '6/minute',  # no refill between the calls
                                          'QUERYAPIGATE_RATE_LIMIT_BURST': '2'}):
            client = create_app().test_client()
            self.assertEqual([client.get('/catalog', headers=ADMIN).status_code for _ in range(3)], [200, 200, 429])

    def test_a_bad_burst_stops_startup(self):
        for env in ({'QUERYAPIGATE_RATE_LIMIT_BURST': '5'},  # no limit
                    {'QUERYAPIGATE_RATE_LIMIT': '10/minute', 'QUERYAPIGATE_RATE_LIMIT_BURST': '11'},
                    {'QUERYAPIGATE_RATE_LIMIT': '10/minute', 'QUERYAPIGATE_RATE_LIMIT_BURST': '0'},
                    {'QUERYAPIGATE_RATE_LIMIT': '10/minute', 'QUERYAPIGATE_RATE_LIMIT_BURST': 'two'}):
            with self.subTest(env=env), mock.patch.dict(os.environ, env), self.assertRaises(ValueError) as caught:
                config.check_settings()
            self.assertIn('QUERYAPIGATE_RATE_LIMIT_BURST', str(caught.exception))
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_RATE_LIMIT': '10/minute',
                                          'QUERYAPIGATE_RATE_LIMIT_BURST': '10'}):
            config.check_settings()
            self.assertEqual(config.rate_limit_burst(), 10)


@unittest.skipUnless(REDIS_URL, 'set QUERYAPIGATE_TEST_REDIS_URL to run')
class SharedTests(unittest.TestCase):
    def setUp(self):
        import redis
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
                                               'QUERYAPIGATE_REDIS_URL': REDIS_URL, 'QUERYAPIGATE_RATE_LIMIT': ''})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.redis = redis.Redis.from_url(REDIS_URL)

    def test_a_keys_burst_is_one_bucket_across_instances_named_by_it(self):
        a, b = create_app().test_client(), create_app().test_client()
        name = f'k-{uuid.uuid4().hex[:8]}'
        secret = secret_of(create_key(a, headers=ADMIN, name=name, connections=[], rate_limit='6/minute',
                                      rate_limit_burst=3))  # no refill between the calls
        headers = {'X-API-Key': secret}
        statuses = [(a, b)[i % 2].get('/catalog', headers=headers).status_code for i in range(4)]
        self.assertEqual(statuses, [200, 200, 200, 429])
        bucket = f'qag:ratelimit:key:6/60b3:default~{name}'
        self.addCleanup(self.redis.delete, bucket)
        self.assertTrue(self.redis.exists(bucket))
        self.assertFalse(self.redis.exists(f'qag:ratelimit:key:6/60:default~{name}'))

    def test_the_script_counts_like_the_in_process_limiter_with_a_burst(self):
        shared = ratelimit.SharedRateLimiter(REDIS_URL, f'parity-{uuid.uuid4().hex}', RateLimiter())
        local = RateLimiter()
        self.assertEqual([shared.hit('c', 100, 60, 4)[:2] for _ in range(6)],
                         [local.hit('c', 100, 60, 4)[:2] for _ in range(6)])


if __name__ == '__main__':
    unittest.main()
