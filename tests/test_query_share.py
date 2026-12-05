"""Every saved query's share of a process's request threads (QUERYAPIGATE_QUERY_SHARE, default 0.5, ADR 0036).

The production test (2026-12-04, runs 5 and 6) saw a few 20-30 s calls of one query hold Python's 8 threads, and every
other query's calls wait behind them. A slow query - one of its runs here has passed limits.SLOW, now or in the last
limits.SLOW_FOR - may now hold at most its share of the threads; its further calls are refused at once with 503
query_share. A fast query is never refused, however many threads it holds. The data plane's share of its pool is the
same setting (dataplane/tests/test_pool_share.py)."""
import os
import re
import sqlite3
import tempfile
import time
import unittest
from unittest import mock

from flask import g

from queryapigate import apikeys, config, create_app, limits
from queryapigate.errors import ApiError

ADMIN = {'X-API-Key': 'admin-key'}


class ShareTestCase(unittest.TestCase):
    threads = '8'

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        db = os.path.join(self.tmp.name, 'shop.db')
        conn = sqlite3.connect(db)
        conn.execute('CREATE TABLE orders (id INTEGER, amount REAL)')
        conn.executemany('INSERT INTO orders VALUES (?, ?)', [(i, i * 10.0) for i in range(5)])
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
                                               'QUERYAPIGATE_THREADS': self.threads})
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ('QUERYAPIGATE_REDIS_URL', 'QUERYAPIGATE_RATE_LIMIT', 'QUERYAPIGATE_QUERY_SHARE'):
            os.environ.pop(name, None)
        limits._shares.clear()
        self.addCleanup(limits._shares.clear)
        self.app = create_app()
        self.client = self.app.test_client()
        res = self.client.post('/api/v1/connections', json={'name': 'shop', 'db': 'sqlite', 'database': db,
                                                            'active': True}, headers=ADMIN)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))

    def save(self, name, **fields):
        res = self.client.post('/api/v1/queries', json={'name': name, 'connection_name': 'shop', 'description': 'd',
                                                        'sql': 'SELECT id, amount FROM orders ORDER BY id',
                                                        'publish': True, **fields}, headers=ADMIN)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))

    def take(self, name, count):
        """``count`` runs of ``name`` held at once, as limits.acquire() takes them for app.run_saved()."""
        with self.app.test_request_context('/'):
            g.request_id = 'test'  # as every request has, for the log
            return [limits.acquire(5, limits.of_query(name, {})) for _ in range(count)]


class SettingTests(unittest.TestCase):
    def test_how_many_threads_a_query_may_hold(self):
        self.assertEqual(limits.share_of(8, 0.5), 4)
        self.assertEqual(limits.share_of(16, 0.5), 8)
        self.assertEqual(limits.share_of(3, 0.1), 1)  # at least one
        self.assertIsNone(limits.share_of(8, 1.0))  # all of them: no share
        self.assertIsNone(limits.share_of(1, 0.5))  # one thread: nothing to share

    def test_the_setting(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop('QUERYAPIGATE_QUERY_SHARE', None)
            self.assertEqual(config.query_share(), 0.5)
            for good, value in (('1', 1.0), ('0.25', 0.25), (' .75 ', 0.75)):
                os.environ['QUERYAPIGATE_QUERY_SHARE'] = good
                self.assertEqual(config.query_share(), value)
            for bad in ('0', '-0.5', '1.5', 'half', 'nan', 'inf', '0.2_5'):
                os.environ['QUERYAPIGATE_QUERY_SHARE'] = bad
                self.assertEqual(config.query_share(), 0.5, bad)
                with self.assertRaises(ValueError) as refused:
                    config.check_settings()
                self.assertIn('QUERYAPIGATE_QUERY_SHARE', str(refused.exception))


class ShareTests(ShareTestCase):
    def test_a_fast_query_is_never_refused(self):
        held = self.take('heavy', 8)  # every thread, each run just started
        for run in held:
            run.release()

    def test_a_slow_query_holds_its_share_and_no_more(self):
        with mock.patch.object(limits, 'SLOW', 0.05):
            held = self.take('heavy', 4)
            time.sleep(0.06)  # its runs are slow now
            with self.assertRaises(ApiError) as refused:
                self.take('heavy', 1)
            error = refused.exception
            self.assertEqual((error.status, error.code, error.extra['retry_after']), (503, 'query_share', 1))
            self.assertIn("'heavy' is slow right now and already runs 4 calls at once here", error.message)
            self.take('light', 4)[0].release()  # another query takes the other threads
            held.pop().release()
            held.append(self.take('heavy', 1)[0])  # a thread of its own share came back
            for run in held:
                run.release()

    def test_a_query_stays_slow_for_a_while_after_a_slow_run(self):
        with mock.patch.object(limits, 'SLOW', 0.05), mock.patch.object(limits, 'SLOW_FOR', 0.3):
            run, = self.take('heavy', 1)
            time.sleep(0.06)
            run.release()  # it ended slow
            held = self.take('heavy', 4)  # fresh runs, but the query was slow a moment ago
            with self.assertRaises(ApiError):
                self.take('heavy', 1)
            for run in held:
                run.release()
            time.sleep(0.3)  # no longer
            for run in self.take('heavy', 6):  # fresh runs of a fast query again: every thread
                run.release()

    def test_a_stream_read_slowly_does_not_make_its_query_slow(self):
        """Once a stream's first row is out, the time it takes is the client's reading: a caller streaming slowly must
        not get every other caller of the query refused (graduation review, 2026-12-04)."""
        with mock.patch.object(limits, 'SLOW', 0.05):
            held = self.take('export', 4)
            for run in held:
                run.renew()  # each stream's first row, at once: a fast query
            time.sleep(0.06)  # the clients read slowly
            more = self.take('export', 2)  # not refused: the query isn't slow
            for run in held + more:
                run.release()
            self.assertNotIn('default~export', limits._shares._slow_until)

    def test_a_stream_slow_to_its_first_row_is_slow(self):
        with mock.patch.object(limits, 'SLOW', 0.05):
            held = self.take('export', 4)
            time.sleep(0.06)  # the database took this long to its first row
            held[0].renew()
            for run in held[1:]:
                run.renew()
            with self.assertRaises(ApiError):
                self.take('export', 1)
            for run in held:
                run.release()

    def test_a_refusal_after_it_gives_its_share_back(self):
        with mock.patch.object(limits, 'SLOW', 0.0), self.app.test_request_context('/'):
            g.permission = apikeys.OPEN._replace(admin=False, name='k', max_concurrent=1)
            g.request_id = 'test'
            other = limits.acquire(5, limits.of_query('light', {}))  # the caller's one slot
            with self.assertRaises(ApiError) as refused:
                limits.acquire(5, limits.of_query('heavy', {}))
            self.assertEqual(refused.exception.code, 'too_many_concurrent')
            self.assertNotIn('default~heavy', limits._shares._running)
            other.release()

    def test_names_repeat_across_workspaces_so_shares_carry_the_workspace(self):
        with self.app.test_request_context('/'):
            self.assertEqual(limits.of_query('heavy', {}).budget, 'default~heavy')
            self.assertEqual(limits.of_query('heavy', {'max_concurrent': 2}).max_concurrent, 2)


class ThroughTheApiTests(ShareTestCase):
    threads = '2'  # a share of 1

    def test_a_call_over_a_slow_query_s_share_is_refused_with_503(self):
        self.save('heavy')
        self.save('light')
        before = self.refused('heavy')
        with mock.patch.object(limits, 'SLOW', 0.0), self.assertLogs('queryapigate', 'WARNING') as logs:
            held = self.take('heavy', 1)
            refused = self.client.get('/q/heavy', headers=ADMIN)
            self.assertEqual(refused.status_code, 503, refused.get_data(as_text=True))
            self.assertEqual(refused.get_json()['code'], 'query_share')
            self.assertEqual(refused.headers['Retry-After'], '1')
            self.assertEqual(self.client.get('/q/heavy', headers=ADMIN).status_code, 503)
            self.assertEqual(self.client.get('/q/light', headers=ADMIN).status_code, 200)
            held[0].release()
            self.assertEqual(self.client.get('/q/heavy', headers=ADMIN).status_code, 200)
        said = [line for line in logs.output if 'holds its share' in line]
        self.assertEqual(len(said), 1, logs.output)  # once per query
        self.assertIn("Saved query 'heavy' is slow and holds its share of this process's request threads (1 of 2",
                      said[0])
        self.assertEqual(self.refused('heavy') - before, 2)

    def refused(self, query):
        """queryapigate_query_share_refused_total for ``query``: the counters are this process's, across tests."""
        found = re.search(rf'^queryapigate_query_share_refused_total{{query="{query}"}} (\d+)$',
                          self.client.get('/metrics').get_data(as_text=True), re.M)
        return int(found.group(1)) if found else 0

    def test_ten_refusals_in_an_hour_raise_an_alert(self):
        from queryapigate import alerts
        self.save('heavy')
        with alerts._lock:
            alerts._refusals.clear()
        self.addCleanup(alerts._refusals.clear)

        def alert():
            items = self.client.get('/api/v1/alerts', headers=ADMIN).get_json()['items']
            return next((a for a in items if a['id'] == 'query_share:heavy'), None)
        with mock.patch.object(limits, 'SLOW', 0.0), self.assertLogs('queryapigate', 'WARNING'):
            held = self.take('heavy', 1)
            for _ in range(9):
                self.client.get('/q/heavy', headers=ADMIN)
            self.assertIsNone(alert())  # a few are normal
            self.client.get('/q/heavy', headers=ADMIN)
            held[0].release()
        found = alert()
        self.assertEqual((found['kind'], found['severity'], found['target']),
                         ('query_share', 'warning', {'type': 'query', 'name': 'heavy'}))
        self.assertIn("Saved query 'heavy' is slow and holding its share", found['title'])
        self.assertIn('10 calls refused in the last hour with 503 query_share', found['detail'])

    def test_a_cached_answer_takes_no_share(self):
        self.save('heavy', cache_ttl=60)
        self.assertEqual(self.client.get('/q/heavy', headers=ADMIN).status_code, 200)
        with mock.patch.object(limits, 'SLOW', 0.0):
            held = self.take('heavy', 1)
            self.assertEqual(self.client.get('/q/heavy', headers=ADMIN).status_code, 200)
            held[0].release()

    def test_1_turns_it_off(self):
        self.save('heavy')
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_QUERY_SHARE': '1'}), mock.patch.object(limits, 'SLOW', 0.0):
            held = self.take('heavy', 1)
            self.assertEqual(self.client.get('/q/heavy', headers=ADMIN).status_code, 200)
            held[0].release()


if __name__ == '__main__':
    unittest.main()
