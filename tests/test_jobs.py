"""Async jobs (ADR 0035, jobs.py): `Prefer: respond-async` answers 202 with a Location, a runner runs the call later as
its caller is then, and the result is the caller's alone."""
import gzip
import json
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import create_app, db, history, jobs, runstore
from tests.helpers import create_key, save_query, secret_of, write_connections

ADMIN = {'X-API-Key': 'admin-key'}
ASYNC = {'Prefer': 'respond-async'}


class JobsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(self.path)
        conn.execute('CREATE TABLE orders (id INTEGER PRIMARY KEY, item TEXT, price REAL)')
        conn.executemany('INSERT INTO orders (item, price) VALUES (?, ?)', [(f'item{i}', i * 1.5) for i in range(30)])
        conn.commit()
        conn.close()
        self.env = {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
                    'QUERYAPIGATE_ALLOW_WRITES': '1', 'QUERYAPIGATE_JOBS': '1',
                    'QUERYAPIGATE_HISTORY_FLUSH_INTERVAL': '0'}
        patcher = mock.patch.dict(os.environ, self.env)
        patcher.start()
        self.addCleanup(patcher.stop)
        jobs.AUTO_START = False
        self.addCleanup(setattr, jobs, 'AUTO_START', True)
        write_connections({'shop': {'db': 'sqlite', 'database': self.path, 'active': True}})
        self.app = create_app()
        self.client = self.app.test_client()
        for name, sql in (('orders', 'SELECT id, item FROM orders WHERE id <= :upto ORDER BY id'),
                          ('add_order', 'INSERT INTO orders (item, price) VALUES (:item, 1)')):
            res = save_query(self.client, {'filename': name, 'sql_query': sql, 'connection_name': 'shop',
                                           'description': name}, headers=ADMIN)
            self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        self.reader = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='reader',
                                                         queries=['orders']))}
        self.other = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='other', queries=['orders']))}

    def submit(self, headers=None, path='/q/orders?upto=3', **kwargs):
        return self.client.get(path, headers={**(headers or self.reader), **ASYNC}, **kwargs)

    def finished_event(self):
        """The job.finished event, from whichever store keeps the event log - a run store's, when one is set."""
        sql = "SELECT key_name, query_name, status, payload_json FROM events WHERE type = 'job.finished'"
        if runstore.enabled():
            history.flush()
            rows = runstore.query(sql)
            return rows[0] if rows else None
        return db.connection().execute(sql).fetchone()

    def run_all(self):
        ran = 0
        while jobs.run_next(self.app):
            ran += 1
        return ran

    def count(self):
        conn = sqlite3.connect(self.path)
        try:
            return conn.execute('SELECT COUNT(*) FROM orders').fetchone()[0]
        finally:
            conn.close()

    # ---- submitting and fetching ----

    def test_a_query_made_again_under_the_same_name_is_not_the_one_asked_for(self):
        self.assertEqual(self.submit().status_code, 202)
        self.assertEqual(self.client.delete('/api/v1/queries/orders', headers=ADMIN,
                                            json={'reason': 'r'}).status_code, 204)
        self.assertEqual(save_query(self.client, {
            'filename': 'orders', 'sql_query': 'SELECT price FROM orders WHERE id <= :upto', 'connection_name': 'shop',
            'description': 'another'}, headers=ADMIN).status_code, 201)
        self.run_all()
        job = self.client.get('/api/v1/jobs', headers=self.reader).get_json()['items'][0]
        self.assertEqual((job['status'], job['error']['code']), ('failed', 'query_not_found'))

    def test_a_job_is_accepted_run_and_its_result_fetched(self):
        res = self.submit()
        self.assertEqual(res.status_code, 202, res.get_data(as_text=True))
        self.assertEqual(res.headers['Preference-Applied'], 'respond-async')
        job = res.get_json()
        self.assertTrue(job['id'].startswith('job_') and len(job['id']) == 36)
        self.assertEqual(res.headers['Location'], f'/api/v1/jobs/{job["id"]}')
        self.assertEqual(job['status'], 'queued')
        self.assertEqual(job['query'], 'orders')
        polled = self.client.get(res.headers['Location'], headers=self.reader)
        self.assertEqual(polled.get_json()['status'], 'queued')
        self.assertIn('Retry-After', polled.headers)
        self.assertEqual(self.run_all(), 1)
        done = self.client.get(res.headers['Location'], headers=self.reader).get_json()
        self.assertEqual(done['status'], 'succeeded', done)
        self.assertEqual(done['rows'], 3)
        self.assertEqual(done['result_url'], f'/api/v1/jobs/{job["id"]}/result')
        result = self.client.get(done['result_url'], headers=self.reader)
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.headers['Content-Type'], 'application/json')
        self.assertEqual(result.headers['X-Row-Count'], '3')
        sync = self.client.get('/q/orders?upto=3', headers=self.reader)
        self.assertEqual(result.get_json(), sync.get_json())

    def test_the_whole_result_not_a_page(self):
        res = self.submit(path='/q/orders?upto=25')
        self.run_all()
        result = self.client.get(f'/api/v1/jobs/{res.get_json()["id"]}/result', headers=self.reader)
        self.assertEqual(len(result.get_json()), 25)

    def test_csv_and_a_client_that_accepts_gzip(self):
        res = self.submit(path='/q/orders?upto=2&format=csv')
        self.run_all()
        url = f'/api/v1/jobs/{res.get_json()["id"]}/result'
        plain = self.client.get(url, headers=self.reader)
        self.assertEqual(plain.get_data(as_text=True).splitlines(), ['id,item', '1,item0', '2,item1'])
        self.assertIn('attachment', plain.headers['Content-Disposition'])
        packed = self.client.get(url, headers={**self.reader, 'Accept-Encoding': 'gzip'})
        self.assertEqual(packed.headers['Content-Encoding'], 'gzip')
        self.assertEqual(gzip.decompress(packed.get_data()), plain.get_data())

    def test_ad_hoc_sql_as_a_job(self):
        res = self.client.post('/execute_sql', json={'sql': 'SELECT COUNT(*) AS n FROM orders',
                                                     'connection_name': 'shop'}, headers={**ADMIN, **ASYNC})
        self.assertEqual(res.status_code, 202, res.get_data(as_text=True))
        self.assertIsNone(res.get_json()['query'])
        self.assertEqual(res.get_json()['kind'], 'adhoc')
        self.run_all()
        result = self.client.get(f'/api/v1/jobs/{res.get_json()["id"]}/result', headers=ADMIN)
        self.assertEqual(result.get_json(), [{'n': 30}])

    def test_with_jobs_off_the_preference_is_ignored(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_JOBS': '0'}):
            res = self.submit()
            self.assertEqual(res.status_code, 200)
            self.assertNotIn('Preference-Applied', res.headers)
            self.assertEqual(len(res.get_json()), 3)
            self.assertEqual(self.client.get('/api/v1/jobs', headers=self.reader).get_json()['code'],
                             'jobs_disabled')

    def test_the_preference_among_others(self):
        res = self.client.get('/q/orders?upto=1', headers={**self.reader, 'Prefer': 'return=minimal, RESPOND-ASYNC'})
        self.assertEqual(res.status_code, 202)

    def test_paging_and_formats_a_job_cannot_have(self):
        for path in ('/q/orders?upto=3&page=2', '/q/orders?upto=3&page_size=5'):
            res = self.submit(path=path)
            self.assertEqual(res.status_code, 400, path)
            self.assertEqual(res.get_json()['code'], 'invalid_paging')
        res = self.submit(path='/q/orders?upto=3&format=xml')
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.get_json()['code'], 'invalid_format')

    def test_a_call_that_would_be_refused_is_refused_at_once(self):
        res = self.submit(path='/q/add_order?item=x')  # reader has no grant to it
        self.assertEqual(res.status_code, 403)
        res = self.client.post('/execute_sql', json={'sql': 'DELETE FROM orders', 'connection_name': 'shop'},
                               headers={**self.writer_without_writes(), **ASYNC})
        self.assertEqual(res.status_code, 403, res.get_data(as_text=True))
        self.assertEqual(self.count(), 30)
        with db.transaction() as conn:
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM jobs').fetchone()[0], 0)

    def writer_without_writes(self):
        return {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='nowrites', connections=['shop']))}

    # ---- whose it is ----

    def test_a_job_is_its_callers_alone(self):
        job_id = self.submit().get_json()['id']
        self.run_all()
        for path in (f'/api/v1/jobs/{job_id}', f'/api/v1/jobs/{job_id}/result'):
            res = self.client.get(path, headers=self.other)
            self.assertEqual(res.status_code, 404, path)
            self.assertEqual(res.get_json()['code'], 'job_not_found')
        self.assertEqual(self.client.delete(f'/api/v1/jobs/{job_id}', headers=self.other).status_code, 404)
        self.assertEqual(self.client.get('/api/v1/jobs', headers=self.other).get_json()['items'], [])
        self.assertEqual(self.client.get('/api/v1/jobs/job_nope', headers=self.reader).status_code, 404)

    def test_an_administrator_sees_status_never_the_call_or_the_rows(self):
        job_id = self.submit().get_json()['id']
        self.run_all()
        seen = self.client.get(f'/api/v1/jobs/{job_id}', headers=ADMIN).get_json()
        self.assertEqual(seen['status'], 'succeeded')
        self.assertEqual(seen['caller'], 'reader')
        self.assertNotIn('request', seen)
        self.assertEqual(self.client.get(f'/api/v1/jobs/{job_id}/result', headers=ADMIN).status_code, 404)
        listed = self.client.get('/api/v1/jobs', headers=ADMIN).get_json()['items']
        self.assertEqual([j['id'] for j in listed], [job_id])
        self.assertNotIn('request', listed[0])
        self.assertEqual(self.client.get('/api/v1/jobs?mine=true', headers=ADMIN).get_json()['items'], [])
        own = self.client.get(f'/api/v1/jobs/{job_id}', headers=self.reader).get_json()
        self.assertEqual(own['request']['query_string'], [['upto', '3']])

    def test_a_new_key_with_a_deleted_keys_name_does_not_get_its_jobs(self):
        job_id = self.submit().get_json()['id']
        self.run_all()
        waiting = self.submit().get_json()['id']
        self.assertEqual(self.client.delete('/api/v1/api-keys/reader', headers=ADMIN).status_code, 204)
        # at once - in the same second, which created_at can't tell apart: a deleted key's jobs went with it
        again = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='reader', queries=['orders']))}
        self.run_all()
        for job in (job_id, waiting):
            self.assertEqual(self.client.get(f'/api/v1/jobs/{job}', headers=again).status_code, 404)
            self.assertIsNone(jobs._load(job))
        self.assertEqual(self.client.get('/api/v1/jobs', headers=again).get_json()['items'], [])

    def test_a_key_revoked_while_its_job_waited_fails_it(self):
        job_id = self.submit().get_json()['id']
        res = self.client.patch('/api/v1/api-keys/reader', json={'active': False}, headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.run_all()
        row = jobs._load(job_id)
        self.assertEqual(row['status'], 'failed')
        self.assertEqual(json.loads(row['details_json'])['error']['code'], 'unauthorized')

    # ---- the queue ----

    def test_a_caller_has_a_capped_number_of_jobs_waiting(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_JOB_MAX_QUEUED': '2'}):
            self.assertEqual(self.submit().status_code, 202)
            self.assertEqual(self.submit().status_code, 202)
            res = self.submit()
            self.assertEqual(res.status_code, 429)
            self.assertEqual(res.get_json()['code'], 'too_many_jobs')
            self.assertEqual(self.submit(headers=self.other).status_code, 202)  # another caller's own count
            self.run_all()
            self.assertEqual(self.submit().status_code, 202)

    def test_cancel_a_queued_job_and_it_never_runs(self):
        job_id = self.submit().get_json()['id']
        res = self.client.delete(f'/api/v1/jobs/{job_id}', headers=self.reader)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.get_json()['status'], 'cancelled')
        self.assertEqual(self.run_all(), 0)
        again = self.client.delete(f'/api/v1/jobs/{job_id}', headers=self.reader)
        self.assertEqual(again.status_code, 409)
        self.assertEqual(again.get_json()['code'], 'job_finished')
        self.assertEqual(self.client.get(f'/api/v1/jobs/{job_id}/result', headers=self.reader).status_code, 409)

    def test_a_running_job_asked_to_cancel_stops(self):
        job_id = self.submit(path='/q/orders?upto=30').get_json()['id']
        row = jobs._claim('me')
        with db.transaction() as conn:
            conn.execute('UPDATE jobs SET cancel_requested = 1 WHERE id = ?', (job_id,))
        row = jobs._load(job_id)
        jobs.run(self.app, row)
        self.assertEqual(jobs._load(job_id)['status'], 'cancelled')

    def test_a_cancel_reaches_a_running_job_between_rows(self):
        job_id = self.submit(path='/q/orders?upto=30').get_json()['id']
        row = jobs._claim('me')
        real = jobs._store_stream

        def cancel_first(response, as_json, cancelled, deadline):
            cancelled.set()
            return real(response, as_json, cancelled, deadline)

        with mock.patch.object(jobs, '_store_stream', cancel_first):
            jobs.run(self.app, row)
        self.assertEqual(jobs._load(job_id)['status'], 'cancelled')

    def test_an_administrator_with_jobs_cancel_may_cancel_anyones(self):
        job_id = self.submit().get_json()['id']
        res = self.client.delete(f'/api/v1/jobs/{job_id}', headers=ADMIN)
        self.assertEqual(res.status_code, 200)
        entries = self.client.get('/api/v1/audit?action=cancel_job', headers=ADMIN).get_json()['items']
        self.assertEqual([(e['target'], e['changes']['caller']) for e in entries], [(job_id, 'reader')])

    # ---- writes, idempotency ----

    def test_a_write_as_a_job_and_a_retried_submit_gets_the_same_job(self):
        headers = {**ADMIN, **ASYNC, 'Idempotency-Key': 'add-1'}
        first = self.client.post('/q/add_order', json={'params': {'item': 'pen'}}, headers=headers)
        self.assertEqual(first.status_code, 202, first.get_data(as_text=True))
        self.assertTrue(first.get_json()['writes'])
        again = self.client.post('/q/add_order', json={'params': {'item': 'pen'}}, headers=headers)
        self.assertEqual(again.status_code, 202)
        self.assertEqual(again.get_json()['id'], first.get_json()['id'])
        self.assertEqual(again.headers['Location'], first.headers['Location'])
        self.assertEqual(again.headers['Idempotent-Replayed'], 'true')
        self.assertEqual(self.run_all(), 1)
        self.assertEqual(self.count(), 31)
        self.assertEqual(jobs._load(first.get_json()['id'])['status'], 'succeeded')

    def test_a_read_submitted_twice_with_a_key_is_one_job(self):
        headers = {**self.reader, **ASYNC, 'Idempotency-Key': 'report-1'}
        first = self.client.get('/q/orders?upto=3', headers=headers)
        again = self.client.get('/q/orders?upto=3', headers=headers)
        self.assertEqual(first.get_json()['id'], again.get_json()['id'])
        sync = self.client.get('/q/orders?upto=3', headers={**self.reader, 'Idempotency-Key': 'report-1'})
        self.assertEqual(sync.status_code, 200)  # not async: a read run at once ignores the key

    # ---- what a job leaves behind ----

    def test_its_run_is_in_history_as_a_job_and_its_end_is_an_event(self):
        job_id = self.submit().get_json()['id']
        self.run_all()
        runs = self.client.get('/api/v1/queries/orders/history', headers=ADMIN).get_json()['items']
        self.assertEqual(runs[0]['transport'], 'job')
        self.assertEqual(runs[0]['key_name'], 'reader')
        row = self.finished_event()
        self.assertEqual((row['key_name'], row['query_name'], row['status']), ('reader', 'orders', 'success'))
        payload = json.loads(row['payload_json'])
        self.assertEqual((payload['job'], payload['status'], payload['rows']), (job_id, 'succeeded', 3))
        self.assertNotIn('rows_data', payload)
        self.assertEqual(payload['result_url'], f'/api/v1/jobs/{job_id}/result')

    def test_a_failed_job_says_why(self):
        with sqlite3.connect(self.path) as conn:
            conn.execute('DROP TABLE orders')
        job_id = self.submit().get_json()['id']
        self.run_all()
        job = self.client.get(f'/api/v1/jobs/{job_id}', headers=self.reader).get_json()
        self.assertEqual(job['status'], 'failed')
        self.assertTrue(job['error']['code'])
        self.assertNotIn('detail', job['error'])  # a saved query's caller doesn't get the database's text
        row = self.finished_event()
        self.assertEqual(row['status'], 'error')

    def test_a_result_too_large_to_keep_fails_the_job(self):
        with mock.patch.object(jobs.config, 'job_result_max_bytes', return_value=64):
            job_id = self.submit(path='/q/orders?upto=30').get_json()['id']
            self.run_all()
        job = jobs._load(job_id)
        self.assertEqual(job['status'], 'failed')
        self.assertEqual(json.loads(job['details_json'])['error']['code'], 'job_result_too_large')

    def test_an_expired_result_is_gone(self):
        job_id = self.submit().get_json()['id']
        self.run_all()
        with db.transaction() as conn:
            conn.execute('UPDATE jobs SET result_expires_at = 1 WHERE id = ?', (job_id,))
        jobs.sweep()
        res = self.client.get(f'/api/v1/jobs/{job_id}/result', headers=self.reader)
        self.assertEqual(res.status_code, 410)
        self.assertEqual(res.get_json()['code'], 'job_result_expired')
        with db.transaction() as conn:
            conn.execute("UPDATE jobs SET finished_at = '2000-01-01 00:00:00' WHERE id = ?", (job_id,))
        jobs.sweep()
        self.assertIsNone(jobs._load(job_id))

    def test_a_runner_that_stopped_its_read_runs_again_once(self):
        job_id = self.submit().get_json()['id']
        for attempt in (1, 2):
            self.assertIsNotNone(jobs._claim('gone'))
            with db.transaction() as conn:
                conn.execute('UPDATE jobs SET lease_until = 1 WHERE id = ?', (job_id,))
            jobs.sweep()
            expected = 'queued' if attempt == 1 else 'failed'
            self.assertEqual(jobs._load(job_id)['status'], expected)
        error = json.loads(jobs._load(job_id)['details_json'])['error']
        self.assertEqual(error['code'], 'job_interrupted')

    def test_a_write_whose_runner_stopped_is_not_run_again(self):
        job_id = self.client.post('/q/add_order', json={'params': {'item': 'pen'}},
                                  headers={**ADMIN, **ASYNC}).get_json()['id']
        jobs._claim('gone')
        with db.transaction() as conn:
            conn.execute('UPDATE jobs SET lease_until = 1 WHERE id = ?', (job_id,))
        jobs.sweep()
        row = jobs._load(job_id)
        self.assertEqual(row['status'], 'failed')
        self.assertIn('may have run', json.loads(row['details_json'])['error']['error'])

    def test_the_job_timeout_not_the_query_timeout(self):
        from queryapigate import app as app_module
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_QUERY_TIMEOUT': '5', 'QUERYAPIGATE_JOB_TIMEOUT': '600'}):
            with self.app.test_request_context('/q/orders?timeout=900'):
                from flask import g
                self.assertEqual(app_module.get_timeout(), 5)
                g.transport = 'job'
                self.assertEqual(app_module.get_timeout(), 600)
            with self.app.test_request_context('/q/orders?timeout=60'):
                from flask import g
                g.transport = 'job'
                self.assertEqual(app_module.get_timeout(), 60)

    def test_listing_pages_newest_first(self):
        ids = [self.submit().get_json()['id'] for _ in range(3)]
        self.run_all()
        page = self.client.get('/api/v1/jobs?limit=2', headers=self.reader).get_json()
        self.assertEqual(len(page['items']), 2)
        rest = self.client.get(f'/api/v1/jobs?limit=2&cursor={page["next_cursor"]}', headers=self.reader).get_json()
        self.assertEqual({j['id'] for j in page['items'] + rest['items']}, set(ids))
        self.assertIsNone(rest['next_cursor'])
        self.assertEqual(self.client.get('/api/v1/jobs?status=queued', headers=self.reader).get_json()['items'], [])

    def test_forgetting_a_caller_deletes_their_jobs(self):
        self.submit()
        self.assertEqual(jobs.forget('reader', 'default'), 1)
        self.assertEqual(self.client.get('/api/v1/jobs', headers=self.reader).get_json()['items'], [])

    def test_metrics_show_the_queue(self):
        self.submit()
        text = '\n'.join(jobs.metrics_lines())
        self.assertIn('queryapigate_jobs{status="queued"} 1', text)
        self.assertIn('queryapigate_jobs_oldest_queued_seconds', text)


if __name__ == '__main__':
    unittest.main()
