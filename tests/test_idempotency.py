"""Idempotency-Key on REST writes (2026-12-01, idempotency.py): a client retrying a write it doesn't know ran - a
timeout, a dropped connection - gets the first answer back, not a second write. Before, a retried POST /q/ insert ran
twice; only an agent's insert over MCP had an idempotency key."""
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest import mock

from queryapigate import create_app, db, idempotency
from tests.helpers import create_key, save_query, secret_of, write_connections

ADMIN = {'X-API-Key': 'admin-key'}


class IdempotencyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(self.path)
        conn.execute('CREATE TABLE orders (id INTEGER PRIMARY KEY, item TEXT UNIQUE)')
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
                                               'QUERYAPIGATE_ALLOW_WRITES': '1'})
        patcher.start()
        self.addCleanup(patcher.stop)
        write_connections({'shop': {'db': 'sqlite', 'database': self.path, 'active': True}})
        self.app = create_app()
        self.client = self.app.test_client()
        for name, sql in (('add_order', 'INSERT INTO orders (item) VALUES (:item)'),
                          ('orders', 'SELECT * FROM orders')):
            self.assertEqual(save_query(self.client, {'filename': name, 'sql_query': sql, 'connection_name': 'shop',
                                                      'description': name}, headers=ADMIN).status_code, 201)

    def count(self):
        conn = sqlite3.connect(self.path)
        try:
            return conn.execute('SELECT COUNT(*) FROM orders').fetchone()[0]
        finally:
            conn.close()

    def add(self, item='pen', key='order-1', headers=ADMIN, **body):
        extra = {} if key is None else {'Idempotency-Key': key}
        return self.client.post('/q/add_order', json={'params': {'item': item}, **body}, headers={**headers, **extra})

    def test_a_retry_gets_the_first_answer_and_writes_once(self):
        first = self.add()
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        self.assertNotIn(idempotency.REPLAYED, first.headers)
        again = self.add()
        self.assertEqual(again.status_code, 200)
        self.assertEqual(again.headers[idempotency.REPLAYED], 'true')
        self.assertEqual(again.get_data(), first.get_data())
        self.assertEqual(again.headers['X-Row-Count'], first.headers['X-Row-Count'])
        self.assertEqual(self.count(), 1)
        # the header quoted as a structured-field string is the same key
        self.assertEqual(self.add(key='"order-1"').headers[idempotency.REPLAYED], 'true')
        self.assertEqual(self.count(), 1)

    def test_without_the_header_a_retry_writes_again(self):
        self.add(item='a', key=None)
        self.add(item='b', key=None)
        self.assertEqual(self.count(), 2)

    def test_the_same_key_for_another_request_is_refused(self):
        self.add(item='pen')
        res = self.add(item='ink')
        self.assertEqual(res.status_code, 422)
        self.assertEqual(res.get_json()['code'], 'idempotency_key_reused')
        self.assertEqual(self.count(), 1)

    def test_a_key_is_the_callers_own(self):
        other = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='other', connections=['shop'],
                                                   allow_writes=True))}
        self.add(item='pen')
        res = self.add(item='ink', headers=other)  # the same key, another caller: a write of its own
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertNotIn(idempotency.REPLAYED, res.headers)
        self.assertEqual(self.count(), 2)

    def test_a_write_still_running_is_409(self):
        started, release = threading.Event(), threading.Event()
        real = idempotency.finish

        def slow_finish(response):
            started.set()
            release.wait(5)
            return real(response)

        results = []
        with mock.patch.object(idempotency, 'finish', side_effect=slow_finish):
            thread = threading.Thread(target=lambda: results.append(self.app.test_client().post(
                '/q/add_order', json={'params': {'item': 'pen'}}, headers={**ADMIN, 'Idempotency-Key': 'k'})))
            thread.start()
            self.assertTrue(started.wait(5))
        res = self.add(key='k')
        release.set()
        thread.join(5)
        self.assertEqual(res.status_code, 409)
        self.assertEqual((res.get_json()['code'], res.headers['Retry-After']), ('idempotency_in_progress', '1'))
        self.assertEqual(results[0].status_code, 200)
        self.assertEqual(self.add(key='k').headers[idempotency.REPLAYED], 'true')
        self.assertEqual(self.count(), 1)

    def test_an_answer_is_not_replayed_to_a_caller_who_changed(self):
        """What the first answer holds was made for the caller as they were: their grants then, and that very key."""
        writer = secret_of(create_key(self.client, headers=ADMIN, name='writer',
                                      queries=[{'name': 'add_order', 'allow_writes': True}]))
        headers = {'X-API-Key': writer}
        self.assertEqual(self.add(headers=headers).status_code, 200)
        self.assertEqual(self.add(headers=headers).headers[idempotency.REPLAYED], 'true')
        changed = self.client.patch('/api/v1/api-keys/writer', headers=ADMIN, json={
            'mask': [{'column': 'orders.item', 'action': 'mask'}]})
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertEqual(self.add(headers=headers).get_json()['code'], 'idempotency_key_reused')
        self.assertEqual(self.count(), 1)

    def test_a_write_past_its_lease_leaves_the_next_claim_alone(self):
        claims = []
        real = idempotency.finish

        def late(response):
            from flask import g
            claims.append(g.idempotency)
            with db.transaction() as conn:  # its lease ran out, and a retry has claimed the key
                conn.execute('UPDATE idempotency_keys SET lease_until = lease_until + 500')
            real(response)
        with mock.patch.object(idempotency, 'finish', side_effect=late):
            self.assertEqual(self.add().status_code, 200)
        row = db.connection().execute('SELECT status, response_json FROM idempotency_keys').fetchone()
        self.assertEqual((len(claims), row['status'], row['response_json']), (1, 'running', None))

    def test_with_no_query_timeout_the_lease_is_a_day(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_QUERY_TIMEOUT': '0'}):
            self.assertEqual(idempotency._lease_seconds(), 24 * 3600)
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_QUERY_TIMEOUT': '20'}):
            self.assertEqual(idempotency._lease_seconds(), 80)

    def test_a_server_error_releases_the_key(self):
        with mock.patch('queryapigate.engine.execute_sql', side_effect=RuntimeError('boom')), \
                self.assertLogs('queryapigate', 'ERROR'):
            self.assertEqual(self.add().status_code, 500)
        res = self.add()
        self.assertEqual(res.status_code, 200)
        self.assertNotIn(idempotency.REPLAYED, res.headers)
        self.assertEqual(self.count(), 1)

    def test_a_failed_write_releases_the_key_so_the_retry_runs(self):
        # Found running the merged build: the database file didn't exist yet, the 404 was kept, and the retry made once
        # it did got that stale 404 for a day. A write that failed changed nothing - there's no second write to stop
        later = os.path.join(self.tmp.name, 'later.db')
        res = self.client.post('/api/v1/connections', headers=ADMIN,
                               json={'name': 'later', 'db': 'sqlite', 'database': later, 'active': True})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        self.assertEqual(save_query(self.client, {'filename': 'add_later', 'connection_name': 'later',
                                                  'sql_query': 'INSERT INTO orders (item) VALUES (:item)',
                                                  'description': 'add'}, headers=ADMIN).status_code, 201)

        def call():
            return self.client.post('/q/add_later', json={'params': {'item': 'pen'}},
                                    headers={**ADMIN, 'Idempotency-Key': 'k'})
        self.assertEqual(call().get_json()['code'], 'database_file_not_found')
        conn = sqlite3.connect(later)
        conn.execute('CREATE TABLE orders (id INTEGER PRIMARY KEY, item TEXT UNIQUE)')
        conn.commit()
        conn.close()
        res = call()
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertNotIn(idempotency.REPLAYED, res.headers)
        self.assertEqual(call().headers[idempotency.REPLAYED], 'true')  # kept once it succeeded

    def test_a_refusal_or_a_database_error_is_not_kept(self):
        narrow = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='updates', connections=['shop'],
                                                    allow_writes=True, allowed_write_ops=['update']))}
        for _ in range(2):
            refused = self.add(headers=narrow, key='nope')
            self.assertEqual(refused.status_code, 403, refused.get_data(as_text=True))
            self.assertNotIn(idempotency.REPLAYED, refused.headers)
        with self.assertLogs('queryapigate', 'ERROR'):
            self.add(item='pen', key=None)
            self.assertEqual(self.add(item='pen', key='dup').status_code, 500)  # UNIQUE
            self.assertNotIn(idempotency.REPLAYED, self.add(item='pen', key='dup').headers)
        self.assertEqual(db.connection().execute('SELECT COUNT(*) FROM idempotency_keys').fetchone()[0], 0)

    def test_a_read_ignores_it(self):
        self.add(key=None)
        for _ in range(2):
            res = self.client.get('/q/orders', headers={**ADMIN, 'Idempotency-Key': 'r'})
            self.assertEqual(res.status_code, 200)
            self.assertNotIn(idempotency.REPLAYED, res.headers)
        self.assertEqual(db.connection().execute('SELECT COUNT(*) FROM idempotency_keys').fetchone()[0], 0)

    def test_ad_hoc_sql_too(self):
        def run(item):
            return self.client.post('/execute_sql', json={'sql': f"INSERT INTO orders (item) VALUES ('{item}')",
                                                          'connection_name': 'shop'},
                                    headers={**ADMIN, 'Idempotency-Key': 'adhoc'})
        self.assertEqual(run('pen').status_code, 200)
        self.assertEqual(run('pen').headers[idempotency.REPLAYED], 'true')
        self.assertEqual(run('ink').status_code, 422)
        self.assertEqual(self.count(), 1)

    def test_a_malformed_key_is_400(self):
        for key in ('', 'x' * 256, 'has space', 'é'):
            res = self.client.post('/q/add_order', json={'params': {'item': 'pen'}},
                                   headers={**ADMIN, 'Idempotency-Key': key.encode().decode('latin-1')})
            self.assertEqual(res.status_code, 400, key)
            self.assertEqual(res.get_json()['code'], 'invalid_idempotency_key')
        self.assertEqual(self.count(), 0)

    def test_kept_a_day_and_an_abandoned_claim_is_taken_over(self):
        self.add(item='pen')
        later = time.time() + idempotency.KEPT_SECONDS + 1
        with mock.patch('queryapigate.idempotency.time.time', return_value=later):
            res = self.add(item='ink')  # forgotten: this key's next use is a write of its own
        self.assertEqual(res.status_code, 200)
        self.assertNotIn(idempotency.REPLAYED, res.headers)
        self.assertEqual(self.count(), 2)
        # a process that stopped mid-write leaves its claim running: refused until its lease ends, then taken over
        with db.transaction() as conn:
            conn.execute("UPDATE idempotency_keys SET status = 'running', response_json = NULL, lease_until = ?",
                         (time.time() + 60,))
        self.assertEqual(self.add(item='ink').status_code, 409)
        with mock.patch('queryapigate.idempotency.time.time', return_value=time.time() + 120):
            self.assertEqual(self.add(item='ink-2').status_code, 200)
        self.assertEqual(self.count(), 3)

    def test_a_large_answer_is_not_kept_but_still_stops_a_second_write(self):
        with mock.patch.object(idempotency, 'MAX_KEPT_BYTES', 0):
            self.assertEqual(self.add().status_code, 200)
            res = self.add()
        self.assertEqual((res.status_code, res.get_json()['code']), (409, 'idempotency_response_not_kept'))
        self.assertEqual(self.count(), 1)

    def test_browsers_may_send_it_and_read_the_replay(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_CORS_ORIGINS': 'https://app.example'}):
            client = create_app().test_client()
            pre = client.options('/q/add_order', headers={'Origin': 'https://app.example',
                                                         'Access-Control-Request-Method': 'POST',
                                                         'Access-Control-Request-Headers': 'idempotency-key'})
            self.assertIn('Idempotency-Key', pre.headers['Access-Control-Allow-Headers'])
            res = client.post('/q/add_order', json={'params': {'item': 'pen'}},
                              headers={**ADMIN, 'Origin': 'https://app.example', 'Idempotency-Key': 'b'})
            self.assertEqual(res.status_code, 200)
            self.assertIn(idempotency.REPLAYED, res.headers['Access-Control-Expose-Headers'])


if __name__ == '__main__':
    unittest.main()
