"""End to end: the data plane serves `/q/` itself, from Python's plans (ADR 0028, step 3e) - in front of a real
gunicorn, on a real PostgreSQL. A served call answers exactly as Python answers the same call (status, headers, body),
its run reaches Python's history, and anything that changes - a key revoked, a grant narrowed - is Python's to answer
at once.

    cargo build --release --manifest-path dataplane/Cargo.toml
    QUERYAPIGATE_DATAPLANE_TEST_POSTGRES=127.0.0.1:55435:postgres:pw:postgres \\
    .venv/bin/python dataplane/tests/test_serving.py
"""
import http.client
import json
import socket
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from test_forwarding import IGNORED, Pair, binary, request  # noqa: E402
from test_queries import details  # noqa: E402

ADMIN = 'serving-admin-key'
POSTGRES = details('QUERYAPIGATE_DATAPLANE_TEST_POSTGRES')
QUERIES = {
    'by_id': ('SELECT id, email, name, balance, born FROM dp_customers WHERE id = :id', {'id': 'int'}),
    'everyone': ('SELECT id, email, name FROM dp_customers ORDER BY id', {}),
    'ledger': ('SELECT id, email, balance, born FROM dp_customers ORDER BY id', {}),
    'by_name': ('SELECT id, name FROM dp_customers WHERE name = :name ORDER BY id', {'name': 'str'}),
    'sleepy': ('SELECT 1 AS done FROM pg_sleep(:s)', {'s': 'float'}),
}


def _nullable_as_json_schema(schema):
    """An OpenAPI 3.0 schema's `nullable: true`, as JSON Schema says it - a type array - for jsonschema.validate()."""
    if isinstance(schema, dict):
        out = {k: _nullable_as_json_schema(v) for k, v in schema.items() if k != 'nullable'}
        if schema.get('nullable') and 'type' in schema:
            out['type'] = [schema['type'], 'null']
        return out
    return schema


def seed_customers():
    import psycopg2
    conn = psycopg2.connect(host=POSTGRES['host'], port=POSTGRES['port'], user=POSTGRES['user'],
                            password=POSTGRES['password'], dbname=POSTGRES['database'])
    conn.autocommit = True
    with conn.cursor() as cursor:
        cursor.execute('DROP TABLE IF EXISTS dp_customers')
        cursor.execute('CREATE TABLE dp_customers (id int PRIMARY KEY, email text, name text, balance numeric, '
                       'born date)')
        cursor.executemany('INSERT INTO dp_customers VALUES (%s, %s, %s, %s, %s)', [
            (i, f'user{i}@example.com', "O'Brien" if i == 3 else f'Name {i}', f'{i}.50', f'1990-01-{i:02d}')
            for i in range(1, 26)])
    conn.close()


@unittest.skipIf(binary() is None, 'build the data plane first')
@unittest.skipIf(POSTGRES is None, 'set QUERYAPIGATE_DATAPLANE_TEST_POSTGRES')
class ServingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        seed_customers()
        cls.tmp = tempfile.TemporaryDirectory()
        # A secret from a file, as both must read it: with another mask key, a hash mask gives another hash
        mask_key = Path(cls.tmp.name) / 'mask-key'
        mask_key.write_text('serving-mask\n')
        cls.pair = Pair(Path(cls.tmp.name), {'QUERYAPIGATE_API_KEY': ADMIN,
                                             'QUERYAPIGATE_MASK_KEY_FILE': str(mask_key)})
        cls.python = ('127.0.0.1', cls.pair.python_port)
        admin = {'X-API-Key': ADMIN}
        cls.admin = admin
        status, _h, body = request(*cls.python, 'POST', '/api/v1/connections', admin, {
            'name': 'shop', 'db': 'postgres', 'host': POSTGRES['host'], 'port': POSTGRES['port'],
            'user': POSTGRES['user'], 'password': POSTGRES['password'], 'database': POSTGRES['database'],
            'active': True})
        assert status == 201, body
        for name, (sql, parameters) in QUERIES.items():
            status, _h, body = request(*cls.python, 'POST', '/api/v1/queries', admin, {
                'name': name, 'connection_name': 'shop', 'description': name, 'sql': sql, 'parameters': parameters,
                'publish': True})
            assert status == 201, body
        cls.keys = {}
        for name, grants in (('plain', {}), ('masked', {'mask': [{'column': 'dp_customers.email', 'action': 'hash'},
                                                                 {'column': 'dp_customers.name', 'action': 'mask'}]}),
                             ('restricted', {'allowed_tables': ['dp_customers']}), ('doomed', {}),
                             # a key's own limits (ADR 0011): pages of 4 rows; 1 second, an int; 0.4 seconds
                             ('capped', {'max_rows': 4}), ('timed', {'query_timeout': 1}),
                             ('quick', {'query_timeout': 0.4})):
            status, _h, body = request(*cls.python, 'POST', '/api/v1/api-keys', admin,
                                       {'name': name, 'connections': ['shop'], **grants})
            assert status == 201, body
            cls.keys[name] = json.loads(body)['secret']

    @classmethod
    def tearDownClass(cls):
        cls.pair.stop()
        cls.tmp.cleanup()

    def served(self):
        """How many calls the data plane has run itself so far."""
        self.pair.dataplane_log.flush()
        return (self.pair.home / 'dataplane.log').read_text().count('Executing on ')

    def call(self, path, key, request_id, host=None, method='GET', body=None):
        host = host or ('127.0.0.1', self.pair.port)
        return request(*host, method, path, {'X-API-Key': key, 'X-Request-Id': request_id}, body)

    def assertServedAsPython(self, path, key, method='GET', body=None, warm=None, request_id='same-id'):
        """Warm the plan (with `warm`, another call to the same query, when given), then: the data plane serves the
        call itself, and answers as Python answers it."""
        for _ in range(2):  # the first records the key's use with Python; either may bring the plan back
            self.call(warm or path, key, 'warm', method=method, body=body)
        before = self.served()
        status, headers, payload = self.call(path, key, request_id, method=method, body=body)
        self.assertEqual(self.served(), before + 1, 'the data plane did not serve it itself')
        python = self.call(path, key, request_id, host=self.python, method=method, body=body)
        self.assertEqual((status, payload), python[:3:2])
        strip = lambda found: {k: v for k, v in found.items() if k not in IGNORED | {'server'}}  # noqa: E731
        self.assertEqual(strip(headers), strip(python[1]))
        return status, payload

    def test_a_large_page_is_gzipped_as_python_gzips_it(self):
        # compression.py's rules, in respond.rs: the same headers, a body that decompresses to Python's
        import gzip
        path = '/q/everyone?page_size=25'
        headers = {'X-API-Key': self.keys['plain'], 'X-Request-Id': 'gz', 'Accept-Encoding': 'deflate, gzip'}
        for _ in range(2):
            request('127.0.0.1', self.pair.port, 'GET', path, headers)
        before = self.served()
        status, found, payload = request('127.0.0.1', self.pair.port, 'GET', path, headers)
        self.assertEqual(self.served(), before + 1, 'the data plane did not serve it itself')
        python = request(*self.python, 'GET', path, headers)
        self.assertEqual((status, found['content-encoding'], python[1]['content-encoding']), (200, ['gzip'], ['gzip']))
        self.assertEqual(gzip.decompress(payload), gzip.decompress(python[2]))
        self.assertGreater(len(gzip.decompress(payload)), 1024)
        ignored = IGNORED | {'server', 'content-length'}  # the two gzip encoders' bytes differ
        self.assertEqual({k: v for k, v in found.items() if k not in ignored},
                         {k: v for k, v in python[1].items() if k not in ignored})
        # a small page, or a client that doesn't ask, isn't
        for small, accept in (('/q/by_id?id=3', 'gzip'), (path, 'identity')):
            _s, found, _p = request('127.0.0.1', self.pair.port, 'GET', small,
                                    {**headers, 'Accept-Encoding': accept})
            self.assertNotIn('content-encoding', found)
            self.assertEqual(found['vary'], ['Accept-Encoding'])

    def keyset_query(self, name, sql, keyset):
        status, _h, body = request(*self.python, 'POST', '/api/v1/queries', self.admin, {
            'name': name, 'connection_name': 'shop', 'description': name, 'sql': sql, 'keyset': keyset,
            'publish': True})
        self.assertIn(status, (201, 409), body)

    def test_keyset_pages_are_served_as_python_serves_them(self):
        # keyset.py, served here when its cursor values are ints or text: each page - its rows, X-Next-Cursor and
        # Link - as Python answers it, and a cursor either one gave is read by the other
        self.keyset_query('feed_by_id', 'SELECT id, email, name FROM dp_customers', ['id desc'])
        self.keyset_query('feed_by_name', 'SELECT id, name FROM dp_customers', ['name', 'id'])
        for name, size, expected in (('feed_by_id', 7, list(range(25, 0, -1))),
                                     ('feed_by_name', 4, None)):
            path, seen = f'/q/{name}?page_size={size}', []
            while path:
                status, payload = self.assertServedAsPython(path, self.keys['plain'])
                self.assertEqual(status, 200)
                seen += [row['id'] for row in json.loads(payload)]
                _s, headers, _p = self.call(path, self.keys['plain'], 'r')
                cursor = (headers.get('x-next-cursor') or [None])[0]
                if cursor:
                    link = headers['link'][0]
                    self.assertTrue(link.startswith(f'</q/{name}?page_size={size}&cursor='), link)
                    path = link[1:link.index('>')]
                else:
                    path = None
            self.assertEqual(len(seen), 25, name)
            self.assertEqual(len(set(seen)), 25, name)
            if expected:
                self.assertEqual(seen, expected)

    def test_a_keyset_call_python_must_answer_is_forwarded(self):
        self.keyset_query('feed_by_born', 'SELECT id, born FROM dp_customers', ['born', 'id'])
        self.keyset_query('feed_by_id', 'SELECT id, email, name FROM dp_customers', ['id desc'])
        _s, headers, _p = self.call('/q/feed_by_id?page_size=5', self.keys['plain'], 'r')
        cursor = headers['x-next-cursor'][0]
        for path, key in (('/q/feed_by_born?page_size=5', 'plain'),            # a date: Python's to bind
                          (f'/q/feed_by_id?page_size=5&cursor={cursor}&page=2', 'plain'),  # invalid_paging
                          ('/q/feed_by_id?page_size=5&cursor=garbage', 'plain'),           # invalid_cursor
                          ('/q/feed_by_id?page_size=5', 'masked')):            # masking: Python's to apply
            for _ in range(2):
                self.call(path, self.keys[key], 'warm')
            before = self.served()
            status, _h, payload = self.call(path, self.keys[key], 'r')
            self.assertEqual(self.served(), before, path)
            python = self.call(path, self.keys[key], 'r', host=self.python)
            self.assertEqual((status, payload), (python[0], python[2]), path)

    def test_a_call_asking_for_problem_details_is_forwarded(self):
        # problem.py: every error as RFC 9457 problem details is Python's to write, so such a call is its to answer
        headers = {'X-API-Key': self.keys['plain'], 'X-Request-Id': 'pd'}
        for _ in range(2):
            request('127.0.0.1', self.pair.port, 'GET', '/q/by_id?id=3', headers)
        before = self.served()
        status, found, payload = request('127.0.0.1', self.pair.port, 'GET', '/q/by_id?id=x',
                                         {**headers, 'Accept': 'application/problem+json'})
        self.assertEqual(self.served(), before, 'the data plane served it itself')
        self.assertEqual((status, found['content-type']), (400, ['application/problem+json']))
        self.assertEqual(json.loads(payload)['code'], 'param_invalid')

    def test_a_call_with_a_preference_is_forwarded(self):
        # Prefer: respond-async asks for a job (ADR 0035), which Python owns: every preference is Python's to apply
        # or ignore - here jobs are off, so Python ignores it and answers at once, without Preference-Applied
        headers = {'X-API-Key': self.keys['plain'], 'X-Request-Id': 'prefer'}
        for _ in range(2):
            request('127.0.0.1', self.pair.port, 'GET', '/q/by_id?id=3', headers)
        before = self.served()
        status, found, payload = request('127.0.0.1', self.pair.port, 'GET', '/q/by_id?id=3',
                                         {**headers, 'Prefer': 'respond-async'})
        self.assertEqual(self.served(), before, 'the data plane served it itself')
        self.assertEqual(status, 200)
        self.assertNotIn('preference-applied', found)
        self.assertEqual(json.loads(payload)[0]['id'], 3)

    def test_a_call_is_served_as_python_serves_it(self):
        for path in ('/q/by_id?id=3', '/q/by_id?id=999', '/q/everyone', '/q/everyone?page=2&page_size=7',
                     '/q/everyone?page=4&page_size=7', '/q/by_name?name=O%27Brien'):
            with self.subTest(path=path):
                self.assertServedAsPython(path, self.keys['plain'])

    def test_what_it_serves_fits_the_querys_declared_row(self):
        """Typed result columns (ADR 0034): the rows the data plane serves itself fit the row schema Python declares
        for the query in /openapi.json - for a plain key and a masked one, whose schema masking changed."""
        import jsonschema
        for key in ('plain', 'masked'):
            with self.subTest(key=key):
                _status, payload = self.assertServedAsPython('/q/ledger?page_size=25', self.keys[key])
                _s, _h, spec = request(*self.python, 'GET', '/openapi.json', {'X-API-Key': self.keys[key]})
                spec = json.loads(spec)
                row = spec['components']['schemas']['run_ledger_row']
                self.assertEqual({c: row['properties'][c].get('x-queryapigate-kind') for c in ('balance', 'born')},
                                 {'balance': 'decimal', 'born': 'date'})
                rows = json.loads(payload)
                self.assertTrue(rows)
                jsonschema.validate(rows, {'type': 'array', 'items': _nullable_as_json_schema(row)})

    def test_a_post_with_a_json_body(self):
        self.assertServedAsPython('/q/by_name', self.keys['plain'], method='POST', body={'params': {'name': 'Name 5'}})

    def test_masked_and_table_restricted_keys(self):
        _status, body = self.assertServedAsPython('/q/everyone?page_size=3', self.keys['masked'])
        rows = json.loads(body)
        self.assertNotIn('@example.com', body.decode())
        self.assertEqual(rows[0]['name'], 'N*****')
        self.assertServedAsPython('/q/by_id?id=4', self.keys['restricted'])

    def test_a_time_limit_ends_in_python_s_504(self):
        # A plan comes from a call that succeeds: a quick one first, then the same query, too slow
        status, _body = self.assertServedAsPython('/q/sleepy?s=2&timeout=0.3', self.keys['plain'], warm='/q/sleepy?s=0')
        self.assertEqual(status, 504)

    def test_a_key_s_own_max_rows_pages_as_python_pages(self):
        # page_size is checked against the server's first, then cut to the key's 4 - and the offset follows it
        for path in ('/q/everyone', '/q/everyone?page_size=10', '/q/everyone?page=3&page_size=10',
                     '/q/everyone?page=7', '/q/everyone?page=8', '/q/everyone?page_size=2&page=2'):
            with self.subTest(path=path):
                _status, body = self.assertServedAsPython(path, self.keys['capped'])
                self.assertLessEqual(len(json.loads(body)), 4)

    def test_a_key_s_own_time_limit_ends_in_python_s_504(self):
        # The smaller of ?timeout= and the key's own: a whole-number one is an int in Python's body, and in ours
        for path, key, limit in (('/q/sleepy?s=2', 'timed', '1'), ('/q/sleepy?s=2&timeout=5', 'timed', '1'),
                                 ('/q/sleepy?s=2&timeout=0.3', 'timed', '0.3'), ('/q/sleepy?s=2', 'quick', '0.4')):
            with self.subTest(path=path, key=key):
                status, body = self.assertServedAsPython(path, self.keys[key], warm='/q/sleepy?s=0')
                self.assertEqual(status, 504)
                self.assertIn(f'"timeout":{limit},', body.decode())

    def test_one_call_s_own_values_leave_the_plan_as_it_was(self):
        """A value the data plane can't send as the driver does (a NUL) forwards that call alone: the next ordinary
        call to the same query is served, not left to Python for five minutes."""
        key = self.keys['plain']
        self.assertServedAsPython('/q/by_name?name=Name%206', key)
        status, _h, _body = self.call('/q/by_name?name=a%00b', key, 'nul')
        self.assertEqual(status, self.call('/q/by_name?name=a%00b', key, 'nul', host=self.python)[0])
        before = self.served()
        self.call('/q/by_name?name=Name%207', key, 'after-nul')
        self.assertEqual(self.served(), before + 1, 'the plan was left to Python after one odd call')

    def test_a_large_body_streams_through_to_python_unread(self):
        key = self.keys['plain']
        self.assertServedAsPython('/q/by_name', key, method='POST', body={'params': {'name': 'Name 5'}})
        before = self.served()
        large = {'params': {'name': 'Name 5'}, 'padding': 'x' * 70_000}
        status, _h, payload = self.call('/q/by_name', key, 'large', method='POST', body=large)
        self.assertEqual(self.served(), before)  # forwarded, not read and served
        self.assertEqual((status, payload), self.call('/q/by_name', key, 'large', host=self.python, method='POST',
                                                      body=large)[:3:2])

    def test_runs_still_queued_at_shutdown_reach_python(self):
        """SIGTERM sends what the data plane still holds, as Python's own history writer flushes at exit: here a run
        served inside a 5 s report interval."""
        pair = Pair(self.pair.home, {'QUERYAPIGATE_API_KEY': ADMIN, 'QUERYAPIGATE_MASK_KEY': 'serving-mask',
                                     'QUERYAPIGATE_HISTORY_FLUSH_INTERVAL': '5'})
        try:
            key = self.keys['plain']
            for i in range(3):
                request('127.0.0.1', pair.port, 'GET', '/q/by_id?id=9',
                        {'X-API-Key': key, 'X-Request-Id': f'drain-{i}'})
            pair.dataplane.terminate()
            self.assertEqual(pair.dataplane.wait(timeout=15), 0)
            status, _h, body = request('127.0.0.1', pair.python_port, 'GET', '/api/v1/history?query=by_id&limit=200',
                                       self.admin)
            mine = {e.get('request_id') for e in json.loads(body)['items']} & {f'drain-{i}' for i in range(3)}
            self.assertEqual(mine, {f'drain-{i}' for i in range(3)})
        finally:
            pair.stop()

    def test_a_run_still_being_served_at_shutdown_reaches_python(self):
        """A call the data plane is still answering when SIGTERM comes queues its run after the shutdown began: it
        starts a batch whose interval ends after the drain's own wait. The drain cuts that batch now, not at its
        interval's end - a report started after the wait was lost when the process exited (CI on #173)."""
        import threading
        pair = Pair(self.pair.home, {'QUERYAPIGATE_API_KEY': ADMIN, 'QUERYAPIGATE_MASK_KEY': 'serving-mask',
                                     'QUERYAPIGATE_HISTORY_FLUSH_INTERVAL': '5'})
        try:
            key = self.keys['plain']
            for _ in range(2):  # the plan, so the data plane serves the slow call itself
                request('127.0.0.1', pair.port, 'GET', '/q/sleepy?s=0', {'X-API-Key': key, 'X-Request-Id': 'warm'})
            answered = []
            slow = threading.Thread(target=lambda: answered.append(request(
                '127.0.0.1', pair.port, 'GET', '/q/sleepy?s=3', {'X-API-Key': key, 'X-Request-Id': 'in-flight'})))
            slow.start()
            time.sleep(0.3)  # the call is running in PostgreSQL
            pair.dataplane.terminate()
            slow.join(15)
            self.assertEqual(answered[0][0], 200)
            self.assertEqual(pair.dataplane.wait(timeout=15), 0)
            status, _h, body = request('127.0.0.1', pair.python_port, 'GET',
                                       '/api/v1/history?query=sleepy&limit=200', self.admin)
            self.assertIn('in-flight', {e.get('request_id') for e in json.loads(body)['items']})
        finally:
            pair.stop()

    def test_a_connection_left_open_doesn_t_hold_up_a_shutdown(self):
        pair = Pair(self.pair.home, {'QUERYAPIGATE_API_KEY': ADMIN, 'QUERYAPIGATE_MASK_KEY': 'serving-mask'})
        try:
            idle = http.client.HTTPConnection('127.0.0.1', pair.port, timeout=10)
            self.addCleanup(idle.close)
            idle.request('GET', '/health')
            idle.getresponse().read()
            started = time.monotonic()
            pair.dataplane.terminate()
            self.assertEqual(pair.dataplane.wait(timeout=15), 0)
            self.assertLess(time.monotonic() - started, 5)
        finally:
            pair.stop()

    def test_a_client_that_hangs_up_leaves_nothing_half_done(self):
        """Its call is finished: its run in the history, its database connection given back whole."""
        key = self.keys['plain']
        for _ in range(2):
            self.call('/q/sleepy?s=0', key, 'warm')
        for i in range(3):
            with socket.create_connection(('127.0.0.1', self.pair.port)) as client:
                client.sendall(f'GET /q/sleepy?s=0.6 HTTP/1.1\r\nHost: x\r\nX-API-Key: {key}\r\n'
                               f'X-Request-Id: gone-{i}\r\n\r\n'.encode())
                time.sleep(0.2)
        wanted, found, until = {f'gone-{i}' for i in range(3)}, set(), time.time() + 10
        while found != wanted and time.time() < until:
            time.sleep(0.2)
            _s, _h, body = request(*self.python, 'GET', '/api/v1/history?query=sleepy&limit=200', self.admin)
            found = {e.get('request_id') for e in json.loads(body)['items']} & wanted
        self.assertEqual(found, wanted)

    def test_what_python_reads_otherwise_is_forwarded(self):
        key = self.keys['plain']
        headers = {'X-API-Key': key, 'Content-Type': 'application/json', 'X-Request-Id': 'same-id'}
        for body in (b'{"params": {"id": {"$serde_json::private::Number": "7"}}}',
                     b'{"params": {"id": {"\\u0024serde_json::private::Number": "7"}}}'):
            answers = []
            for port in (self.pair.python_port, self.pair.port):
                conn = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
                conn.request('POST', '/q/by_id', body=body, headers=headers)
                answer = conn.getresponse()
                answers.append((answer.status, answer.read()))
                conn.close()
            self.assertEqual(answers[0], answers[1])
            self.assertEqual(answers[0][0], 400)
        direct = self.call('/q/by_name?name=%FF', key, 'same-id', host=self.python)
        fronted = self.call('/q/by_name?name=%FF', key, 'same-id')
        self.assertEqual(direct[:3:2], fronted[:3:2])

    def test_a_served_run_is_in_python_s_history(self):
        self.assertServedAsPython('/q/by_id?id=7', self.keys['plain'], request_id='history-check')
        for _ in range(50):
            status, _h, body = request(*self.python, 'GET', '/api/v1/history?query=by_id&limit=200', self.admin)
            mine = [e for e in json.loads(body)['items'] if e.get('request_id') == 'history-check']
            if len(mine) >= 2:  # the data plane's, and the direct call compared with it
                break
            time.sleep(0.1)
        self.assertGreaterEqual(len(mine), 2)
        self.assertEqual({e['key_name'] for e in mine}, {'plain'})

    def test_a_served_run_is_counted_as_python_counts_its_own(self):
        """runcounts.py: the query's figures count every run, the data plane's as Python's."""
        def counted():
            status, _h, body = request(*self.python, 'GET', '/api/v1/queries/by_id/stats', self.admin)
            self.assertEqual(status, 200, body)
            return json.loads(body)['runs']

        before = counted()
        for _ in range(20):  # the runs of the tests before this one, still on their way from the data plane
            time.sleep(0.5)
            before, settled = counted(), before
            if before == settled:
                break
        # four runs: two to warm the plan, the one the data plane serves itself, and Python's to compare with it
        self.assertServedAsPython('/q/by_id?id=3', self.keys['plain'])
        for _ in range(50):
            if counted() >= before + 4:
                break
            time.sleep(0.1)
        self.assertEqual(counted(), before + 4)

    def test_a_revoked_key_is_refused_at_once(self):
        self.assertServedAsPython('/q/by_id?id=1', self.keys['doomed'])
        status, _h, _b = request(*self.python, 'PATCH', '/api/v1/api-keys/doomed', self.admin, {'active': False})
        self.assertEqual(status, 200)
        before = self.served()
        status, _h, _body = self.call('/q/by_id?id=1', self.keys['doomed'], 'after')
        self.assertEqual(status, 401)
        self.assertEqual(self.served(), before)

    def test_what_the_data_plane_leaves_to_python(self):
        before = self.served()
        for path, headers in (('/q/everyone?format=csv', {}), ('/q/everyone?stream=true&format=csv', {}),
                              ('/q/everyone?version=1', {}), ('/q/everyone', {'Origin': 'https://example.com'}),
                              ('/q/by_id?id=x', {}), ('/q/by_id', {})):
            with self.subTest(path=path, headers=headers):
                direct = request(*self.python, 'GET', path, {'X-API-Key': self.keys['plain'], 'X-Request-Id': 'r',
                                                              **headers})
                forwarded = request('127.0.0.1', self.pair.port, 'GET', path,
                                    {'X-API-Key': self.keys['plain'], 'X-Request-Id': 'r', **headers})
                self.assertEqual(forwarded[0], direct[0])
        self.assertEqual(self.served(), before)


@unittest.skipIf(binary() is None, 'build the data plane first')
@unittest.skipIf(POSTGRES is None, 'set QUERYAPIGATE_DATAPLANE_TEST_POSTGRES')
class SecretsTests(unittest.TestCase):
    """A connection's `${VAR}` password is read by the data plane as Python reads it, and a connection it can't use -
    here, a password encrypted with a key it doesn't have - is forwarded and said so in its log, once (the production
    test, 2026-12-04: a wrong key had it forward every call, silently)."""

    @classmethod
    def setUpClass(cls):
        from cryptography.fernet import Fernet
        seed_customers()
        cls.tmp = tempfile.TemporaryDirectory()
        env = {'QUERYAPIGATE_API_KEY': ADMIN, 'QUERYAPIGATE_ENCRYPTION_KEY': Fernet.generate_key().decode(),
               'QUERYAPIGATE_SECRET_ENV_VARS': 'DP_TEST_*', 'DP_TEST_PASSWORD': POSTGRES['password']}
        cls.pair = Pair(Path(cls.tmp.name), env, dataplane_env={
            'QUERYAPIGATE_ENCRYPTION_KEY': Fernet.generate_key().decode(),  # not Python's
            'QUERYAPIGATE_DATAPLANE_SERVED_HEADER': 'on'})
        cls.python = ('127.0.0.1', cls.pair.python_port)
        admin = {'X-API-Key': ADMIN}
        for name, password in (('by_reference', '${DP_TEST_PASSWORD}'), ('encrypted', POSTGRES['password'])):
            status, _h, body = request(*cls.python, 'POST', '/api/v1/connections', admin, {
                'name': name, 'db': 'postgres', 'host': POSTGRES['host'], 'port': POSTGRES['port'],
                'user': POSTGRES['user'], 'password': password, 'database': POSTGRES['database'], 'active': True})
            assert status == 201, body
            status, _h, body = request(*cls.python, 'POST', '/api/v1/queries', admin, {
                'name': f'{name}_by_id', 'connection_name': name, 'description': name, 'publish': True,
                'sql': 'SELECT id, email FROM dp_customers WHERE id = :id', 'parameters': {'id': 'int'}})
            assert status == 201, body
        status, _h, body = request(*cls.python, 'POST', '/api/v1/api-keys', admin,
                                   {'name': 'plain', 'connections': ['by_reference', 'encrypted']})
        assert status == 201, body
        cls.key = json.loads(body)['secret']

    @classmethod
    def tearDownClass(cls):
        cls.pair.stop()
        cls.tmp.cleanup()

    def log(self):
        self.pair.dataplane_log.flush()
        return (self.pair.home / 'dataplane.log').read_text()

    def calls(self, path):
        """Three calls through the data plane - the first records the key's use, the second brings the plan - and
        the last one's answer, with Python's to the same call."""
        for request_id in ('warm-1', 'warm-2', 'same-id'):
            through = request('127.0.0.1', self.pair.port, 'GET', path, {'X-API-Key': self.key,
                                                                         'X-Request-Id': request_id})
        direct = request(*self.python, 'GET', path, {'X-API-Key': self.key, 'X-Request-Id': 'same-id'})
        return through, direct

    def test_a_password_by_reference_is_read_here_and_the_call_served(self):
        before = self.log().count('Executing on by_reference')
        (status, headers, payload), direct = self.calls('/q/by_reference_by_id?id=3')
        self.assertEqual((status, payload), (direct[0], direct[2]))
        self.assertEqual(self.log().count('Executing on by_reference'), before + 1)
        self.assertEqual(headers.get('x-qag-served-by'), ['dataplane'])  # QUERYAPIGATE_DATAPLANE_SERVED_HEADER
        self.assertNotIn('x-qag-served-by', direct[1])

    def test_one_it_can_t_decrypt_is_forwarded_and_said_once(self):
        for _ in range(2):
            (status, headers, payload), direct = self.calls('/q/encrypted_by_id?id=3')
            self.assertEqual((status, payload), (direct[0], direct[2]))
            self.assertNotIn('x-qag-served-by', headers)
        log = self.log()
        self.assertNotIn('Executing on encrypted', log)
        said = [line for line in log.splitlines() if "Connection 'encrypted' is left to Python" in line]
        self.assertEqual(len(said), 1, log)
        self.assertIn("its password can't be decrypted with the data plane's QUERYAPIGATE_ENCRYPTION_KEY", said[0])


if __name__ == '__main__':
    unittest.main()
