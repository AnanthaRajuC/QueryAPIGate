"""The plans a Rust data plane applies (dataplane.py, ADR 0028): which `/q/` calls get one, what it holds, and - the
spec the data plane is built to - that a plan, applied as the data plane applies it, sends exactly the SQL the runner
sends. The PostgreSQL and MySQL runners are replaced by recording fakes, so no database is needed."""
import json
import os
import re
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from queryapigate import __version__, apikeys, app, create_app, dataplane, db, runners, runstore, schema, sqltools
from tests.helpers import save_query, write_connections

ADMIN = {'X-API-Key': 'admin-key'}
SECRET = 'dp-secret-0123456789'
OWN = {dataplane.SECRET_HEADER: SECRET, dataplane.OWN_HEADER: '1'}  # the data plane's own call: through it, by it
WANTED = 'X-QAG-Plan-Wanted'
PAIRED = {'X-QAG-Dataplane-Version': __version__}  # a data plane of this release
COLUMNS = ['id', 'email', 'name']
TABLES = {'tables': [{'name': 'customers', 'columns': [{'name': c} for c in COLUMNS]}]}


class PlanTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
                                               'QUERYAPIGATE_HISTORY_FLUSH_INTERVAL': '0',
                                               'QUERYAPIGATE_MASK_KEY': 'test-key',
                                               'QUERYAPIGATE_DATAPLANE_SECRET': SECRET})
        patcher.start()
        self.addCleanup(patcher.stop)
        lite = os.path.join(self.tmp.name, 'lite.db')
        conn = sqlite3.connect(lite)
        conn.execute('CREATE TABLE customers (id INTEGER, email TEXT, name TEXT)')
        conn.execute("INSERT INTO customers VALUES (1, 'a@example.com', 'A')")
        conn.commit()
        conn.close()
        server = {'host': 'db.internal', 'database': 'shop', 'user': 'u', 'active': True}
        write_connections({'pg': {'db': 'postgres', **server}, 'my': {'db': 'mysql', **server},
                           'lite': {'db': 'sqlite', 'database': lite, 'active': True}})
        self.sent = []
        fake = {'postgres': self.runner, 'mysql': self.runner}
        for patch in (mock.patch.dict(runners.RUNNERS, fake), mock.patch.object(schema, 'fetch_schema',
                                                                               return_value=TABLES)):
            patch.start()
            self.addCleanup(patch.stop)
        self.client = create_app().test_client()
        for name, connection, sql, parameters in (
                ('by_id', 'pg', 'SELECT id, email, name FROM customers WHERE id = :id', {'id': 'int'}),
                ('my_by_id', 'my', 'SELECT id, email, name FROM customers WHERE id = :id', {'id': 'int'}),
                ('paged', 'pg', 'SELECT id, email, name FROM customers ORDER BY id LIMIT :n OFFSET 2', {'n': 'int'}),
                ('lite_by_id', 'lite', 'SELECT id, email, name FROM customers WHERE id = :id', {'id': 'int'}),
                ('text_placeholder', 'pg', 'SELECT id, email, name FROM customers WHERE id = {id}', {'id': 'int'}),
                ('with_first', 'my', 'WITH c AS (SELECT * FROM customers) SELECT id, email, name FROM c', {})):
            res = save_query(self.client, headers=ADMIN, body={'filename': name, 'connection_name': connection,
                                                              'sql_query': sql, 'query_parameters': parameters,
                                                              'description': name})
            self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        everything = ['pg', 'my', 'lite']
        self.plain = apikeys.create_key('plain', connections=everything)
        self.masked = apikeys.create_key('masked', connections=everything,
                                         mask=[{'column': 'customers.email', 'action': 'hash'}])
        self.restricted = apikeys.create_key('restricted', connections=everything, allowed_tables=['customers'])
        self.limited = apikeys.create_key('limited', connections=everything, rate_limit='100/minute')

    def runner(self, details, sql, params, limit, offset, read_only, timeout=None, pool=None, **options):
        self.sent.append({'sql': sql, 'params': params, 'limit': limit, 'offset': offset, 'read_only': read_only,
                          'options': options})
        return COLUMNS, [(1, 'a@example.com', 'A')]

    def call(self, path, key, secret=SECRET):
        headers = {'X-API-Key': key, **({dataplane.SECRET_HEADER: secret, WANTED: '1', **PAIRED} if secret else {})}
        res = self.client.get(path, headers=headers)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        value = res.headers.get(dataplane.PLAN_HEADER)
        return res, dataplane.decode(value) if value else None


class WhoGetsAPlanTests(PlanTestCase):
    def test_a_scoped_key_on_postgres_gets_one_from_the_data_plane(self):
        _res, plan = self.call('/q/by_id?id=1', self.plain)
        self.assertIsNotNone(plan)
        self.assertEqual(plan['key'], {'workspace': 'default', 'name': 'plain'})
        self.assertEqual(plan['query'], {'name': 'by_id', 'version': 1})
        self.assertEqual(plan['connection'], {'name': 'pg', 'dialect': 'postgres'})
        self.assertEqual(set(plan['rows']), {'api_key', 'saved_query', 'connection'})
        self.assertIsNone(plan['mask'])
        self.assertIsNone(plan['search_path'])
        self.assertEqual(plan['used'], ['id'])

    def test_and_on_mysql(self):
        _res, plan = self.call('/q/my_by_id?id=1', self.plain)
        self.assertEqual(plan['connection']['dialect'], 'mysql')
        self.assertEqual(plan['statement']['hint_at'], 6)

    def test_never_without_the_secret_or_with_a_wrong_one(self):
        for secret in (None, 'wrong', SECRET + 'x', ''):
            with self.subTest(secret=secret):
                self.assertIsNone(self.call('/q/by_id?id=1', self.plain, secret=secret)[1])

    def test_never_when_the_server_has_no_secret_set(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_DATAPLANE_SECRET': ''}):
            self.assertIsNone(self.call('/q/by_id?id=1', self.plain)[1])

    def test_a_short_secret_stops_startup_as_it_stops_the_data_plane(self):
        from queryapigate import config
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_DATAPLANE_SECRET': 'fifteen-chars-x'}), \
                self.assertRaises(ValueError) as caught:
            config.check_settings()
        self.assertIn('at least 16 characters', str(caught.exception))

    def test_never_for_an_administrator(self):
        res = self.client.get('/q/by_id?id=1', headers={**ADMIN, dataplane.SECRET_HEADER: SECRET, WANTED: '1',
                                                         **PAIRED})
        self.assertIsNone(res.headers.get(dataplane.PLAN_HEADER))

    def test_never_for_a_key_with_a_rate_limit_without_redis(self):
        self.assertIsNone(self.call('/q/by_id?id=1', self.limited)[1])

    def test_with_redis_a_rate_limited_key_gets_one_that_carries_its_limit(self):
        # Its bucket is in Redis, where the data plane counts it too (ADR 0032): the plan says what the limit is
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_REDIS_URL': 'redis://127.0.0.1:1/0'}):
            plan = self.call('/q/by_id?id=1', self.limited)[1]
            self.assertEqual(plan['rate_limit'], [100, 60])
            self.assertIsNone(plan['rate_limit_burst'])
            self.assertIsNone(self.call('/q/by_id?id=1', self.plain)[1]['rate_limit'])
            # a burst sizes the key's bucket: the data plane counts it with the same script, ARGV[3]
            apikeys.update_key('limited', rate_limit_burst=5)
            self.assertEqual(self.call('/q/by_id?id=1', self.limited)[1]['rate_limit_burst'], 5)

    def test_never_for_the_limits_that_keep_their_own_state_with_redis_or_without(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_REDIS_URL': 'redis://127.0.0.1:1/0'}):
            for name, grants in (('quota', {'quota': {'calls': 100, 'per': 'day'}}), ('slots', {'max_concurrent': 2})):
                with self.subTest(name):
                    key = apikeys.create_key(name, connections=['pg'], **grants)
                    self.assertIsNone(self.call('/q/by_id?id=1', key)[1])

    def test_a_key_s_own_time_and_row_limits_travel_in_its_plan(self):
        # They keep no state: the data plane applies each as limits.py does. A whole-number timeout stays an int,
        # as Python's min() keeps it (its 504 says 5, not 5.0)
        for name, grants, expected in (('timeout', {'query_timeout': 5}, (5, None)),
                                       ('fraction', {'query_timeout': 0.5}, (0.5, None)),
                                       ('rows', {'max_rows': 10}, (None, 10)),
                                       ('both', {'query_timeout': 2, 'max_rows': 3}, (2, 3))):
            with self.subTest(name):
                key = apikeys.create_key(name, connections=['pg'], **grants)
                plan = self.call('/q/by_id?id=1', key)[1]
                self.assertEqual((plan['query_timeout'], plan['max_rows']), expected)
                self.assertIs(type(plan['query_timeout']), type(expected[0]))
        plain = self.call('/q/by_id?id=1', self.plain)[1]
        self.assertEqual((plain['query_timeout'], plain['max_rows']), (None, None))

    def test_never_on_a_connection_the_prototype_does_not_serve(self):
        self.assertIsNone(self.call('/q/lite_by_id?id=1', self.plain)[1])

    def test_never_for_a_text_placeholder_whose_value_is_part_of_the_sql(self):
        self.assertIsNone(self.call('/q/text_placeholder?id=1', self.plain)[1])

    def test_never_for_mysql_sql_the_time_limit_hint_cannot_go_on(self):
        self.assertIsNone(self.call('/q/with_first', self.plain)[1])

    def test_never_for_another_format_or_a_stream(self):
        for path in ('/q/by_id?id=1&format=csv', '/q/by_id?id=1&format=xml'):
            with self.subTest(path=path):
                self.assertIsNone(self.call(path, self.plain)[1])

    def test_a_refusal_gets_none(self):
        res = self.client.get('/q/by_id?id=x', headers={'X-API-Key': self.plain, dataplane.SECRET_HEADER: SECRET,
                                                         WANTED: '1', **PAIRED})
        self.assertEqual(res.status_code, 400)
        self.assertIsNone(res.headers.get(dataplane.PLAN_HEADER))

    def test_the_rows_digests_change_with_the_key_s_grants(self):
        before = self.call('/q/by_id?id=1', self.restricted)[1]['rows']
        apikeys.update_key('restricted', allowed_tables=['customers', 'orders'])
        after = self.call('/q/by_id?id=1', self.restricted)[1]['rows']
        self.assertNotEqual(before['api_key'], after['api_key'])
        self.assertEqual(before['saved_query'], after['saved_query'])

    def test_never_to_a_data_plane_from_another_release(self):
        # The protocol between the two is internal: a pair from two releases forwards every call instead (ADR 0030)
        for version in (None, '0.1.0', __version__ + '.1', ''):
            with self.subTest(version=version):
                headers = {'X-API-Key': self.plain, dataplane.SECRET_HEADER: SECRET, WANTED: '1'}
                if version is not None:
                    headers[dataplane.VERSION_HEADER] = version
                dataplane._unpaired_seen.discard(version)
                with self.assertLogs('queryapigate', 'WARNING') as logged:  # once for each version it meets
                    res = self.client.get('/q/by_id?id=1', headers=headers)
                    self.client.get('/q/by_id?id=1', headers=headers)
                self.assertEqual(sum('another release' in line for line in logged.output), 1)
                self.assertEqual(res.status_code, 200)  # answered all the same
                self.assertIsNone(res.headers.get(dataplane.PLAN_HEADER))

    def test_the_data_plane_is_built_as_this_release(self):
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(root, 'dataplane', 'Cargo.toml')) as f:
            crate = re.search(r'^version = "([^"]+)"', f.read(), re.M).group(1)
        with open(os.path.join(root, 'dataplane', 'Cargo.lock')) as f:
            locked = re.search(r'name = "queryapigate-dataplane"\nversion = "([^"]+)"', f.read()).group(1)
        self.assertEqual((crate, locked), (__version__, __version__),
                         'set dataplane/Cargo.toml\'s version to the release, then build it to update Cargo.lock')

    def test_the_image_builds_it_with_the_pinned_toolchain(self):
        # rust-toolchain.toml isn't copied into the image's build, so rustup doesn't fetch one there: the stage's
        # image must be that toolchain, on the Debian release the Python image is on (the same glibc)
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(root, 'dataplane', 'rust-toolchain.toml')) as f:
            channel = re.search(r'^channel = "([^"]+)"', f.read(), re.M).group(1)
        with open(os.path.join(root, 'Dockerfile')) as f:
            dockerfile = f.read()
        rust = re.search(r'^FROM --platform=\$BUILDPLATFORM rust:([\d.]+)-slim-(\w+)@sha256:\w+ AS dataplane$',
                         dockerfile, re.M)
        image = re.search(r'^FROM debian:(\w+)-slim@sha256:\w+$', dockerfile, re.M)  # Debian's Python (ADR 0031)
        self.assertIsNotNone(rust, 'the data plane stage: rust:<channel>-slim-<debian>@sha256:..., by digest')
        self.assertIsNotNone(image, 'the image: debian:<release>-slim@sha256:..., by digest')
        self.assertEqual(rust.group(1), channel)
        self.assertEqual(rust.group(2), image.group(1), 'the data plane is built on the Debian release it runs on')
        self.assertNotIn('COPY dataplane/ ', dockerfile)
        self.assertIn('COPY --from=dataplane /queryapigate-dataplane /usr/local/bin/queryapigate-dataplane',
                      dockerfile)

    def test_never_unless_the_data_plane_asks_for_one(self):
        res = self.client.get('/q/by_id?id=1', headers={'X-API-Key': self.plain, dataplane.SECRET_HEADER: SECRET})
        self.assertEqual(res.status_code, 200)
        self.assertIsNone(res.headers.get(dataplane.PLAN_HEADER))

    def test_a_call_that_wants_no_plan_keeps_the_metadata_cache(self):
        import json

        from queryapigate import db
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_METADATA_CACHE_TTL': '60'}):
            forwarded = {'X-API-Key': self.restricted, dataplane.SECRET_HEADER: SECRET}
            self.assertEqual(self.client.get('/q/by_id?id=1', headers=forwarded).status_code, 200)  # read and cached
            # Changed behind this process's back, as another instance would: its cache can't know
            details = json.loads(db.connection().execute(
                "SELECT details_json FROM api_keys WHERE name = 'restricted'").fetchone()[0])
            details['allowed_tables'] = ['orders']
            db.connection().execute("UPDATE api_keys SET details_json = ? WHERE name = 'restricted'",
                                    (json.dumps(details),))
            self.assertEqual(self.client.get('/q/by_id?id=1', headers=forwarded).status_code, 200)  # cached
            wanting = {**forwarded, WANTED: '1', **PAIRED}
            self.assertEqual(self.client.get('/q/by_id?id=1', headers=wanting).status_code, 403)  # read fresh

    def test_the_metadata_cache_is_bypassed_for_the_data_plane(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_METADATA_CACHE_TTL': '60'}):
            self.call('/q/by_id?id=1', self.restricted)  # cached for ordinary calls, from here on
            apikeys.update_key('restricted', allowed_tables=['orders'])
            res = self.client.get('/q/by_id?id=1', headers={'X-API-Key': self.restricted,
                                                             dataplane.SECRET_HEADER: SECRET, WANTED: '1', **PAIRED})
        self.assertEqual(res.status_code, 403)  # the fresh grant, not the cached one


class WhyNoPlanTests(PlanTestCase):
    """A call the data plane asked a plan for and got none says why, once per query version, and is counted by query
    and reason: a query kept with Python is never kept there unsaid (the production test, 2026-12-04)."""

    def setUp(self):
        super().setUp()
        dataplane._kept_seen.clear()  # once per process: other tests' calls said theirs already

    def kept(self):
        text = self.client.get('/metrics').get_data(as_text=True)
        return {m.group(1, 2): int(m.group(3)) for m in
                re.finditer(r'queryapigate_dataplane_kept_total\{query="([^"]+)",reason="([^"]+)"\} (\d+)', text)}

    def test_each_reason_is_logged_once_per_query_version_and_counted_every_time(self):
        before = self.kept()
        with self.assertLogs('queryapigate', 'INFO') as logged:
            for _ in range(3):
                self.assertIsNone(self.call('/q/text_placeholder?id=1', self.plain)[1])
                self.assertIsNone(self.call('/q/by_id?id=1', self.limited)[1])
        said = [r.getMessage() for r in logged.records if 'not the data plane' in r.getMessage()]
        self.assertEqual(said, [
            "Saved query 'text_placeholder' (version 1) is served by Python, not the data plane: its SQL has {name} "
            'text placeholders.',
            "Saved query 'by_id' (version 1) is served by Python, not the data plane: its caller is one the data "
            'plane leaves to Python (an administrator, a signed-in user, another workspace, a key with a quota or '
            'max_concurrent, or a rate limit without Redis).'])
        after = self.kept()
        self.assertEqual(after[('text_placeholder', 'text_placeholder')]
                         - before.get(('text_placeholder', 'text_placeholder'), 0), 3)
        self.assertEqual(after[('by_id', 'caller')] - before.get(('by_id', 'caller'), 0), 3)

    def test_a_query_s_own_settings_are_named(self):
        for setting, value, reason in (('cache_ttl', 60, 'cache_ttl'), ('max_concurrent', 2, 'query_limits'),
                                       ('record_parameters', True, 'record_parameters')):
            with self.subTest(setting):
                name = f'with_{setting}'
                res = save_query(self.client, headers=ADMIN, body={
                    'filename': name, 'connection_name': 'pg', 'description': name,
                    'sql_query': 'SELECT id, email, name FROM customers WHERE id = :id',
                    'query_parameters': {'id': 'int'}, setting: value})
                self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
                before = self.kept().get((name, reason), 0)
                self.assertIsNone(self.call(f'/q/{name}?id=1', self.plain)[1])
                # a cached query's miss, without Redis: its cache is this process's memory (ADR 0036)
                self.assertEqual(self.kept().get((name, reason), 0) - before, 1)

    def test_libpq_tls_settings_from_outside_the_connection_keep_its_calls(self):
        # Python's libpq reads them, and the data plane - maybe in another container - can't know them
        self.assertIsNotNone(self.call('/q/by_id?id=1', self.plain)[1])
        with tempfile.TemporaryDirectory() as home:
            Path(home, '.postgresql').mkdir()
            Path(home, '.postgresql', 'root.crt').write_text('a CA')
            for env in ({'PGSSLROOTCERT': '/etc/ca.pem'}, {'PGSSLMODE': 'verify-full'}, {'HOME': home}):
                with self.subTest(env), mock.patch.dict(os.environ, env):
                    before = self.kept().get(('by_id', 'tls_defaults'), 0)
                    self.assertIsNone(self.call('/q/by_id?id=1', self.plain)[1])
                    self.assertEqual(self.kept().get(('by_id', 'tls_defaults'), 0) - before, 1)

    def test_with_redis_a_query_s_own_limits_travel_in_its_plan(self):
        res = save_query(self.client, headers=ADMIN, body={
            'filename': 'guarded', 'connection_name': 'pg', 'description': 'guarded', 'max_concurrent': 2,
            'rate_limit': '30/minute', 'rate_limit_burst': 5,
            'sql_query': 'SELECT id, email, name FROM customers WHERE id = :id', 'query_parameters': {'id': 'int'}})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        self.assertIsNone(self.call('/q/guarded?id=1', self.plain)[1])  # without Redis: Python counts them
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_REDIS_URL': 'redis://127.0.0.1:1/0'}):
            plan = self.call('/q/guarded?id=1', self.plain)[1]
        self.assertEqual(plan['query_limits'], {'budget': 'default~guarded', 'max_concurrent': 2,
                                                'rate_limit': [30, 60], 'rate_limit_burst': 5,
                                                'shown': '30/minute'})
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_REDIS_URL': 'redis://127.0.0.1:1/0'}):
            self.assertIsNone(self.call('/q/by_id?id=1', self.plain)[1]['query_limits'])

    def test_with_redis_a_cached_query_s_plan_says_how_its_entries_are_keyed(self):
        # without Redis, a cached query's hit is a hit, whoever asks: its cache is this process's
        save = {'connection_name': 'pg', 'description': 'local', 'cache_ttl': 60, 'query_parameters': {'id': 'int'},
                'sql_query': 'SELECT id, email, name FROM customers WHERE id = :id'}
        self.assertEqual(save_query(self.client, headers=ADMIN, body={'filename': 'local', **save}).status_code, 201)
        self.assertEqual([self.call('/q/local?id=1', self.plain)[0].headers['X-Cache'] for _ in range(2)],
                         ['MISS', 'HIT'])
        # ADR 0036: the data plane reads and writes Python's entries, so it keys them as cache.ResponseCache.key() does
        from queryapigate import cache
        res = save_query(self.client, headers=ADMIN, body={
            'filename': 'cached', 'connection_name': 'pg', 'description': 'cached', 'cache_ttl': 60,
            'sql_query': 'SELECT id, email, name FROM customers WHERE id = :id', 'query_parameters': {'id': 'int'}})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_REDIS_URL': 'redis://127.0.0.1:1/0'}):
            res, plan = self.call('/q/cached?id=1&page_size=5', self.plain)
            self.assertEqual(res.headers['X-Cache'], 'MISS')
            self.assertEqual(plan['cache'], {
                'ttl': 60, 'fields': [],
                # the caller's allowed_tables too: callers held to different tables never share an answer
                'key': {'name': 'cached', 'version': 1, 'uuid': plan['cache']['key']['uuid'], 'connection': 'pg',
                        'database': plan['cache']['key']['database'], 'format': 'json', 'mask': None,
                        'workspace': 'default', 'tables': None},
                'meta': {'name': 'cached', 'version': 1, 'connection': 'pg', 'format': 'json',
                         'workspace': 'default'}})
            # the call's own parts added, the key of the entry Python stored for it
            key = cache.ResponseCache.key(**plan['cache']['key'], values={'id': 1}, page=1, page_size=5, cursor=None)
            stored = [entry['key'] for entry in self.client.get('/api/v1/cache/entries', headers=ADMIN)
                      .get_json()['items']]
            self.assertIn(key, stored)
            # the data plane asking for one is run, not answered from the cache - only a run makes a plan
            res, plan = self.call('/q/cached?id=1&page_size=5', self.plain)
            self.assertEqual(res.headers['X-Cache'], 'MISS')
            self.assertIsNotNone(plan)
            # and any other call is a hit
            res, plan = self.call('/q/cached?id=1&page_size=5', self.plain, secret=None)
            self.assertEqual((res.headers['X-Cache'], plan), ('HIT', None))
        # masked: its rules are part of the key, so a caller with others never shares an entry
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_REDIS_URL': 'redis://127.0.0.1:1/0'}):
            plan = self.call('/q/cached?id=2', self.masked)[1]
        self.assertIsNotNone(plan['cache']['key']['mask'])

    def test_none_for_a_call_that_gets_its_plan(self):
        before = self.kept()
        self.assertIsNotNone(self.call('/q/by_id?id=1', self.plain)[1])
        self.assertEqual(self.kept(), before)


class WhatAPlanHoldsTests(PlanTestCase):
    def test_the_statement_in_segments_around_its_parameters(self):
        statement = self.call('/q/by_id?id=1', self.plain)[1]['statement']
        self.assertEqual(statement['segments'], ['SELECT id, email, name FROM customers WHERE id = ', {'param': 'id'},
                                                 ''])
        self.assertTrue(statement['paginated'])
        self.assertIsNone(statement['limit'])
        self.assertIsNone(statement['hint_at'])

    def test_mysql_s_hint_goes_at_a_byte_offset_after_a_comment_that_isn_t_ascii(self):
        """The data plane slices the SQL's UTF-8 bytes: counted in characters, a wider character before SELECT would
        put the time limit inside the comment, and the query would run without one."""
        sql = '-- ééééééééé\nSELECT id FROM customers'
        statement = dataplane.statement(sql, 'mysql')
        text = statement['segments'][0].encode('utf-8')
        self.assertEqual(text[:statement['hint_at']].decode('utf-8'), '-- ééééééééé\nSELECT')

    def test_its_own_window_apart_to_be_resolved_per_call(self):
        statement = self.call('/q/paged?n=5', self.plain)[1]['statement']
        self.assertEqual(statement['segments'], ['SELECT id, email, name FROM customers ORDER BY id'])
        self.assertEqual(statement['limit'], {'param': 'n', 'clause': 'LIMIT'})
        self.assertEqual(statement['offset'], {'value': 2})

    def test_a_masked_key_s_actions_by_column_and_when_they_expire(self):
        plan = self.call('/q/by_id?id=1', self.masked)[1]
        self.assertEqual(plan['mask']['columns'], 3)
        self.assertEqual(plan['mask']['actions'], [None, 'hash', None])
        self.assertEqual([f['column'] for f in plan['mask']['fired']], ['email'])
        self.assertTrue(0 < plan['expires_in'] <= 60)

    def test_a_table_restricted_postgres_call_pins_its_search_path(self):
        self.assertEqual(self.call('/q/by_id?id=1', self.restricted)[1]['search_path'], 'public')


def literal(value):
    """A parameter's value as SQL text - what both drivers' client-side `format` binding puts in its place, for the
    values params.py lets through. The data plane quotes strings for its dialect; this is enough for comparing."""
    if value is None:
        return 'NULL'
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, (int, float)):
        return repr(value)
    return "'" + value.replace("'", "''") + "'"


def as_runner_sends(sql, params, limit, offset, dialect, hint=None):
    """The text a driver receives from the runner (runners._prepare(), and the MySQL hint), with its `%s` markers
    filled as client-side binding fills them."""
    sql, args, _sliced = runners._prepare(sql, params, 'format', limit, offset, dialect)
    if hint is not None:
        end = runners._leading_select(sql)
        sql = f'{sql[:end]} {hint}{sql[end:]}'
    if args is None:
        return sql
    return sql % tuple(literal(a) for a in args)


def as_plan_sends(statement, params, limit, offset, hint=None):
    """The same text, built from a plan the way the data plane builds it - the algorithm it implements."""
    pieces = []
    for i, segment in enumerate(statement['segments']):
        if isinstance(segment, dict):
            pieces.append(literal(params[segment['param']]))
        elif i == 0 and hint is not None:
            at = statement['hint_at']
            pieces.append(f'{segment[:at]} {hint}{segment[at:]}')
        else:
            pieces.append(segment)
    sql = ''.join(pieces)
    if not statement['paginated']:
        return sql
    window = limit + 1  # the one-more-row probe for has_more
    own_limit, own_offset = (None if statement[part] is None else sqltools._window_value(
        str(statement[part]['value']) if 'value' in statement[part] else ':' + statement[part]['param'], params,
        statement[part].get('clause', part.upper())) for part in ('limit', 'offset'))
    own_offset = own_offset or 0
    if own_limit is not None:
        window = max(0, min(window, own_limit - offset))
    return f'{sql}\nLIMIT {window} OFFSET {own_offset + offset}'


STATEMENTS = [
    ('SELECT * FROM t WHERE id = :id', {'id': 7}),
    ('SELECT * FROM t WHERE name = :name AND id > :id', {'name': "O'Brien", 'id': 1}),
    ("SELECT ':not_a_param', id FROM t WHERE a = :a", {'a': 'x'}),
    ('SELECT id FROM t -- :nor_this\nWHERE a = :a', {'a': 1}),
    ("SELECT '100%' AS pct, id FROM t WHERE a = :a", {'a': 'x%y'}),
    ('/* 50% off */ SELECT id FROM t WHERE a = :a', {'a': 2}),
    ('SELECT id FROM t', {}),
    ('SELECT id FROM t LIMIT 3', {}),
    ('SELECT id FROM t LIMIT :n', {'n': 4}),
    ('SELECT id FROM t LIMIT :n OFFSET :m', {'n': 5, 'm': '2'}),
    ('SELECT id FROM t LIMIT ALL', {}),
    ('SELECT id FROM t LIMIT 2, 10', {}),
    ('SELECT id FROM t OFFSET 3', {}),
    ('SELECT id FROM t OFFSET 1 ROWS FETCH FIRST 2 ROWS ONLY', {}),
    ('SELECT id FROM t FETCH FIRST ROW ONLY', {}),
    ("SELECT 'x LIMIT 3' AS s FROM t WHERE a = :a", {'a': True}),
    ('SELECT * FROM (SELECT * FROM t LIMIT 2) s WHERE a = :a', {'a': None}),
    ('WITH c AS (SELECT * FROM t WHERE a = :a) SELECT * FROM c LIMIT 10', {'a': 1.5}),
    ('SELECT id FROM t WHERE a = :a AND b = :a', {'a': 3}),
    ('SHOW TABLES', {}),
]


class AppliedAsTheDataPlaneDoesTests(unittest.TestCase):
    """A plan's statement, built per call as the data plane builds it, is the text the runner sends - for every way a
    statement ends, binds and pages. This is the spec the Rust side is tested against too."""

    def test_the_same_sql_as_the_runner_for_every_window_and_page(self):
        for dialect in dataplane.DIALECTS:
            for sql, params in STATEMENTS:
                statement = dataplane.statement(sql, dialect)
                if statement is None:
                    self.assertEqual(dialect, 'mysql')
                    self.assertIsNone(runners._leading_select(sql))
                    continue
                hint = '/*+ MAX_EXECUTION_TIME(500) */' if dialect == 'mysql' else None
                for limit, offset in ((10, 0), (1, 0), (2, 1), (3, 5), (100, 40)):
                    with self.subTest(dialect=dialect, sql=sql, limit=limit, offset=offset):
                        expected = as_runner_sends(sql, params, limit, offset, dialect, hint)
                        self.assertEqual(as_plan_sends(statement, params, limit, offset, hint), expected)

    def test_a_statement_that_is_not_paged_is_sent_as_written(self):
        statement = dataplane.statement('SHOW TABLES', 'postgres')
        self.assertFalse(statement['paginated'])
        self.assertEqual(statement['segments'], ['SHOW TABLES'])


if __name__ == '__main__':
    unittest.main()


class ClientAddressTests(unittest.TestCase):
    """Behind the data plane every request comes over loopback: the client's own address travels in X-QAG-Peer, taken
    only beside the secret - so open-access mode's loopback rule and a key's allowed_ips judge the client, not it."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name,
                                               'QUERYAPIGATE_DATAPLANE_SECRET': SECRET})
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop('QUERYAPIGATE_API_KEY', None)
        write_connections({})
        self.client = create_app().test_client()

    def get(self, path, peer=None, secret=SECRET, **headers):
        if secret is not None:
            headers[dataplane.SECRET_HEADER] = secret
        if peer is not None:
            headers[dataplane.PEER_HEADER] = peer
        return self.client.get(path, headers=headers)  # the test client's own address is 127.0.0.1

    def test_open_access_mode_refuses_a_remote_client_the_data_plane_forwards(self):
        res = self.get('/catalog', peer='203.0.113.9')
        self.assertEqual(res.status_code, 403)
        self.assertEqual(res.get_json()['code'], 'open_access_remote')
        self.assertEqual(self.get('/catalog', peer='127.0.0.1').status_code, 200)

    def test_a_peer_that_is_not_an_address_counts_as_remote(self):
        for peer in ('', 'localhost', '127.0.0.1, 10.0.0.1', None):
            with self.subTest(peer=peer):
                self.assertEqual(self.get('/catalog', peer=peer).status_code, 403)

    def test_without_the_secret_a_client_s_x_qag_peer_is_ignored(self):
        # the real peer, loopback, decides - a client can't claim another address, nor lose its own
        self.assertEqual(self.get('/catalog', peer='203.0.113.9', secret=None).status_code, 200)

    def test_a_secret_that_does_not_match_fails_closed(self):
        """A data plane with another secret relays every client over loopback: they must not pass for local ones
        (graduation review, 2026-12-04) - open access refused them nothing, and allowed_ips judged 127.0.0.1."""
        app._unpaired_said.clear()
        self.addCleanup(app._unpaired_said.clear)
        with self.assertLogs('queryapigate', 'ERROR') as logs:
            for peer in ('203.0.113.9', '127.0.0.1', None):
                with self.subTest(peer=peer):
                    res = self.get('/catalog', peer=peer, secret='wrong-secret-of-another-data-plane')
                    self.assertEqual((res.status_code, res.get_json()['code']), (403, 'open_access_remote'))
        said = [line for line in logs.output if 'QUERYAPIGATE_DATAPLANE_SECRET' in line]
        self.assertEqual(len(said), 1, logs.output)  # once per process
        self.assertIn('its callers are treated as remote', said[0])

    def test_a_server_with_no_secret_treats_a_data_plane_s_callers_as_remote(self):
        app._unpaired_said.clear()
        self.addCleanup(app._unpaired_said.clear)
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_DATAPLANE_SECRET': ''}), \
                self.assertLogs('queryapigate', 'ERROR') as logs:
            self.assertEqual(self.get('/catalog', peer='127.0.0.1').status_code, 403)
        self.assertIn('(this server has none set)', logs.output[0])

    def test_a_key_s_allowed_ips_judge_the_client(self):
        key = apikeys.create_key('office', connections=[], allowed_ips=['10.0.0.0/8'])
        self.assertEqual(self.get('/catalog', peer='10.1.2.3', **{'X-API-Key': key}).status_code, 200)
        self.assertEqual(self.get('/catalog', peer='192.0.2.1', **{'X-API-Key': key}).status_code, 401)


class CountedByTheDataPlaneTests(PlanTestCase):
    """A call the data plane forwards after counting it (ADR 0032, section 4): X-QAG-Rate-Counted names the buckets
    and what they said, and Python counts them no more - but only beside the data plane's secret."""

    def get(self, key, counted, secret=SECRET):
        headers = {'X-API-Key': key, dataplane.COUNTED_HEADER: counted}
        if secret:
            headers.update({dataplane.SECRET_HEADER: secret, **PAIRED})
        return self.client.get('/q/by_id?id=1', headers=headers)

    def test_the_header_as_the_data_plane_writes_it(self):
        self.assertEqual(dataplane.counted('client=5,3; key=100,42'), {'client': (5, 3), 'key': (100, 42)})
        self.assertEqual(dataplane.counted('key=100,0'), {'key': (100, 0)})
        for odd in ('', 'key=100', 'key=-1,2', 'key=1,2; key=1,2', 'other=1,2', 'key=١,2', 'key=1,2;', None):
            with self.subTest(odd):
                self.assertEqual(dataplane.counted(odd), {})

    def test_a_key_s_bucket_counted_by_the_data_plane_is_not_counted_again(self):
        res = self.get(self.limited, 'key=100,42')
        self.assertEqual(res.status_code, 200)
        self.assertEqual((res.headers['X-RateLimit-Key-Limit'], res.headers['X-RateLimit-Key-Remaining']),
                         ('100', '42'))
        res = self.get(self.limited, None, secret=None)
        self.assertEqual(res.headers['X-RateLimit-Key-Remaining'], '99')  # Python's own bucket: one call, this one

    def test_nor_the_client_s(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_RATE_LIMIT': '5/minute'}):
            res = self.get(self.limited, 'client=5,0; key=100,7')
            self.assertEqual(res.status_code, 200)
            names = ('Limit', 'Remaining', 'Key-Limit', 'Key-Remaining')
            self.assertEqual([res.headers[f'X-RateLimit-{name}'] for name in names], ['5', '0', '100', '7'])
            # Only the client's counted there (Redis failed for the key's): Python counts the key's
            res = self.get(self.limited, 'client=5,4')
            self.assertEqual((res.headers['X-RateLimit-Remaining'], res.headers['X-RateLimit-Key-Remaining']),
                             ('4', '99'))

    def test_without_the_secret_python_counts_as_ever(self):
        remaining = [self.get(self.limited, 'key=100,42', secret=secret).headers['X-RateLimit-Key-Remaining']
                     for secret in (None, 'wrong')]
        self.assertEqual(remaining, ['99', '98'])

    def test_never_from_a_data_plane_of_another_release(self):
        res = self.client.get('/q/by_id?id=1', headers={'X-API-Key': self.limited, dataplane.SECRET_HEADER: SECRET,
                                                         dataplane.COUNTED_HEADER: 'key=100,50'})
        self.assertEqual(res.headers['X-RateLimit-Key-Remaining'], '99')

    def test_a_key_without_a_limit_gets_no_limit_headers_from_it(self):
        res = self.get(self.plain, 'key=100,42')
        self.assertNotIn('X-RateLimit-Key-Limit', res.headers)

    def test_a_query_s_own_bucket_counted_by_the_data_plane_is_not_counted_again(self):
        self.assertEqual(dataplane.counted('key=100,4; query=1,0'), {'key': (100, 4), 'query': (1, 0)})
        res = save_query(self.client, headers=ADMIN, body={
            'filename': 'once', 'connection_name': 'pg', 'description': 'once', 'rate_limit': '1/minute',
            'sql_query': 'SELECT id, email, name FROM customers WHERE id = :id', 'query_parameters': {'id': 'int'}})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        headers = {'X-API-Key': self.plain, dataplane.SECRET_HEADER: SECRET, **PAIRED}
        # Counted in its bucket by the data plane, every time: Python lets each through, its own bucket untouched
        for _ in range(3):
            res = self.client.get('/q/once?id=1', headers={**headers, dataplane.COUNTED_HEADER: 'query=1,0'})
            self.assertEqual(res.status_code, 200)
        # Not counted there: Python counts it - the first of its 1/minute, then a refusal
        statuses = [self.client.get('/q/once?id=1', headers=headers).status_code for _ in range(2)]
        self.assertEqual(statuses, [200, 429])


class RunReportTests(PlanTestCase):
    """The data plane reports the runs it served (POST /internal/dataplane/runs): each recorded as run_saved() records
    one, and counted in /metrics - and nothing without its secret."""

    ENTRY = {'executed_at': '2026-10-27 12:00:00', 'connection_name': 'pg', 'request_id': 'dp-run-1',
             'key_name': 'plain', 'transport': 'rest', 'status': 'success', 'rows': 3, 'duration_ms': 1,
             'serialization_ms': 0.1}
    RUN = {'query': 'by_id', 'version': 1, 'entry': json.dumps(ENTRY), 'executed_at': '2026-10-27 12:00:00',
           'status': 'success', 'key': 'plain', 'connection': 'pg', 'transport': 'rest', 'rows': 3,
           'dialect': 'postgres', 'method': 'GET', 'http_status': 200, 'seconds': 0.002, 'query_seconds': 0.001,
           'serialization_seconds': 0.0001}

    def setUp(self):
        super().setUp()
        from queryapigate import alerts
        self.addCleanup(alerts._refusals.clear)  # the refusals reported here are the process's, for its alerts

    def report(self, secret=SECRET, own=True):
        headers = {dataplane.SECRET_HEADER: secret} if secret else {}
        if own:
            headers[dataplane.OWN_HEADER] = '1'
        return self.client.post('/internal/dataplane/runs', json={'runs': [self.RUN]}, headers=headers)

    def history(self):
        from queryapigate import store
        return store.load_versions('by_id')['1']['execution_history']

    def test_without_the_secret_it_isn_t_there(self):
        for secret in (None, 'wrong'):
            with self.subTest(secret=secret):
                self.assertEqual(self.report(secret).status_code, 404)
        self.assertEqual(self.history(), [])

    def test_nor_on_a_call_the_data_plane_relays(self):
        # Every client's call through the data plane carries the secret: only the data plane's own carry X-QAG-Own
        # too, which it takes off whatever a client sends. The secret alone let anyone write run history.
        self.assertEqual(self.report(own=False).status_code, 404)
        for value in ('0', 'yes', ''):
            with self.subTest(value=value):
                res = self.client.post('/internal/dataplane/runs', json={'runs': [self.RUN]},
                                       headers={dataplane.SECRET_HEADER: SECRET, dataplane.OWN_HEADER: value})
                self.assertEqual(res.status_code, 404)
        res = self.client.post('/internal/dataplane/lease', json={'holder': 'dp'},
                               headers={dataplane.SECRET_HEADER: SECRET, dataplane.VERSION_HEADER: __version__})
        self.assertEqual(res.status_code, 404)
        self.assertEqual(self.history(), [])

    def test_a_reported_run_is_recorded_as_python_records_one(self):
        self.assertEqual(self.report().status_code, 204)
        self.assertEqual(self.history(), [self.ENTRY])

    def test_and_counted_in_metrics(self):
        import re

        def counts():  # /metrics counts for the whole process, so before and after
            text = self.client.get('/metrics').get_data(as_text=True)
            found = {}
            for name in ('queryapigate_requests_total{method="GET",endpoint="api.run_named_query",status="200",'
                         'key="plain"}', 'queryapigate_rows_returned_total{connection="pg",dialect="postgres",'
                         'key="plain"}'):
                match = re.search(re.escape(name) + r' (\d+)', text)
                found[name] = int(match.group(1)) if match else 0
            return list(found.values())
        before = counts()
        self.report()
        self.assertEqual([after - was for after, was in zip(counts(), before, strict=True)], [1, 3])

    def test_and_counted_as_the_data_plane_s_by_connection(self):
        def served():
            text = self.client.get('/metrics').get_data(as_text=True)
            match = re.search(r'queryapigate_dataplane_served_total\{connection="pg"\} (\d+)', text)
            return int(match.group(1)) if match else 0
        before = served()
        self.client.post('/internal/dataplane/runs', json={'runs': [self.RUN, self.RUN]}, headers=OWN)
        self.assertEqual(served() - before, 2)

    def test_a_run_its_query_s_own_limits_refused_is_an_alert_s_and_a_rejection(self):
        from queryapigate import alerts, metrics
        refused = [{**self.RUN, 'status': 'error', 'http_status': 429, 'code': code,
                    'entry': json.dumps({**self.ENTRY, 'status': 'error', 'code': code})}
                   for code in ('query_rate_limited', 'query_busy', 'query_busy')]
        rejections = int(re.search(r'queryapigate_rate_limit_rejections_total (\d+)', metrics.render()).group(1))
        res = self.client.post('/internal/dataplane/runs', json={'runs': refused}, headers=OWN)
        self.assertEqual(res.status_code, 204)
        self.assertEqual(len(alerts._refusals[('query', ('default', 'by_id'))]), 3)
        after = int(re.search(r'queryapigate_rate_limit_rejections_total (\d+)', metrics.render()).group(1))
        self.assertEqual(after - rejections, 1)  # its rate limit's refusal only, as Python counts its own

    def test_its_answers_from_the_cache_are_counted_as_python_s_own(self):
        # ADR 0036: a hit is no run - counted in the cache's hits, the requests and the data plane's served calls; a
        # miss is a run, and counted in the cache's misses too
        def counts():
            text = self.client.get('/metrics', headers=ADMIN).get_data(as_text=True)
            found = []
            for name in ('queryapigate_cache_hits_total', 'queryapigate_cache_misses_total',
                         'queryapigate_requests_total{method="GET",endpoint="api.run_named_query",status="304",'
                         'key="plain"}',
                         'queryapigate_dataplane_served_total{connection="pg"}'):
                match = re.search(re.escape(name) + r' (\d+)', text)
                found.append(int(match.group(1)) if match else 0)
            return found
        before = counts()
        res = self.client.post('/internal/dataplane/runs', headers=OWN, json={
            'runs': [{**self.RUN, 'cache': 'miss'}], 'cache_hits': [
                {'connection': 'pg', 'key': 'plain', 'method': 'GET', 'http_status': 200, 'seconds': [0.001, 0.002]},
                {'connection': 'pg', 'key': 'plain', 'method': 'GET', 'http_status': 304, 'seconds': [0.001]}]})
        self.assertEqual(res.status_code, 204)
        self.assertEqual([after - was for after, was in zip(counts(), before, strict=True)], [3, 1, 1, 4])
        self.assertEqual(self.history(), [self.ENTRY])  # the miss's run, and no other

    def test_its_runs_and_cache_hits_are_counted_by_query(self):
        # The Console's Home draws traffic by API from queryapigate_saved_query_calls_total; a hit from a data plane
        # before 0.59 names no query and is counted only where it was before
        def calls(status, cache):
            text = self.client.get('/metrics', headers=ADMIN).get_data(as_text=True)
            match = re.search(re.escape('queryapigate_saved_query_calls_total'
                                        f'{{query="by_id",status="{status}",cache="{cache}"}}') + r' (\d+)', text)
            return int(match.group(1)) if match else 0
        seen = [('200', 'none'), ('200', 'miss'), ('200', 'hit'), ('304', 'hit')]
        before = [calls(*s) for s in seen]
        res = self.client.post('/internal/dataplane/runs', headers=OWN, json={
            'runs': [self.RUN, {**self.RUN, 'cache': 'miss'}], 'cache_hits': [
                {'query': 'by_id', 'connection': 'pg', 'key': 'plain', 'method': 'GET', 'http_status': 200,
                 'seconds': [0.001, 0.002, 0.001]},
                {'query': 'by_id', 'connection': 'pg', 'key': 'plain', 'method': 'GET', 'http_status': 304,
                 'seconds': [0.001]},
                {'connection': 'pg', 'key': 'plain', 'method': 'GET', 'http_status': 200, 'seconds': [0.001]}]})
        self.assertEqual(res.status_code, 204)
        # by what the cache did: a run of an uncached query, one that missed, and the hits
        self.assertEqual([calls(*s) - was for s, was in zip(seen, before, strict=True)], [1, 1, 3, 1])

    def test_runs_it_dropped_are_counted_as_history_s_own(self):
        from queryapigate import metrics
        before = metrics.history_counts().get('dropped', 0)
        res = self.client.post('/internal/dataplane/runs', json={'runs': [self.RUN], 'dropped': 7},
                               headers=OWN)
        self.assertEqual(res.status_code, 204)
        self.assertEqual(metrics.history_counts().get('dropped', 0) - before, 7)
        self.assertEqual(self.history(), [self.ENTRY])

    def test_the_429s_it_answered_are_counted_as_python_s_own(self):
        # ADR 0032, section 5: in the rejections, the alerts and the request counters - and none is a run
        from queryapigate import alerts

        def counts():
            text = self.client.get('/metrics', headers=ADMIN).get_data(as_text=True)
            found = []
            for name in ('queryapigate_rate_limit_rejections_total',
                         'queryapigate_requests_total{method="GET",endpoint="api.run_named_query",status="429",'
                         'key="limited"}',
                         'queryapigate_requests_total{method="POST",endpoint="api.run_named_query",status="429",'
                         'key="-"}'):
                match = re.search(re.escape(name) + r' (\d+)', text)
                found.append(int(match.group(1)) if match else 0)
            return found

        def refusals(who):
            with alerts._lock:
                return len(alerts._refusals.get(who, ()))
        before, key, client = counts(), refusals(('key', ('default', 'limited'))), refusals(('client', '203.0.113.9'))
        res = self.client.post('/internal/dataplane/runs', headers=OWN, json={
            'runs': [], 'dropped': 0, 'rate_limited': [
                {'scope': 'key', 'workspace': 'default', 'key': 'limited', 'method': 'GET', 'seconds': [0.001, 0.002]},
                {'scope': 'client', 'client': '203.0.113.9', 'method': 'POST', 'seconds': [0.001]}]})
        self.assertEqual(res.status_code, 204)
        self.assertEqual([after - was for after, was in zip(counts(), before, strict=True)], [3, 2, 1])
        self.assertEqual(refusals(('key', ('default', 'limited'))) - key, 2)
        self.assertEqual(refusals(('client', '203.0.113.9')) - client, 1)
        self.assertEqual(self.history(), [])

    def test_a_key_that_keeps_getting_them_raises_its_alert(self):
        from queryapigate import alerts
        seconds = [0.001] * alerts.RATE_LIMITED_PER_HOUR
        self.client.post('/internal/dataplane/runs', headers=OWN, json={
            'runs': [], 'rate_limited': [{'scope': 'key', 'workspace': 'default', 'key': 'limited', 'method': 'GET',
                                          'seconds': seconds}]})
        raised = [a for a in self.client.get('/api/v1/alerts', headers=ADMIN).get_json()['items']
                  if a['kind'] == 'key_rate_limited']
        self.assertEqual([a['id'] for a in raised], ['key_rate_limited:limited'])

    def test_its_event_is_the_one_python_writes(self):
        from queryapigate import events
        self.assertEqual(self.report().status_code, 204)
        if runstore.enabled():
            row = runstore.query(f'SELECT {runstore.EVENT_COLUMNS} FROM events ORDER BY id DESC LIMIT 1')[0]
            payload = runstore.event_payload(row)
        else:
            payload = db.connection().execute('SELECT payload_json FROM events ORDER BY id DESC LIMIT 1').fetchone()[0]
        self.assertEqual(payload, json.dumps(events.run_payload('by_id', 1, self.ENTRY), default=str))
