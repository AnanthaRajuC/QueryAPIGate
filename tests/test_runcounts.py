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
            left = db.connection().execute('SELECT COUNT(*) FROM query_run_hours').fetchone()[0]
        self.assertEqual(left, 0)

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
            self.assertEqual(self.stats()['runs'], 8)
            self.assertEqual(runcounts.sweep(), 1)
        self.assertEqual(self.stats()['runs'], 1)

    def test_a_count_that_can_t_be_written_waits_for_the_next_batch(self):
        with self.app.app_context(), store_away():
            self.run_film(1)
            self.run_film(1)
            runcounts.write()
        self.assertEqual(runcounts.pending_count(), 2)
        self.assertEqual(self.stats()['runs'], 2)
        self.assertEqual(runcounts.pending_count(), 0)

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
