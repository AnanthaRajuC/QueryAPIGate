"""Every run of a saved query, counted by the hour (2026-12-02, runcounts.py, schema 22). The Console's figures for a
query - Total runs, Success, durations, runs per day, the Flow tab's last 24 hours - were read from run history, which
keeps each version's newest 50 runs (QUERYAPIGATE_HISTORY_LIMIT) or a sample of them: 120 runs showed as "Total runs
50", and with sampling every failure was kept but only some successes, so the success rate read too low."""
import contextlib
import json
import os
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta
from unittest import mock

import flask

from queryapigate import create_app, db, history, runcounts
from tests import TEST_DATABASE_URL, TEST_RUN_STORE_URL
from tests.helpers import save_query, write_connections

ADMIN = {'X-API-Key': 'admin-key'}


class RunCountTests(unittest.TestCase):
    env = {}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        path = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(path)
        conn.execute('CREATE TABLE film (id INTEGER PRIMARY KEY, title TEXT)')
        conn.executemany('INSERT INTO film VALUES (?, ?)', [(i, f'film {i}') for i in range(1, 6)])
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
                                               'QUERYAPIGATE_HISTORY_LIMIT': '5', **self.env})
        patcher.start()
        self.addCleanup(patcher.stop)
        write_connections({'films': {'db': 'sqlite', 'database': path, 'active': True}})
        self.app = create_app()
        self.client = self.app.test_client()
        self.assertEqual(save_query(self.client, {
            'filename': 'film', 'description': 'Films', 'sql_query': 'SELECT title FROM film WHERE id <= :n',
            'connection_name': 'films', 'query_parameters': {'n': {'type': 'integer', 'required': True}}},
            headers=ADMIN).status_code, 201)

    def run_film(self, n):
        return self.client.get(f'/q/film?n={n}', headers=ADMIN)

    def stats(self, version=None):
        url = '/api/v1/queries/film/stats' + (f'?version={version}' if version is not None else '')
        response = self.client.get(url, headers=ADMIN)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()

    def kept(self):
        return len(self.client.get('/api/v1/queries/film/history?limit=1000', headers=ADMIN).get_json()['items'])

    def test_every_run_is_counted_past_what_history_keeps(self):
        for i in range(12):
            self.assertEqual(self.run_film(i % 5 + 1).status_code, 200)
        if not TEST_RUN_STORE_URL:  # a run store keeps runs by age, not by count
            self.assertEqual(self.kept(), 5)  # QUERYAPIGATE_HISTORY_LIMIT
        stats = self.stats(1)
        self.assertEqual((stats['runs'], stats['errors']), (12, 0))
        self.assertEqual(stats['last_24_hours'], {'runs': 12, 'errors': 0})
        self.assertEqual(stats['avg_rows'], 2.8)  # 1..5 rows twice, then 1 and 2: 33 / 12
        self.assertIsNotNone(stats['avg_duration_ms'])
        self.assertGreaterEqual(stats['max_duration_ms'], stats['avg_duration_ms'])
        today = datetime.now().strftime('%Y-%m-%d')
        self.assertEqual(stats['days'], [{'date': today, 'runs': 12, 'errors': 0}])
        self.assertEqual(stats['keep_days'], runcounts.KEEP_DAYS)
        # times as the API writes them, with the server's offset
        self.assertRegex(stats['last_run_at'], r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$')
        self.assertRegex(stats['since'], r'^\d{4}-\d\d-\d\dT\d\d:00:00[+-]\d\d:\d\d$')

    def test_a_failed_run_is_an_error_and_a_refused_call_is_no_run(self):
        self.assertEqual(self.run_film(2).status_code, 200)
        self.assertEqual(self.client.get('/q/film?n=abc', headers=ADMIN).status_code, 400)  # never ran
        conn = sqlite3.connect(os.path.join(self.tmp.name, 'data.db'))
        conn.execute('ALTER TABLE film RENAME TO gone')  # the database's own error: a run that failed
        conn.commit()
        conn.close()
        self.assertGreaterEqual(self.run_film(2).status_code, 400)
        stats = self.stats()
        self.assertEqual((stats['runs'], stats['errors']), (2, 1))
        self.assertEqual(stats['avg_rows'], 2.0)  # the successful run's rows only

    def test_versions_apart_and_together(self):
        self.run_film(1)
        self.assertEqual(save_query(self.client, {
            'filename': 'film', 'description': 'Films',
            'sql_query': 'SELECT title FROM film WHERE id <= :n ORDER BY id', 'connection_name': 'films',
            'query_parameters': {'n': {'type': 'integer', 'required': True}}},
            headers=ADMIN).status_code, 201)
        self.run_film(1)
        self.run_film(1)
        self.assertEqual(self.stats(1)['runs'], 1)
        self.assertEqual(self.stats(2)['runs'], 2)
        both = self.stats()
        self.assertIsNone(both['version'])
        self.assertEqual(both['runs'], 3)
        self.assertEqual(self.stats(9)['runs'], 0)

    def test_an_unknown_query_is_404(self):
        self.assertEqual(self.client.get('/api/v1/queries/nope/stats', headers=ADMIN).status_code, 404)

    def test_deleting_the_query_deletes_its_counts(self):
        self.run_film(1)
        self.assertEqual(self.stats()['runs'], 1)
        self.assertEqual(self.client.delete('/api/v1/queries/film', headers=ADMIN).status_code, 204)
        with self.app.app_context():
            left = [db.connection().execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0]
                    for table in ('query_run_hours', 'query_run_latency', 'query_caller_hours')]
        self.assertEqual(left, [0, 0, 0])

    def test_a_data_plane_s_reported_runs_are_counted_whether_or_not_it_stored_them(self):
        now = datetime.now().strftime('%Y-%m-%d %H:%M:%S')

        def run(status, rows, seconds):
            entry = {'executed_at': now, 'status': status, 'rows': rows, 'duration_ms': round(seconds * 1000)}
            return {'query': 'film', 'version': 1, 'entry': json.dumps(entry), 'executed_at': now, 'status': status,
                    'key': 'admin', 'connection': 'films', 'transport': 'rest', 'rows': rows, 'dialect': 'sqlite',
                    'method': 'GET', 'http_status': 200 if status == 'success' else 500, 'seconds': seconds,
                    'query_seconds': seconds, 'serialization_seconds': 0.0, 'code': None, 'masked': False}

        with self.app.app_context(), self.app.test_request_context():
            history.record_reported([run('success', 4, 0.010), run('error', 0, 0.030)])
            runcounts.add_reported('default', [run('success', 2, 0.020)])  # recorded in a run store by the data plane
        stats = self.stats(1)
        self.assertEqual((stats['runs'], stats['errors']), (3, 1))
        self.assertEqual(stats['avg_rows'], 3.0)
        self.assertEqual(stats['avg_duration_ms'], 20.0)
        self.assertEqual(stats['max_duration_ms'], 30.0)

    def test_old_counts_are_swept(self):
        self.run_film(1)
        old = (datetime.now() - timedelta(days=runcounts.KEEP_DAYS + 1)).strftime('%Y-%m-%d %H')
        with self.app.app_context():
            with db.transaction() as conn:
                conn.execute("INSERT INTO query_run_hours (workspace, query_name, version, hour, runs, last_run) "
                             "VALUES ('default', 'film', 1, ?, 7, ?)", (old, old + ':00:00'))
                conn.execute("INSERT INTO query_run_latency (workspace, query_name, version, hour, bucket, runs) "
                             "VALUES ('default', 'film', 1, ?, 3, 7)", (old,))
                conn.execute("INSERT INTO query_caller_hours (workspace, query_name, version, hour, caller, source, "
                             "runs, last_run) VALUES ('default', 'film', 1, ?, 'gone', 'rest', 7, ?)",
                             (old, old + ':00:00'))
            self.assertEqual(self.stats()['runs'], 8)
            self.assertEqual(runcounts.sweep(), 3)
        self.assertEqual(self.stats()['runs'], 1)
        self.assertEqual([c['caller'] for c in self.metrics('90d')['callers']], ['admin'])

    def test_a_count_that_can_t_be_written_waits_for_the_next_batch(self):
        with self.app.app_context(), store_away():
            self.run_film(1)
            self.run_film(1)
            runcounts.write()
        self.assertEqual(runcounts.pending_count(), 2)
        self.assertEqual(self.stats()['runs'], 2)
        self.assertEqual(runcounts.pending_count(), 0)
        figures = self.metrics()  # their latency and callers waited too
        self.assertEqual([(c['caller'], c['runs']) for c in figures['callers']], [('admin', 2)])
        self.assertIsNotNone(figures['summary']['p50'])

    def metrics(self, window=None, version=None):
        args = [f'{k}={v}' for k, v in (('window', window), ('version', version)) if v is not None]
        response = self.client.get('/api/v1/queries/film/metrics' + ('?' + '&'.join(args) if args else ''),
                                   headers=ADMIN)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()

    def test_metrics_over_a_window_by_hour_or_day(self):
        for n in (1, 2, 3):
            self.run_film(n)
        self.assertEqual(self.client.get('/q/film', headers=ADMIN).status_code, 400)  # refused: no run
        day = self.metrics()
        self.assertEqual((day['window'], day['step'], len(day['series'])), ('24h', 'hour', 24))
        self.assertEqual([point['runs'] for point in day['series']][-1], 3)  # this hour, last
        self.assertEqual(sum(point['runs'] for point in day['series']), 3)
        summary = day['summary']
        self.assertEqual((summary['runs'], summary['errors'], summary['availability']), (3, 0, 100.0))
        self.assertEqual((summary['rows'], summary['avg_rows']), (6, 2.0))
        for p in ('p50', 'p75', 'p90', 'p95', 'p99'):
            self.assertIsNotNone(summary[p])
            self.assertLessEqual(summary[p], summary['max_ms'])
        self.assertLessEqual(summary['p50'], summary['p99'])
        self.assertEqual([(c['caller'], c['runs']) for c in day['callers']], [('admin', 3)])
        self.assertEqual(day['other_callers'], {'callers': 0, 'runs': 0})
        self.assertEqual([(s['source'], s['runs']) for s in day['sources']], [('rest', 3)])
        self.assertEqual(day['versions'], [{'version': 1, 'runs': [0] * 23 + [3]}])
        self.assertIsNotNone(day['detail_since'])
        self.assertEqual(day['series'][0]['availability'], None)  # an hour without runs
        self.assertEqual(len(self.metrics('7d')['series']), 168)
        for window, days in (('30d', 30), ('90d', 90)):
            figures = self.metrics(window)
            self.assertEqual((figures['step'], len(figures['series'])), ('day', days))
            self.assertEqual(figures['series'][-1]['runs'], 3)
            self.assertTrue(figures['series'][-1]['at'].endswith(' 00:00:00'))
        self.assertEqual(self.metrics(version=1)['versions'], [{'version': 1, 'runs': [0] * 23 + [3]}])
        refused = self.client.get('/api/v1/queries/film/metrics?window=1y', headers=ADMIN)
        self.assertEqual((refused.status_code, refused.get_json()['code']), (400, 'invalid_filter'))
        self.assertEqual(self.client.get('/api/v1/queries/nope/metrics', headers=ADMIN).status_code, 404)

    def test_metrics_of_a_data_plane_s_runs(self):
        now = datetime.now().strftime('%Y-%m-%d %H:%M:%S')

        def run(status, seconds, key):
            return {'query': 'film', 'version': 1, 'executed_at': now, 'status': status, 'key': key, 'rows': 1,
                    'transport': 'rest', 'connection': 'films', 'query_seconds': seconds}

        with self.app.app_context(), self.app.test_request_context():
            runcounts.add_reported('default', [run('success', 0.010, 'partner'), run('success', 0.020, 'partner'),
                                               run('error', 0.030, None), run('success', 0.040, 'partner')])
        figures = self.metrics()
        self.assertEqual(figures['summary']['availability'], 75.0)
        self.assertEqual(figures['summary']['avg_ms'], 25.0)
        self.assertEqual(figures['summary']['max_ms'], 40.0)
        self.assertTrue(15 <= figures['summary']['p50'] <= 25, figures['summary'])  # the bucket of 20 ms: (15, 20]
        self.assertEqual(figures['summary']['p99'], 39.6)  # 0.96 of the way into (30, 40], the one run in it
        self.assertEqual([(c['caller'], c['runs'], c['errors']) for c in figures['callers']],
                         [('partner', 3, 0), (None, 1, 1)])
        self.assertEqual([(s['source'], s['runs']) for s in figures['sources']], [('dataplane', 4)])

    def test_metrics_with_more_callers_than_are_shown(self):
        now = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
        with self.app.app_context(), self.app.test_request_context():
            for i in range(runcounts.TOP_CALLERS + 3):
                runcounts.add('default', 'film', 1, now, 'success', 1, 1, caller=f'key-{i:02}', source='mcp')
            runcounts.add('default', 'film', 1, now, 'success', 1, 1, caller='key-22', source='export')
        figures = self.metrics()
        first = figures['callers'][0]
        self.assertEqual(first['last_run_at'][:19], now.replace(' ', 'T'))  # with the server's offset, as it sends it
        del first['last_run_at']
        self.assertEqual(first, {'caller': 'key-22', 'runs': 2, 'errors': 0, 'avg_ms': 1.0, 'avg_rows': 1.0})
        self.assertEqual(len(figures['callers']), runcounts.TOP_CALLERS)
        self.assertEqual(figures['other_callers'], {'callers': 3, 'runs': 3})
        self.assertEqual([(s['source'], s['runs']) for s in figures['sources']], [('mcp', 23), ('export', 1)])

    def test_metrics_of_every_query_together(self):
        # Observability's Metrics: the workspace's queries together, with runs by query in place of runs by version
        self.assertEqual(save_query(self.client, {
            'filename': 'actors', 'description': 'Actors', 'sql_query': 'SELECT title FROM film',
            'connection_name': 'films'}, headers=ADMIN).status_code, 201)
        for n in (1, 2, 3):
            self.run_film(n)
        now = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
        with self.app.app_context(), self.app.test_request_context():
            runcounts.add('default', 'actors', 1, now, 'success', 5, 4, caller='partner', source='mcp')
            runcounts.add('default', 'actors', 1, now, 'error', 50, 0, caller='partner', source='mcp')
            runcounts.add('elsewhere', 'film', 1, now, 'success', 1, 1, caller='other')  # another workspace
        response = self.client.get('/api/v1/metrics', headers=ADMIN)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        every = response.get_json()
        self.assertNotIn('versions', every)
        self.assertEqual((every['window'], every['step'], len(every['series'])), ('24h', 'hour', 24))
        self.assertEqual((every['summary']['runs'], every['summary']['errors']), (5, 1))
        self.assertEqual(every['summary']['availability'], 80.0)
        self.assertEqual(sum(point['runs'] for point in every['series']), 5)
        self.assertEqual([(q['query'], q['runs'], q['errors'], q['availability']) for q in every['queries']],
                         [('film', 3, 0, 100.0), ('actors', 2, 1, 50.0)])
        actors = every['queries'][1]
        self.assertEqual((actors['avg_ms'], actors['max_ms'], actors['rows']), (27.5, 50.0, 4))
        self.assertTrue(actors['p50'] <= actors['p95'] <= 50.0, actors)
        self.assertIsNotNone(actors['last_run_at'])
        self.assertEqual(every['other_queries'], {'queries': 0, 'runs': 0})
        self.assertEqual(sorted((c['caller'], c['runs']) for c in every['callers']), [('admin', 3), ('partner', 2)])
        self.assertEqual([(s['source'], s['runs']) for s in every['sources']], [('rest', 3), ('mcp', 2)])
        with mock.patch.object(runcounts, 'TOP_QUERIES', 1):
            top = self.client.get('/api/v1/metrics?window=90d', headers=ADMIN).get_json()
        self.assertEqual((top['step'], len(top['series'])), ('day', 90))
        self.assertEqual([q['query'] for q in top['queries']], ['film'])
        self.assertEqual(top['other_queries'], {'queries': 1, 'runs': 2})
        refused = self.client.get('/api/v1/metrics?window=1y', headers=ADMIN)
        self.assertEqual((refused.status_code, refused.get_json()['code']), (400, 'invalid_filter'))

    def test_metrics_over_a_custom_range(self):
        # from and to in place of a window: whole hours, an hour a point up to 7 days, a day a point past that
        hour = datetime.now().replace(minute=0, second=0, microsecond=0)

        def at(moment):
            return moment.strftime('%Y-%m-%d %H:%M:%S')

        with self.app.app_context(), self.app.test_request_context():
            for when, runs in ((hour - timedelta(hours=5), 2), (hour - timedelta(hours=3), 1), (hour, 4)):
                for _ in range(runs):
                    runcounts.add('default', 'film', 1, at(when), 'success', 2, 1, caller='partner')
            runcounts.add('default', 'film', 1, at(hour - timedelta(days=20)), 'error', 2, 0, caller='partner')

        def read(url):
            response = self.client.get(url, headers=ADMIN)
            self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
            return response.get_json()

        start = (hour - timedelta(hours=5)).strftime('%Y-%m-%dT%H:%M')
        end = (hour - timedelta(hours=3) + timedelta(minutes=20)).strftime('%Y-%m-%dT%H:%M')  # up to the next hour
        figures = read(f'/api/v1/queries/film/metrics?from={start}&to={end}')
        self.assertEqual((figures['window'], figures['step'], len(figures['series'])), ('custom', 'hour', 3))
        self.assertEqual([point['runs'] for point in figures['series']], [2, 0, 1])
        self.assertEqual((figures['from'], figures['to']),
                         (at(hour - timedelta(hours=5)), at(hour - timedelta(hours=2))))
        self.assertEqual(figures['summary']['runs'], 3)
        # the end isn't included: to at the current hour leaves its 4 runs out
        exact = read(f'/api/v1/metrics?from={start}&to={hour.strftime("%Y-%m-%dT%H:%M")}')
        self.assertEqual((exact['summary']['runs'], len(exact['series'])), (3, 5))
        self.assertEqual([q['query'] for q in exact['queries']], ['film'])
        # past 7 days, a day a point - partial days at either end counted only inside the range
        month = read(f'/api/v1/metrics?from={(hour - timedelta(days=25)).strftime("%Y-%m-%dT%H:%M")}'
                     f'&to={(hour + timedelta(days=2)).strftime("%Y-%m-%d")}')
        self.assertEqual((month['step'], len(month['series'])), ('day', 26))
        self.assertEqual((month['summary']['runs'], month['summary']['errors']), (8, 1))
        self.assertEqual(month['to'], at(hour + timedelta(hours=1)))  # a to past now stops at this hour's end

        def refused(query):
            response = self.client.get('/api/v1/metrics?' + query, headers=ADMIN)
            self.assertEqual((response.status_code, response.get_json()['code']), (400, 'invalid_filter'), query)
            return response.get_json()['error']

        self.assertIn('go together', refused(f'from={start}'))
        self.assertIn('date and time', refused(f'from=yesterday&to={end}'))
        self.assertIn('before to', refused(f'from={end}&to={start}'))
        self.assertIn('400 days', refused(f'from=2020-01-01&to={end}'))

    def test_a_custom_range_is_whole_hours(self):
        now = datetime(2026, 12, 11, 9, 40)
        self.assertEqual(runcounts.span('2026-12-10T08:59', '2026-12-10 10:00', now=now),
                         (datetime(2026, 12, 10, 8), datetime(2026, 12, 10, 10)))
        self.assertEqual(runcounts.span('2026-12-10', '2026-12-10T10:01', now=now),
                         (datetime(2026, 12, 10), datetime(2026, 12, 10, 11)))
        self.assertEqual(runcounts.span('2026-12-11T09:00', '2027-01-01', now=now)[1], datetime(2026, 12, 11, 10))
        with self.assertRaises(ValueError):
            runcounts.span('2026-12-11T11:00', '2026-12-12', now=now)  # starts after now

    @unittest.skipIf(TEST_DATABASE_URL, 'schema_version is rewound on the SQLite store')
    @unittest.skipIf(TEST_RUN_STORE_URL, "a run store's history isn't in the metadata store to count from")
    def test_an_upgraded_store_counts_the_runs_history_holds(self):
        for n in (1, 2, 3):
            self.run_film(n)
        with self.app.app_context():
            self.stats()  # written
            with db.transaction() as conn:
                conn.execute('DELETE FROM query_run_hours')
                conn.execute("UPDATE execution_history SET entry_json = json_set(entry_json, '$.status', 'error'), "
                             "status = 'error' WHERE rowid = (SELECT MIN(rowid) FROM execution_history)")
                conn.execute('UPDATE schema_version SET version = 21')
            db.init_schema()
            self.assertEqual(db.connection().execute('SELECT version FROM schema_version').fetchone()[0],
                             db.SCHEMA_VERSION)
        stats = self.stats(1)
        self.assertEqual((stats['runs'], stats['errors']), (3, 1))
        self.assertEqual(stats['avg_rows'], 2.5)  # the two that succeeded: 2 and 3 rows
        with self.app.app_context():
            db.init_schema()  # once only: a restart doesn't count them again
        self.assertEqual(self.stats(1)['runs'], 3)


class LatencyBucketTests(unittest.TestCase):
    def test_the_edges_never_change(self):
        # stored by index (query_run_latency.bucket): a changed edge would misread every hour already counted
        edges = runcounts.LATENCY_EDGES_MS
        self.assertEqual(len(edges), 65)
        self.assertEqual(edges[:12], (0.1, 0.125, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.8, 1, 1.25))
        self.assertEqual(edges[-6:], (80000, 100_000, 150_000, 200_000, 300_000, 600_000))
        self.assertEqual(list(edges), sorted(set(edges)))
        self.assertEqual([runcounts.bucket(ms) for ms in (0, 0.1, 0.11, 1, 1.1, 600_000, 600_001)],
                         [0, 0, 1, 10, 11, 64, 65])

    def test_percentiles(self):
        percentile = runcounts.percentile
        self.assertIsNone(percentile({}, 50))
        one = {runcounts.bucket(20): 1}  # (15, 20]
        self.assertEqual(percentile(one, 50), 17.5)
        self.assertEqual(percentile(one, 50, max_ms=16), 16)  # never above the slowest run
        spread = {runcounts.bucket(1): 90, runcounts.bucket(100): 10}  # 90 in (0.8, 1], 10 in (80, 100]
        self.assertLessEqual(percentile(spread, 50), 1)
        self.assertLessEqual(percentile(spread, 90), 1)
        self.assertTrue(80 < percentile(spread, 95) <= 100)
        self.assertEqual(percentile({65: 2}, 99, max_ms=900_000), 897_000.0)  # past the last edge: up to the max


class SampledRunCountTests(RunCountTests):
    """With history sampling every successful run out, history holds only the failures - the counts hold them all."""
    env = {'QUERYAPIGATE_HISTORY_SAMPLE_RATE': '0.000001'}

    def test_every_run_is_counted_past_what_history_keeps(self):
        for _ in range(4):
            self.run_film(1)
        self.assertEqual(self.kept(), 0)
        self.assertEqual(self.stats()['runs'], 4)

    test_an_upgraded_store_counts_the_runs_history_holds = None  # history holds nothing to seed from


@contextlib.contextmanager
def store_away():
    """Every run-count write fails: Postgres's through db.transaction(), SQLite's one statement (_write_sqlite())."""
    with mock.patch.object(db, 'transaction', side_effect=OSError('store away')), \
            mock.patch.object(runcounts, '_write_sqlite', side_effect=OSError('store away')):
        yield


class ImmediateRunCountTests(RunCountTests):
    """A flush interval of 0 writes each run in its own request: its count too."""
    env = {'QUERYAPIGATE_HISTORY_FLUSH_INTERVAL': '0'}

    def test_a_count_that_can_t_be_written_waits_for_the_next_batch(self):
        with self.app.test_request_context(), store_away():
            flask.g.request_id = 'test'  # what the request's own hook sets, for the warning's log line
            runcounts.add('default', 'film', 1, None, 'success', 1, 1)
        self.assertEqual(runcounts.pending_count(), 1)
        self.assertEqual(self.stats()['runs'], 1)


if __name__ == '__main__':
    unittest.main()
