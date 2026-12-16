"""Tests for mcp_server.py - the MCP server exposing read-only saved queries as tools (BACKLOG #42).

The pure helpers (is_read_only, input_schema, list_tools_for) and call_tool_for() need no `mcp` package
install - they're plain Python/Flask, exercised directly here. A real end-to-end test against the actual
`mcp` SDK's client/server wiring lives in EndToEndMcpTests, skipped when that optional extra isn't
installed."""
import json
import os
import re
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest import mock

from queryapigate import apikeys, config, create_app, mcp_server, store
from tests.helpers import save_query, write_connections

try:
    import mcp  # noqa: F401
    HAVE_MCP_SDK = True
except ImportError:
    HAVE_MCP_SDK = False


class McpTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        tmp = self.tmp.name
        self.db_path = os.path.join(tmp, 'test.db')
        conn = sqlite3.connect(self.db_path)
        conn.execute('CREATE TABLE t (id INTEGER, name TEXT)')
        conn.executemany('INSERT INTO t VALUES (?, ?)', [(i, f'row{i}') for i in range(1, 6)])
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': tmp, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        write_connections({'a': {'db': 'sqlite', 'database': self.db_path, 'active': True}})
        self.app = create_app()
        self.client = self.app.test_client()
        self.admin_headers = {'X-API-Key': 'admin-key'}

    def save(self, filename, sql='SELECT * FROM t ORDER BY id', **extra):
        res = save_query(self.client, {
            'author': 'a', 'description': 'd', 'sql_query': sql, 'filename': filename,
            'connection_name': 'a', **extra}, headers=self.admin_headers)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))

    def catalog(self, headers):
        res = self.client.get('/catalog', headers=headers)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        return res.get_json()['queries']

    def create_scoped_key(self, **fields):
        res = self.client.post('/api/v1/api-keys', json={'name': 'scoped', 'connections': [], **fields},
                               headers=self.admin_headers)
        return res.get_json()['secret']


@unittest.skipUnless(HAVE_MCP_SDK, 'the mcp package is not installed')
class OpenAccessTests(McpTestCase):
    """With no key, administrator, JWT or OAuth configured, the MCP server answers only local clients - as REST's gate
    does (open_access_remote) - however a client reaches it. Before 0.47 it let any client in as the unrestricted OPEN
    caller: every saved query, ad-hoc SQL on every connection, an agent's writes."""

    def setUp(self):
        super().setUp()
        self.save('q1')
        os.environ.pop('QUERYAPIGATE_API_KEY')  # the patch.dict in McpTestCase restores it
        self.assertFalse(apikeys.auth_required())

    def http(self, peer):
        from starlette.testclient import TestClient
        client = TestClient(mcp_server.build_asgi_app(self.app), client=(peer, 50000))
        client.__enter__()
        self.addCleanup(client.__exit__, None, None, None)
        return client

    def initialize(self, client, headers=None, path='/mcp/'):
        return client.post(path, headers={'Accept': 'application/json, text/event-stream', 'Host': 'localhost:5001',
                                          **(headers or {})},
                           json={'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
                                 'params': {'protocolVersion': '2025-06-18', 'capabilities': {},
                                            'clientInfo': {'name': 'test', 'version': '1'}}})

    def test_a_remote_client_is_refused_before_anything_is_answered(self):
        # 172.17.0.1 is how a client reaching `docker run -p` looks from inside the container, even from the host
        for peer in ('203.0.113.9', '172.17.0.1', '10.0.0.5', '::ffff:10.0.0.5', 'testclient'):
            with self.subTest(peer=peer):
                res = self.initialize(self.http(peer))
                self.assertEqual((res.status_code, res.json()['code']), (403, 'open_access_remote'))
                self.assertIn('QUERYAPIGATE_API_KEY', res.json()['error'])

    def test_a_local_client_is_answered_as_before(self):
        for peer in ('127.0.0.1', '::1'):
            with self.subTest(peer=peer):
                self.assertEqual(self.initialize(self.http(peer)).status_code, 200)

    def test_a_page_in_a_local_browser_is_refused(self):
        """Somebody else's page, its name pointed at 127.0.0.1 (DNS rebinding) - or sending what it can't read."""
        client = self.http('127.0.0.1')
        for headers in ({'Host': 'evil.example'}, {'Host': 'evil.example:5001'}, {'Host': 'localhost.evil.example'},
                        {'Origin': 'https://evil.example'}, {'Origin': 'null'}):
            with self.subTest(headers=headers):
                res = self.initialize(client, headers)
                self.assertEqual((res.status_code, res.json()['code']), (403, 'open_access_remote'))
        for headers in ({'Host': '127.0.0.1:5001'}, {'Host': '[::1]:5001'}, {'Origin': 'http://localhost:6274'}):
            with self.subTest(headers=headers):
                self.assertEqual(self.initialize(client, headers).status_code, 200)

    def test_both_spellings_are_served_and_neither_redirects(self):
        """A redirect's Location is absolute: behind a proxy that ends TLS it named http://, where a client that
        followed it sent its key in the clear."""
        client = self.http('127.0.0.1')
        for path in ('/mcp', '/mcp/'):
            with self.subTest(path=path):
                self.assertEqual(self.initialize(client, path=path).status_code, 200)
                self.assertEqual(client.get(path, headers={'Host': 'evil.example'}, follow_redirects=False).status_code,
                                 403)

    def test_one_slow_call_holds_up_nobody(self):
        """The server has one event loop: a tool call made on it stopped every other client's, and /health."""
        client, started, go_on, answers = self.http('127.0.0.1'), threading.Event(), threading.Event(), []

        def slow(*_args, **_kwargs):
            started.set()
            go_on.wait(20)
            return {'content': [{'type': 'text', 'text': 'late'}], 'isError': False}

        def call():
            answers.append(client.post('/mcp/', headers={
                'Accept': 'application/json, text/event-stream', 'Host': 'localhost'}, json={
                    'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': 'q1', 'arguments': {}}}))
        with mock.patch.object(mcp_server, 'call_as', side_effect=slow):
            thread = threading.Thread(target=call)
            thread.start()
            try:
                self.assertTrue(started.wait(10))
                self.assertEqual(client.get('/health').status_code, 200)
                self.assertEqual(self.initialize(client).status_code, 200)
                self.assertEqual(answers, [])
            finally:
                go_on.set()
                thread.join(20)
        self.assertIn('late', answers[0].text)

    def test_a_tool_call_and_the_tool_listing_judge_the_peer_too(self):
        refused = mcp_server.handle_call(self.app, '', '', '203.0.113.9', 'q1', {})
        self.assertTrue(refused['isError'])
        self.assertEqual(refused['structuredContent']['code'], 'open_access_remote')
        self.assertFalse(mcp_server.handle_call(self.app, '', '', '127.0.0.1', 'q1', {}).get('isError'))
        self.assertIsNone(mcp_server.permission_for_listing(self.app, '', '', '203.0.113.9'))
        self.assertIsNone(mcp_server.permission_for_listing(self.app, '', '', None))  # no address: remote
        self.assertIs(mcp_server.permission_for_listing(self.app, '', '', '127.0.0.1'), apikeys.OPEN)

    def served(self, peer, trusted):
        """A client as run() serves it: the socket peer kept, then Uvicorn's proxy headers with `trusted` hosts."""
        from starlette.testclient import TestClient
        from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware
        app = mcp_server.keep_socket_peer(ProxyHeadersMiddleware(mcp_server.build_asgi_app(self.app),
                                                                 trusted_hosts=trusted))
        client = TestClient(app, client=(peer, 50000))
        client.__enter__()
        self.addCleanup(client.__exit__, None, None, None)
        return client

    def test_a_forged_x_forwarded_for_doesn_t_make_a_remote_client_local(self):
        # FORWARDED_ALLOW_IPS=* trusts every peer's X-Forwarded-For: the connection's own address still decides
        res = self.initialize(self.served('203.0.113.9', '*'), {'X-Forwarded-For': '127.0.0.1'})
        self.assertEqual((res.status_code, res.json()['code']), (403, 'open_access_remote'))

    def test_a_remote_client_sent_on_by_a_proxy_on_this_host_is_refused(self):
        proxy = self.served('127.0.0.1', '127.0.0.1')
        res = self.initialize(proxy, {'X-Forwarded-For': '203.0.113.9'})
        self.assertEqual((res.status_code, res.json()['code']), (403, 'open_access_remote'))
        self.assertEqual(self.initialize(proxy).status_code, 200)  # the proxy's own call, or a local one, is answered

    def test_with_a_key_configured_a_remote_client_with_it_is_let_in(self):
        os.environ['QUERYAPIGATE_API_KEY'] = 'admin-key'
        client = self.http('203.0.113.9')
        self.assertEqual(self.initialize(client, {'X-API-Key': 'admin-key'}).status_code, 200)
        self.assertEqual(self.initialize(client).json()['code'], 'unauthorized')  # and without it, the usual 401


class IsReadOnlyTests(unittest.TestCase):
    def test_select_is_read_only(self):
        self.assertTrue(mcp_server.is_read_only({'sql_query': 'SELECT * FROM t'}))

    def test_with_is_read_only(self):
        self.assertTrue(mcp_server.is_read_only({'sql_query': 'WITH x AS (SELECT 1) SELECT * FROM x'}))

    def test_insert_is_not_read_only(self):
        self.assertFalse(mcp_server.is_read_only({'sql_query': 'INSERT INTO t VALUES (1, 2)'}))

    def test_update_is_not_read_only(self):
        self.assertFalse(mcp_server.is_read_only({'sql_query': 'UPDATE t SET name = 1'}))

    def test_delete_is_not_read_only(self):
        self.assertFalse(mcp_server.is_read_only({'sql_query': 'DELETE FROM t'}))

    def test_mongo_find_is_always_read_only(self):
        self.assertTrue(mcp_server.is_read_only({'query_type': 'mongo', 'mongo_collection': 'c'}))


class InputSchemaTests(unittest.TestCase):
    def test_plain_placeholder_is_required_string(self):
        schema = mcp_server.input_schema({'sql_query': 'SELECT * FROM t WHERE id = :id', 'query_parameters': {}})
        self.assertEqual(schema['properties']['id'], {'type': 'string'})
        self.assertEqual(schema['required'], ['id'])

    def test_declared_rules_become_json_schema_keywords(self):
        data = {'sql_query': 'SELECT * FROM t WHERE id = :id AND name = :name',
                'query_parameters': {'id': {'type': 'int', 'min': 1, 'max': 100},
                                     'name': {'type': 'str', 'enum': ['a', 'b'], 'required': False}}}
        schema = mcp_server.input_schema(data)
        self.assertEqual(schema['properties']['id'], {'type': 'integer', 'minimum': 1, 'maximum': 100})
        self.assertEqual(schema['properties']['name'], {'type': 'string', 'enum': ['a', 'b']})
        self.assertEqual(schema['required'], ['id'])  # name is optional, not listed

    def test_a_query_with_no_placeholders_has_an_empty_schema(self):
        schema = mcp_server.input_schema({'sql_query': 'SELECT * FROM t', 'query_parameters': {}})
        self.assertEqual(schema, {'type': 'object', 'properties': {}, 'required': []})


class ListToolsForTests(McpTestCase):
    def test_matches_catalog_for_the_admin_key(self):
        self.save('q1')
        self.save('q2', sql='SELECT id FROM t WHERE id = :id')
        tool_names = {t['name'] for t in mcp_server.list_tools_for(apikeys.OPEN)}
        catalog_names = {q['name'] for q in self.catalog(self.admin_headers)}
        # The admin key also always sees the fixed, ad-hoc tools (list_tables/describe_table/execute_sql) - catalog
        # has no equivalent concept, so they're the one expected difference here.
        self.assertEqual(tool_names, catalog_names | {'list_tables', 'describe_table', 'execute_sql'})
        self.assertEqual(tool_names, {'q1', 'q2', 'list_tables', 'describe_table', 'execute_sql'})

    def test_matches_catalog_for_a_scoped_key(self):
        self.save('reachable')
        self.save('unreachable')
        key = self.create_scoped_key(queries=['reachable'])
        permission = apikeys.authenticate(key)
        tool_names = {t['name'] for t in mcp_server.list_tools_for(permission)}
        catalog_names = {q['name'] for q in self.catalog({'X-API-Key': key})}
        self.assertEqual(tool_names, catalog_names)
        self.assertEqual(tool_names, {'reachable'})

    def test_a_write_query_is_excluded(self):
        self.save('reader', sql='SELECT * FROM t')
        self.save('writer', sql='DELETE FROM t')
        tool_names = {t['name'] for t in mcp_server.list_tools_for(apikeys.OPEN)}
        self.assertEqual(tool_names, {'reader', 'list_tables', 'describe_table', 'execute_sql'})

    def test_a_query_with_mcp_off_is_not_a_tool_but_still_serves_rest(self):
        self.save('shown')
        self.save('hidden', mcp=False)
        names = {t['name'] for t in mcp_server.list_tools_for(apikeys.OPEN)}
        self.assertIn('shown', names)
        self.assertNotIn('hidden', names)
        self.assertEqual(self.client.get('/q/hidden', headers=self.admin_headers).status_code, 200)

    def test_an_mcp_off_query_called_by_name_is_refused(self):
        self.save('hidden', mcp=False)
        result = mcp_server.handle_call(self.app, 'admin-key', '', '10.0.0.1', 'hidden', {})
        self.assertTrue(result.get('isError'))
        self.assertEqual(result['structuredContent']['code'], 'mcp_disabled')

    def test_mcp_exposure_toggles_in_place(self):
        self.save('toggle')
        self.assertIn('toggle', {t['name'] for t in mcp_server.list_tools_for(apikeys.OPEN)})
        off = self.client.patch('/api/v1/queries/toggle/versions/1', json={'mcp': False}, headers=self.admin_headers)
        self.assertEqual(off.status_code, 200, off.get_data(as_text=True))
        self.assertNotIn('toggle', {t['name'] for t in mcp_server.list_tools_for(apikeys.OPEN)})
        on = self.client.patch('/api/v1/queries/toggle/versions/1', json={'mcp': True}, headers=self.admin_headers)
        self.assertEqual(on.status_code, 200, on.get_data(as_text=True))
        self.assertIn('toggle', {t['name'] for t in mcp_server.list_tools_for(apikeys.OPEN)})

    def test_a_write_query_called_by_name_is_refused_whatever_the_grant(self):
        """Unlisted isn't enough: a key allowed to run a write over REST must still not run it as a tool, nor reach an
        older version that writes through `version` (fixed in 0.20.1)."""
        import sqlite3
        self.save('wipe', sql='DELETE FROM t')
        secret = self.create_scoped_key(queries=[{'name': 'wipe', 'allow_writes': True}])
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_ALLOW_WRITES': '1'}):
            result = mcp_server.handle_call(self.app, secret, '', '10.0.0.1', 'wipe', {})
            self.assertTrue(result.get('isError'))
            self.assertEqual(result['structuredContent']['code'], 'read_only')
            self.save('wipe', sql='SELECT COUNT(*) AS n FROM t')  # version 2 reads; version 1 still deletes
            res = self.client.post('/api/v1/queries/wipe/publish', json={'version': 2}, headers=self.admin_headers)
            self.assertLess(res.status_code, 300, res.get_data(as_text=True))
            older = mcp_server.handle_call(self.app, secret, '', '10.0.0.1', 'wipe', {'version': 1})
            self.assertEqual(older['structuredContent']['code'], 'read_only')
        self.assertEqual(sqlite3.connect(self.db_path).execute('SELECT COUNT(*) FROM t').fetchone()[0], 5)

    def test_an_unauthenticated_caller_via_the_server_sees_nothing(self):
        # tools/list's own resolution: a missing or wrong key, with a server key configured, is no caller at all
        self.assertIsNone(mcp_server.permission_for_listing(self.app, 'wrong-key', '', '10.0.0.1'))
        self.assertIsNone(mcp_server.permission_for_listing(self.app, '', '', '10.0.0.1'))
        self.assertTrue(mcp_server.permission_for_listing(self.app, 'admin-key', '', '10.0.0.1').admin)

    def test_tool_shape_carries_schema_and_hints(self):
        self.save('q1', sql='SELECT * FROM t WHERE id = :id')
        tools = mcp_server.list_tools_for(apikeys.OPEN)
        tool = next(t for t in tools if t['name'] == 'q1')
        self.assertEqual(tool['description'], 'd')
        self.assertEqual(tool['inputSchema']['required'], ['id'])
        rows = tool['outputSchema']['properties']['rows']['items']  # typed from its description (ADR 0034)
        self.assertEqual(rows['properties'], {'id': {'type': ['integer', 'null'], 'format': 'int64'},
                                              'name': {'type': ['string', 'null']}})
        self.assertEqual(tool['outputSchema']['required'], ['rows', 'truncated'])
        self.assertTrue(tool['readOnlyHint'])
        self.assertTrue(tool['idempotentHint'])


class ReservedNamesTests(McpTestCase):
    """rc1 (B4, B17): the names a control argument or built-in tool added later would take over, refused now; and a
    saved query listed under a name LLM APIs accept."""

    def refused(self, filename, code, words, sql='SELECT * FROM t ORDER BY id', **extra):
        res = save_query(self.client, {'author': 'a', 'description': 'd', 'sql_query': sql, 'filename': filename,
                                       'connection_name': 'a', **extra}, headers=self.admin_headers)
        self.assertEqual(res.status_code, 400, res.get_data(as_text=True))
        self.assertEqual(res.get_json()['code'], code)
        self.assertIn(words, res.get_json()['error'])

    def test_a_parameter_cant_be_named_like_a_control_argument(self):
        for name in ('page', 'page_size', 'timeout', 'version', 'stream', 'format', 'connection_name', 'approval',
                     'idempotency_key', '_later'):
            with self.subTest(name=name):
                self.refused('q', 'invalid_body', f"{name} can't be a parameter's name",
                             sql=f'SELECT * FROM t WHERE id = :{name}')  # used in the SQL, declared or not
        self.refused('q', 'invalid_body', "timeout can't be a parameter's name", sql='SELECT * FROM t WHERE id = :id',
                     query_parameters={'id': 'int', 'timeout': 'int'})
        self.save('fine', sql='SELECT * FROM t WHERE id = :page_number')  # only the exact names, and a leading _

    def test_a_query_cant_take_a_built_in_or_reserved_tool_name(self):
        for name in ('list_tables', 'execute_sql', 'describe_table', 'list_queries', 'search_queries', 'list.tables'):
            with self.subTest(name=name):
                self.refused(name, 'invalid_name', 'kept for a built-in MCP tool')

    def test_a_query_is_listed_under_a_tool_name_llm_apis_accept(self):
        self.save('monthly revenue')
        self.save('Umsätze.2026')
        self.save('x' * 100)
        tools = [t['name'] for t in mcp_server.list_tools_for(apikeys.OPEN)]
        self.assertIn('monthly_revenue', tools)
        self.assertIn('Ums_tze_2026', tools)
        self.assertIn('x' * 64, tools)
        self.assertTrue(all(re.fullmatch(r'[a-zA-Z0-9_-]{1,64}', t) for t in tools), tools)
        rows = mcp_server.call_tool_for(self.app, apikeys.OPEN, 'monthly_revenue', {})['structuredContent']['rows']
        self.assertEqual(len(rows), 5)
        # a client that called it by the query's own name before 1.0 still can
        rows = mcp_server.call_tool_for(self.app, apikeys.OPEN, 'monthly revenue', {})['structuredContent']['rows']
        self.assertEqual(len(rows), 5)

    def test_a_new_query_whose_tool_name_is_taken_is_refused(self):
        self.save('monthly revenue')
        self.refused('monthly.revenue', 'invalid_name', "listed over MCP as monthly_revenue, as the saved query "
                                                        "'monthly revenue' is")
        self.refused('monthly_revenue', 'invalid_name', 'listed over MCP as monthly_revenue')
        self.save('monthly revenue')  # a new version of the same query is not a new name

    def test_one_stored_before_the_rule_still_runs_and_isnt_listed_over_a_fixed_tool(self):
        with mock.patch('queryapigate.toolnames.check_new_query'):
            self.save('execute_sql')
            self.save('a.b', sql='SELECT 1 AS one')
            self.save('a_b', sql='SELECT 2 AS two')
        self.assertEqual(self.client.get('/q/execute_sql', headers=self.admin_headers).status_code, 200)
        tools = [t['name'] for t in mcp_server.list_tools_for(apikeys.OPEN)]
        self.assertEqual(tools.count('execute_sql'), 1)  # the fixed tool, not the query
        self.assertEqual(tools.count('a_b'), 1)
        # the query named exactly as the tool is the one listed, and the one a call runs
        result = mcp_server.call_tool_for(self.app, apikeys.OPEN, 'a_b', {})
        self.assertEqual(result['structuredContent']['rows'], [{'two': 2}])


class CallToolForTests(McpTestCase):
    def test_returns_the_same_rows_as_the_rest_endpoint(self):
        self.save('q1')
        rest_rows = self.client.get('/q/q1', headers=self.admin_headers).get_json()
        result = mcp_server.call_tool_for(self.app, apikeys.OPEN, 'q1', {})
        self.assertEqual(result['structuredContent']['rows'], rest_rows)
        # The text block is a serialized copy of the same structuredContent, per the MCP spec's own
        # backwards-compatibility convention for a tool with an outputSchema - not something separate.
        self.assertEqual(json.loads(result['content'][0]['text']), result['structuredContent'])

    def test_parameters_are_bound(self):
        self.save('by_id', sql='SELECT * FROM t WHERE id = :id')
        result = mcp_server.call_tool_for(self.app, apikeys.OPEN, 'by_id', {'id': 3})
        self.assertEqual(result['structuredContent']['rows'], [{'id': 3, 'name': 'row3'}])

    def test_no_rows_is_an_empty_list_not_rest_s_message(self):
        self.save('by_id', sql='SELECT * FROM t WHERE id = :id')
        result = mcp_server.call_tool_for(self.app, apikeys.OPEN, 'by_id', {'id': 99})
        self.assertEqual(result['structuredContent'], {'rows': [], 'truncated': False})
        self.assertEqual(json.loads(result['content'][0]['text']), result['structuredContent'])

    def test_a_connection_grant_violation_is_reported_as_an_error_result(self):
        self.save('q1')
        key = self.create_scoped_key(connections=[])  # no reach to connection 'a' or the query by name
        permission = apikeys.authenticate(key)
        result = mcp_server.call_tool_for(self.app, permission, 'q1', {})
        self.assertTrue(result['isError'])
        self.assertIn('content', result)

    def test_an_unknown_query_is_reported_as_an_error_result_not_raised(self):
        result = mcp_server.call_tool_for(self.app, apikeys.OPEN, 'nope', {})
        self.assertTrue(result['isError'])

    def test_result_is_capped_to_mcp_max_rows_and_marked_truncated(self):
        self.save('all_rows')
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_MCP_MAX_ROWS': '2'}):
            result = mcp_server.call_tool_for(self.app, apikeys.OPEN, 'all_rows', {})
        self.assertEqual(len(result['structuredContent']['rows']), 2)
        self.assertTrue(result['structuredContent']['truncated'])

    def test_an_explicit_smaller_page_size_is_honored(self):
        self.save('all_rows')
        result = mcp_server.call_tool_for(self.app, apikeys.OPEN, 'all_rows', {'page_size': 1})
        self.assertEqual(len(result['structuredContent']['rows']), 1)

    def test_the_run_is_recorded_in_execution_history(self):
        self.save('q1')
        mcp_server.call_tool_for(self.app, apikeys.OPEN, 'q1', {})
        content = store.load_versions('q1')
        history = content['1']['execution_history']
        self.assertEqual(len(history), 1)
        self.assertEqual(history[0]['status'], 'success')

    def test_the_run_is_broadcast_to_the_live_home_tab_feed(self):
        self.save('q1')
        broadcaster = self.app.extensions['queryapigate_broadcaster']
        subscriber = broadcaster.subscribe()
        mcp_server.call_tool_for(self.app, apikeys.OPEN, 'q1', {})
        event = subscriber.get_nowait()
        self.assertEqual((event['type'], event['kind'], event['query'], event['source']),
                         ('query.run', 'saved', 'q1', 'mcp'))

    def test_a_cache_ttl_carrying_query_is_actually_served_from_cache_on_the_second_call(self):
        self.save('cached', cache_ttl=60)
        mcp_server.call_tool_for(self.app, apikeys.OPEN, 'cached', {})
        mcp_server.call_tool_for(self.app, apikeys.OPEN, 'cached', {})
        content = store.load_versions('cached')
        # A cache hit returns early in run_saved(), before execution_history is ever touched - so exactly
        # one entry (not two) is the direct evidence the second call was actually served from cache.
        self.assertEqual(len(content['1']['execution_history']), 1)


class GovernanceParityTests(McpTestCase):
    """BACKLOG #61: a call over MCP is governed exactly like the same call over REST - the same outcome (allowed,
    denied, rate-limited), counted in /metrics, and recorded in history. Keeps a future front door from skipping
    what REST's request hooks apply."""

    def setUp(self):
        super().setUp()
        self.save('q1')

    def key(self, name, **grants):
        res = self.client.post('/api/v1/api-keys', json={'name': name, **grants}, headers=self.admin_headers)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        return res.get_json()['secret']

    def over_rest(self, secret, query):
        return self.client.get(f'/q/{query}', headers={'X-API-Key': secret}).status_code

    def over_mcp(self, secret, query):
        result = mcp_server.handle_call(self.app, secret, '', '10.0.0.9', query, {})
        if not result.get('isError'):
            return 200
        text = result['content'][0]['text']
        return 429 if 'Rate limit' in text else 401 if 'Unauthorized' in text else 404 if 'not found' in text else 403

    def test_the_same_outcome_over_both_front_doors(self):
        for transport in ('rest', 'mcp'):
            call = self.over_rest if transport == 'rest' else self.over_mcp
            allowed = self.key(f'{transport}-allowed', connections=['a'], rate_limit='2/minute')
            denied = self.key(f'{transport}-denied', connections=[])
            self.assertEqual(call(allowed, 'q1'), 200, transport)
            self.assertEqual(call(denied, 'q1'), 404, transport)
            self.assertEqual(call('wrong-key', 'q1'), 401, transport)
            self.assertEqual(call(allowed, 'q1'), 200, transport)
            self.assertEqual(call(allowed, 'q1'), 429, transport)  # its own 2/minute

    def test_both_are_recorded_in_history_with_the_caller(self):
        secret = self.key('agent', connections=['a'])
        self.over_rest(secret, 'q1')
        self.over_mcp(secret, 'q1')
        runs = self.client.get('/api/v1/queries/q1/history', headers=self.admin_headers).get_json()['items']
        self.assertEqual([r['key_name'] for r in runs], ['agent', 'agent'])

    def test_mcp_calls_are_counted_in_metrics_apart_from_rest(self):
        secret = self.key('metrics-mcp-agent', connections=['a'])
        self.over_mcp(secret, 'q1')
        self.over_mcp(secret, 'nope')
        self.over_mcp(secret, 'execute_sql')  # no connection_name: an error result, still counted
        body = self.client.get('/metrics').get_data(as_text=True)
        self.assertIn('queryapigate_requests_total{method="MCP",endpoint="mcp.saved_query",status="200",'
                      'key="metrics-mcp-agent"} 1', body)
        self.assertIn('queryapigate_requests_total{method="MCP",endpoint="mcp.saved_query",status="404",'
                      'key="metrics-mcp-agent"} 1', body)
        self.assertIn('queryapigate_requests_total{method="MCP",endpoint="mcp.execute_sql",status="400",'
                      'key="metrics-mcp-agent"} 1', body)

    def test_the_server_wide_client_limit_applies_before_authentication(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_RATE_LIMIT': '2/minute'}):
            results = [mcp_server.handle_call(self.app, 'wrong-key', '', '10.0.0.77', 'q1', {})['content'][0]['text']
                       for _ in range(3)]
        self.assertIn('Unauthorized', results[0])
        self.assertIn('Rate limit exceeded', results[2])  # guessing keys is throttled too

    def test_a_signed_in_user_can_call_tools_with_a_bearer_token(self):
        import time

        import jwt
        secret = 'a-shared-secret-that-is-long-enough-for-hs256'
        self.client.post('/api/v1/roles', json={'name': 'agents', 'connections': ['a']}, headers=self.admin_headers)
        token = jwt.encode({'sub': 'alice', 'exp': int(time.time()) + 300}, secret, algorithm='HS256')
        env = {'QUERYAPIGATE_JWT_SECRET': secret, 'QUERYAPIGATE_JWT_ROLE': 'agents'}
        with mock.patch.dict(os.environ, env):
            result = mcp_server.handle_call(self.app, '', f'Bearer {token}', '10.0.0.9', 'q1', {})
            listed = mcp_server.permission_for_listing(self.app, '', f'Bearer {token}', '10.0.0.9')
        self.assertFalse(result.get('isError'), result)
        self.assertEqual(listed.name, 'jwt:alice')
        runs = self.client.get('/api/v1/queries/q1/history', headers=self.admin_headers).get_json()['items']
        self.assertEqual(runs[0]['key_name'], 'jwt:alice')


class FixedToolsTests(McpTestCase):
    """list_tables/execute_sql: the two ad-hoc tools gated by a key's ``connections`` grant rather than any
    saved query."""

    def test_a_query_only_key_sees_neither_fixed_tool(self):
        key = self.create_scoped_key(connections=[], queries=['*'])
        permission = apikeys.authenticate(key)
        tool_names = {t['name'] for t in mcp_server.fixed_tools_for(permission)}
        self.assertEqual(tool_names, set())

    def test_a_connection_scoped_key_sees_the_fixed_tools(self):
        key = self.create_scoped_key(connections=['a'])
        permission = apikeys.authenticate(key)
        tool_names = {t['name'] for t in mcp_server.fixed_tools_for(permission)}
        self.assertEqual(tool_names, {'list_tables', 'describe_table', 'execute_sql'})

    def test_describe_table_returns_one_table_and_its_columns(self):
        result = mcp_server.describe_table_tool(apikeys.OPEN, {'connection_name': 'a', 'table': 't'})
        self.assertNotIn('isError', result)
        self.assertEqual(json.loads(result['content'][0]['text']), result['structuredContent'])
        self.assertEqual(result['structuredContent']['table']['name'], 't')
        self.assertEqual({c['name'] for c in result['structuredContent']['table']['columns']}, {'id', 'name'})

    def test_describe_table_requires_a_table(self):
        result = mcp_server.describe_table_tool(apikeys.OPEN, {'connection_name': 'a'})
        self.assertEqual(result['structuredContent']['code'], 'table_required')

    def test_describe_table_is_table_not_found_for_a_table_the_key_cannot_reach(self):
        permission = apikeys.authenticate(self.create_scoped_key(connections=['a'], allowed_tables=['other']))
        result = mcp_server.describe_table_tool(permission, {'connection_name': 'a', 'table': 't'})
        self.assertEqual(result['structuredContent']['code'], 'table_not_found')

    def test_list_tables_returns_the_table_and_its_columns(self):
        result = mcp_server.list_tables_tool(apikeys.OPEN, {'connection_name': 'a'})
        self.assertNotIn('isError', result)
        self.assertEqual(json.loads(result['content'][0]['text']), result['structuredContent'])
        table = next(t for t in result['structuredContent']['tables'] if t['name'] == 't')
        self.assertEqual({c['name'] for c in table['columns']}, {'id', 'name'})

    def test_list_tables_is_refused_for_a_connection_the_key_cannot_use(self):
        key = self.create_scoped_key(connections=[])
        permission = apikeys.authenticate(key)
        result = mcp_server.list_tables_tool(permission, {'connection_name': 'a'})
        self.assertTrue(result['isError'])
        self.assertIn('not permitted', result['content'][0]['text'])

    def test_list_tables_requires_connection_name(self):
        result = mcp_server.list_tables_tool(apikeys.OPEN, {})
        self.assertTrue(result['isError'])

    def test_execute_sql_returns_rows(self):
        result = mcp_server.execute_sql_tool(apikeys.OPEN, {'connection_name': 'a', 'sql': 'SELECT * FROM t'})
        self.assertEqual(json.loads(result['content'][0]['text']), result['structuredContent'])
        self.assertEqual(len(result['structuredContent']['rows']), 5)
        self.assertFalse(result['structuredContent']['truncated'])

    def test_execute_sql_binds_parameters(self):
        result = mcp_server.execute_sql_tool(apikeys.OPEN, {
            'connection_name': 'a', 'sql': 'SELECT * FROM t WHERE id = :id', 'params': {'id': 3}})
        self.assertEqual(result['structuredContent']['rows'], [{'id': 3, 'name': 'row3'}])

    def test_execute_sql_is_always_read_only_even_for_a_writes_allowed_key(self):
        key = self.create_scoped_key(connections=['a'], allow_writes=True)
        permission = apikeys.authenticate(key)
        result = mcp_server.execute_sql_tool(permission, {'connection_name': 'a', 'sql': "DELETE FROM t"})
        self.assertTrue(result['isError'])

    def test_execute_sql_is_refused_for_a_connection_the_key_cannot_use(self):
        key = self.create_scoped_key(connections=[])
        permission = apikeys.authenticate(key)
        result = mcp_server.execute_sql_tool(permission, {'connection_name': 'a', 'sql': 'SELECT * FROM t'})
        self.assertTrue(result['isError'])

    def test_execute_sql_honours_a_key_s_allowed_tables(self):
        conn = store.get_connection('a')
        raw = sqlite3.connect(conn['database'])
        raw.execute('CREATE TABLE other (id INTEGER)')
        raw.commit()
        raw.close()
        key = self.create_scoped_key(connections=['a'], allowed_tables=['t'])
        permission = apikeys.authenticate(key)
        allowed = mcp_server.execute_sql_tool(permission, {'connection_name': 'a', 'sql': 'SELECT * FROM t'})
        self.assertNotIn('isError', allowed)
        refused = mcp_server.execute_sql_tool(permission, {'connection_name': 'a', 'sql': 'SELECT * FROM other'})
        self.assertTrue(refused['isError'])

    def test_list_tables_shows_a_table_restricted_key_only_its_tables(self):
        conn = store.get_connection('a')
        raw = sqlite3.connect(conn['database'])
        raw.execute('CREATE TABLE other (id INTEGER)')
        raw.commit()
        raw.close()
        permission = apikeys.authenticate(self.create_scoped_key(connections=['a'], allowed_tables=['t']))
        result = mcp_server.list_tables_tool(permission, {'connection_name': 'a'})
        self.assertEqual([t['name'] for t in result['structuredContent']['tables']], ['t'])

    def test_execute_sql_requires_sql(self):
        result = mcp_server.execute_sql_tool(apikeys.OPEN, {'connection_name': 'a'})
        self.assertTrue(result['isError'])

    def test_execute_sql_result_is_capped_to_mcp_max_rows_and_marked_truncated(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_MCP_MAX_ROWS': '2'}):
            result = mcp_server.execute_sql_tool(apikeys.OPEN, {'connection_name': 'a', 'sql': 'SELECT * FROM t'})
        self.assertEqual(len(result['structuredContent']['rows']), 2)
        self.assertTrue(result['structuredContent']['truncated'])

    def test_a_capped_result_carries_an_agent_facing_note(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_MCP_MAX_ROWS': '2'}):
            result = mcp_server.execute_sql_tool(apikeys.OPEN, {'connection_name': 'a', 'sql': 'SELECT * FROM t'})
        self.assertIn('note', result['structuredContent'])
        self.assertIn('aggregate', result['structuredContent']['note'])
        # the note is also a separate text block, so the first block stays parseable JSON
        self.assertEqual(json.loads(result['content'][0]['text']), result['structuredContent'])
        self.assertEqual(result['content'][1]['text'], result['structuredContent']['note'])

    def test_an_uncapped_result_has_no_note(self):
        result = mcp_server.execute_sql_tool(apikeys.OPEN,
                                             {'connection_name': 'a', 'sql': 'SELECT * FROM t WHERE id = 1'})
        self.assertFalse(result['structuredContent']['truncated'])
        self.assertNotIn('note', result['structuredContent'])
        self.assertEqual(len(result['content']), 1)

    def test_dispatch_routes_fixed_tools_and_falls_back_to_saved_queries(self):
        self.save('q1')
        tables = mcp_server.dispatch_tool_call(self.app, apikeys.OPEN, 'list_tables', {'connection_name': 'a'})
        self.assertNotIn('isError', tables)
        rows = mcp_server.dispatch_tool_call(self.app, apikeys.OPEN, 'execute_sql',
                                             {'connection_name': 'a', 'sql': 'SELECT * FROM t'})
        self.assertNotIn('isError', rows)
        saved = mcp_server.dispatch_tool_call(self.app, apikeys.OPEN, 'q1', {})
        self.assertNotIn('isError', saved)


@unittest.skipUnless(HAVE_MCP_SDK, 'queryapigate[mcp] not installed')
class EndToEndMcpTests(McpTestCase):
    """A real MCP client talking to a real running mcp_server.run() instance over Streamable HTTP - proves
    the actual SDK wiring (session management, header propagation, JSON-RPC framing) works, not just that
    list_tools_for()/call_tool_for() are individually correct in isolation."""

    def start_server(self):
        port = config.mcp_port() + 1000  # avoid colliding with a real dev server that might be running
        thread = threading.Thread(target=mcp_server.run, args=(self.app, '127.0.0.1', port), daemon=True)
        thread.start()
        time.sleep(1.0)
        return port

    def test_a_real_client_can_list_and_call_a_tool(self):
        self.save('q1')
        self.save('by_id', sql='SELECT * FROM t WHERE id = :id')
        port = self.start_server()

        import asyncio

        from mcp import ClientSession
        from mcp.client.streamable_http import streamablehttp_client

        async def talk():
            url = f'http://127.0.0.1:{port}/mcp'
            async with streamablehttp_client(url, headers={'X-API-Key': 'admin-key'}) as (read, write, _):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    tools = await session.list_tools()
                    names = [t.name for t in tools.tools]
                    result = await session.call_tool('q1', {})
                    # no rows: the SDK checks structuredContent against the outputSchema, which wants a list
                    empty = await session.call_tool('by_id', {'id': '99'})
                    return names, result, empty

        names, result, empty = asyncio.run(talk())
        self.assertFalse(empty.isError, empty.content)
        self.assertEqual(empty.structuredContent, {'rows': [], 'truncated': False})
        self.assertIn('q1', names)
        self.assertIn('list_tables', names)
        self.assertIn('execute_sql', names)
        self.assertFalse(result.isError)
        # structuredContent proves outputSchema round-trips through the real SDK's own validation/parsing,
        # not just this module's own plain-dict shape.
        self.assertEqual(len(result.structuredContent['rows']), 5)
        self.assertFalse(result.structuredContent['truncated'])
        self.assertEqual(json.loads(result.content[0].text), result.structuredContent)
        # This process's own /metrics shows the call - REST's can't, it runs in another process (BACKLOG #61).
        import urllib.request
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/metrics', timeout=5) as res:
            self.assertIn('method="MCP",endpoint="mcp.saved_query",status="200"', res.read().decode())
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=5) as res:
            self.assertEqual(json.loads(res.read())['status'], 'ok')


if __name__ == '__main__':
    unittest.main()
