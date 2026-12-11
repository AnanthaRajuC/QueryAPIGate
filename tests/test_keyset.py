"""Cursor (keyset) pagination (2026-12-01, keyset.py): a saved query declares the columns its rows are ordered by, and
each page answers with a cursor for the next - deep pages cost what the first does, and rows added between two calls
don't shift the next page. Before, `?page=` was the only paging: an OFFSET, slower the deeper it went."""
import datetime as dt
import decimal
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import create_app, dataplane, keyset
from queryapigate.errors import ApiError
from tests.helpers import create_key, save_query, secret_of, write_connections

ADMIN = {'X-API-Key': 'admin-key'}


class KeysetUnitTests(unittest.TestCase):
    def test_parse_and_normalize(self):
        self.assertEqual(keyset.parse(['created_at DESC', 'id', '"Mixed Case" asc']),
                         [('created_at', False, True), ('id', False, False), ('Mixed Case', True, False)])
        self.assertEqual(keyset.normalize(['created_at DESC', ' id ', '"a""b"']), ['created_at desc', 'id', '"a""b"'])
        for bad in ([], ['a', 'b', 'c', 'd', 'e'], 'id', [1], ['id; DROP TABLE t'], ['a b'], ['id', 'ID'],
                    ['id sideways'], ['x' * 129]):
            with self.assertRaises(ApiError, msg=bad):
                keyset.parse(bad)

    def test_wrap(self):
        keys = keyset.parse(['day desc', 'id'])
        sql, params = keyset.wrap('SELECT * FROM t -- note', keys, None, 'postgres')
        self.assertEqual(sql, 'SELECT * FROM (\nSELECT * FROM t -- note\n) qag_keyset\nORDER BY day DESC, id')
        self.assertEqual(params, {})
        sql, params = keyset.wrap('SELECT * FROM t', keys, ['2026-11-01', 7], 'postgres')
        self.assertIn('WHERE (day < :qag_after_0) OR (day = :qag_after_0 AND id > :qag_after_1)', sql)
        self.assertEqual(params, {'qag_after_0': '2026-11-01', 'qag_after_1': 7})
        quoted = keyset.parse(['"Created At"'])
        self.assertIn('ORDER BY `Created At`', keyset.wrap('SELECT 1', quoted, None, 'mysql')[0])
        self.assertIn('ORDER BY "Created At"', keyset.wrap('SELECT 1', quoted, None, 'trino')[0])

    def test_a_cursor_round_trips_its_values_and_is_held_to_its_query(self):
        keys = keyset.parse(['at', 'amount', 'day', 'id', ])
        check = keyset.fingerprint('orders', keys)
        values = [dt.datetime(2026, 11, 30, 10, 0, 1, 5), decimal.Decimal('12.50'), dt.date(2026, 11, 30), 9]
        token = keyset.encode(check, values)
        self.assertEqual(keyset.decode(token, check, 4), values)
        self.assertNotIn('=', token)
        for wrong in (keyset.fingerprint('other', keys), keyset.fingerprint('orders', keys[:3])):
            with self.assertRaises(ApiError) as caught:
                keyset.decode(token, wrong, 4)
            self.assertEqual(caught.exception.code, 'invalid_cursor')
        for garbage in ('', '!!!', 'eyJ9', keyset.encode(check, [None, 1, 2, 3]), keyset.encode(check, [1]),
                        'x' * 9000):
            with self.assertRaises(ApiError, msg=garbage):
                keyset.decode(garbage, check, 4)

    def test_no_cursor_for_a_masked_or_missing_key_or_a_null(self):
        keys = keyset.parse(['id'])
        check = keyset.fingerprint('q', keys)
        self.assertIsNotNone(keyset.next_cursor(keys, check, ['ID', 'name'], [(1, 'a')], set()))  # H2's upper case
        self.assertIsNone(keyset.next_cursor(keys, check, ['id'], [(1,)], {'id'}))
        self.assertIsNone(keyset.next_cursor(keys, check, ['other'], [(1,)], set()))
        self.assertIsNone(keyset.next_cursor(keys, check, ['id'], [(None,)], set()))
        self.assertIsNone(keyset.next_cursor(keys, check, ['id'], [], set()))


class KeysetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(self.path)
        conn.execute('CREATE TABLE events (id INTEGER PRIMARY KEY, day TEXT NOT NULL, email TEXT)')
        conn.executemany('INSERT INTO events VALUES (?, ?, ?)',
                         [(i, f'2026-11-{(i % 5) + 1:02d}', f'u{i}@example.com') for i in range(1, 26)])
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        write_connections({'a': {'db': 'sqlite', 'database': self.path, 'active': True}})
        self.client = create_app().test_client()
        res = save_query(self.client, {'filename': 'feed', 'sql_query': 'SELECT id, day, email FROM events',
                                       'connection_name': 'a', 'description': 'Events', 'keyset': ['day desc', 'id']},
                         headers=ADMIN)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))

    def walk(self, url, headers=ADMIN):
        seen, pages = [], 0
        while url:
            res = self.client.get(url, headers=headers)
            self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
            seen += [row['id'] for row in res.get_json()]
            pages += 1
            cursor = res.headers.get('X-Next-Cursor')
            if cursor:
                self.assertEqual(res.headers['X-Has-More'], 'true')
                links = [link for link in res.headers.getlist('Link') if link.endswith('rel="next"')]
                self.assertEqual(len(links), 1)
                url = links[0][1:links[0].index('>')]
                self.assertIn(f'cursor={cursor}', url)
            else:
                url = None
        return seen, pages

    def expected(self):
        return sorted(range(1, 26), key=lambda i: (-(i % 5), i))

    def test_every_row_once_in_keyset_order(self):
        seen, pages = self.walk('/q/feed?page_size=10')
        self.assertEqual((seen, pages), (self.expected(), 3))
        self.assertEqual(self.walk('/w/default/q/feed?page_size=7')[0], self.expected())  # links keep the prefix

    def test_a_row_added_between_pages_does_not_shift_the_next(self):
        first = self.client.get('/q/feed?page_size=10', headers=ADMIN)
        conn = sqlite3.connect(self.path)
        conn.execute("INSERT INTO events VALUES (100, '2026-11-09', 'new@example.com')")  # sorts before every row
        conn.commit()
        conn.close()
        second = self.client.get(f"/q/feed?page_size=10&cursor={first.headers['X-Next-Cursor']}", headers=ADMIN)
        self.assertEqual([r['id'] for r in second.get_json()], self.expected()[10:20])
        # the offset page shifts by the row added before it - what a cursor avoids
        self.assertEqual([r['id'] for r in self.client.get('/q/feed?page_size=10&page=2', headers=ADMIN).get_json()],
                         self.expected()[9:19])

    def test_cursor_with_page_or_from_another_query_is_400(self):
        cursor = self.client.get('/q/feed?page_size=10', headers=ADMIN).headers['X-Next-Cursor']
        res = self.client.get(f'/q/feed?cursor={cursor}&page=2', headers=ADMIN)
        self.assertEqual((res.status_code, res.get_json()['code']), (400, 'invalid_paging'))
        save_query(self.client, {'filename': 'feed2', 'sql_query': 'SELECT id, day, email FROM events',
                                 'connection_name': 'a', 'description': 'Events', 'keyset': ['day desc', 'id']},
                   headers=ADMIN)
        res = self.client.get(f'/q/feed2?cursor={cursor}', headers=ADMIN)
        self.assertEqual((res.status_code, res.get_json()['code']), (400, 'invalid_cursor'))

    def test_no_parameter_takes_a_cursors_value_name(self):
        # qag_after_<i> holds a cursor's values: a parameter of that name would take a forged cursor's value past its
        # own rules (review of 2026-12-11) - refused when saved, and refused to page one saved before
        for declared in ({'qag_after_1': {'type': 'integer', 'enum': [1]}}, {}):
            with self.subTest(declared=declared):
                res = save_query(self.client, {'filename': 'p',
                                               'sql_query': 'SELECT id FROM events WHERE id = :qag_after_1',
                                               'connection_name': 'a', 'description': 'd', 'keyset': ['id'],
                                               'query_parameters': declared}, headers=ADMIN)
                self.assertEqual((res.status_code, res.get_json()['code']), (400, 'invalid_body'))
                self.assertIn('qag_after_1', res.get_json()['error'])
        from queryapigate import engine
        with self.client.application.app_context(), self.assertRaises(ApiError) as refused:
            engine.execute_sql('SELECT id FROM events WHERE id = :qag_after_0', 'a', 10, 0, params={'qag_after_0': 1},
                               keyset=(keyset.parse(['id']), [1]))
        self.assertIn("the cursor's values take", refused.exception.message)

    def test_a_cursor_is_never_a_parameter(self):
        res = save_query(self.client, {'filename': 'p', 'sql_query': 'SELECT id FROM events WHERE id > :cursor',
                                       'connection_name': 'a', 'description': 'd', 'keyset': ['id'],
                                       'query_parameters': {'cursor': 'integer'}}, headers=ADMIN)
        self.assertEqual(res.status_code, 400)
        self.assertIn('cursor', res.get_json()['error'])

    def test_refused_for_a_column_the_result_does_not_have_or_a_write(self):
        res = save_query(self.client, {'filename': 'x', 'sql_query': 'SELECT id FROM events', 'connection_name': 'a',
                                       'description': 'd', 'keyset': ['day']}, headers=ADMIN)
        self.assertEqual(res.status_code, 400)
        self.assertIn("'day' is not one of the query's result columns", res.get_json()['error'])
        res = save_query(self.client, {'filename': 'w', 'sql_query': "DELETE FROM events WHERE day = '1'",
                                       'connection_name': 'a', 'description': 'd', 'keyset': ['id']}, headers=ADMIN)
        self.assertEqual(res.status_code, 400)

    def test_a_masked_key_gives_no_cursor_and_takes_none(self):
        # a cursor is a WHERE on its values: on a masked column, it would find out what masking hides
        res = save_query(self.client, {'filename': 'by_email', 'sql_query': 'SELECT id, email FROM events',
                                       'connection_name': 'a', 'description': 'd', 'keyset': ['email']}, headers=ADMIN)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        plain = self.client.get('/q/by_email?page_size=5', headers=ADMIN)
        cursor = plain.headers['X-Next-Cursor']
        masked = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='m', connections=['a'],
                                                    mask=[{'column': 'events.email', 'action': 'mask'}]))}
        res = self.client.get('/q/by_email?page_size=5', headers=masked)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertNotIn('X-Next-Cursor', res.headers)
        self.assertEqual(res.headers['X-Has-More'], 'true')  # ?page= still pages it
        res = self.client.get(f'/q/by_email?page_size=5&cursor={cursor}', headers=masked)
        self.assertEqual((res.status_code, res.get_json()['code']), (400, 'cursor_unavailable'))

    def test_cached_pages_keep_their_cursor(self):
        save_query(self.client, {'filename': 'feed', 'sql_query': 'SELECT id, day, email FROM events',
                                 'connection_name': 'a', 'description': 'Events', 'keyset': ['day desc', 'id'],
                                 'cache_ttl': 60}, headers=ADMIN)
        first = self.client.get('/q/feed?page_size=10', headers=ADMIN)
        hit = self.client.get('/q/feed?page_size=10', headers=ADMIN)
        self.assertEqual((first.headers['X-Cache'], hit.headers['X-Cache']), ('MISS', 'HIT'))
        self.assertEqual(hit.headers['X-Next-Cursor'], first.headers['X-Next-Cursor'])
        second = self.client.get(f"/q/feed?page_size=10&cursor={first.headers['X-Next-Cursor']}", headers=ADMIN)
        self.assertEqual((second.headers['X-Cache'], [r['id'] for r in second.get_json()]),
                         ('MISS', self.expected()[10:20]))

    def test_a_cached_page_s_link_is_the_caller_s_own(self):
        """A hit writes its Link from its own URL: the one stored held the first caller's arguments - a ?timeout
        that made every later caller following rel=next time out (graduation review, 2026-12-04)."""
        save_query(self.client, {'filename': 'feed', 'sql_query': 'SELECT id, day, email FROM events',
                                 'connection_name': 'a', 'description': 'Events', 'keyset': ['day desc', 'id'],
                                 'cache_ttl': 60}, headers=ADMIN)
        first = self.client.get('/q/feed?page_size=10&timeout=0.5', headers=ADMIN)
        hit = self.client.get('/q/feed?page_size=10', headers=ADMIN)
        self.assertEqual((first.headers['X-Cache'], hit.headers['X-Cache']), ('MISS', 'HIT'))
        cursor = first.headers['X-Next-Cursor']
        self.assertIn('timeout=0.5', first.headers['Link'])
        self.assertEqual(hit.headers['Link'], f'</q/feed?page_size=10&cursor={cursor}>; rel="next"')
        self.assertEqual(len(hit.headers.getlist('Link')), 1)

    def test_a_cached_answer_replays_only_its_own_headers(self):
        """An entry is stored, and replayed, with its page's headers alone: one planted in Redis can't add a cookie
        or a weaker policy to a response (graduation review, 2026-12-04)."""
        save_query(self.client, {'filename': 'feed', 'sql_query': 'SELECT id, day, email FROM events',
                                 'connection_name': 'a', 'description': 'Events', 'cache_ttl': 60}, headers=ADMIN)
        self.client.get('/q/feed?page_size=10', headers=ADMIN)
        store = self.client.application.extensions['queryapigate_cache']
        (key, entry), = store._entries.items()
        self.assertEqual(sorted(name for name, _ in entry[2]), ['X-Has-More', 'X-Page', 'X-Page-Size', 'X-Row-Count'])
        planted = [*entry[2], ('Set-Cookie', 'session=planted'), ('Content-Security-Policy', 'none')]
        store._entries[key] = (entry[0], entry[1], planted, *entry[3:])
        hit = self.client.get('/q/feed?page_size=10', headers=ADMIN)
        self.assertEqual(hit.headers['X-Cache'], 'HIT')
        self.assertNotIn('Set-Cookie', hit.headers)
        self.assertNotEqual(hit.headers.get('Content-Security-Policy'), 'none')

    def test_an_agent_pages_with_the_cursor_over_mcp(self):
        from queryapigate import apikeys, mcp_server
        app = self.client.application
        tool = next(t for t in mcp_server.list_tools_for(apikeys.OPEN) if t['name'] == 'feed')
        self.assertIn('cursor', tool['inputSchema']['properties'])
        self.assertIn('next_cursor', tool['outputSchema']['properties'])
        seen, arguments = [], {'page_size': 10}
        for _ in range(5):
            with app.app_context():
                result = mcp_server.call_tool_for(app, apikeys.OPEN, 'feed', dict(arguments))
            self.assertFalse(result.get('isError'), result)
            structured = result['structuredContent']
            seen += [row['id'] for row in structured['rows']]
            if 'next_cursor' not in structured:
                self.assertFalse(structured['truncated'])
                break
            self.assertIn('cursor set to next_cursor', structured['note'])
            arguments = {'page_size': 10, 'cursor': structured['next_cursor']}
        self.assertEqual(seen, self.expected())
        # a query without a keyset has no cursor argument
        save_query(self.client, {'filename': 'plain', 'sql_query': 'SELECT id FROM events', 'connection_name': 'a',
                                 'description': 'd'}, headers=ADMIN)
        plain = next(t for t in mcp_server.list_tools_for(apikeys.OPEN) if t['name'] == 'plain')
        self.assertNotIn('cursor', plain['inputSchema']['properties'])

    def test_documented(self):
        spec = self.client.get('/openapi.json', headers=ADMIN).get_json()
        operation = spec['paths']['/q/feed']['get']
        self.assertIn('cursor', [p['name'] for p in operation['parameters']])
        self.assertIn('X-Next-Cursor', operation['responses']['200']['headers'])
        detail = self.client.get('/api/v1/queries/feed', headers=ADMIN).get_json()
        self.assertEqual(detail['versions'][-1]['keyset'], ['day desc', 'id'])

    def test_the_data_plane_s_part_of_a_plan(self):
        # dataplane._keyset_plan(): ints and text only (its cursor values bound and written as Python does them),
        # never for a caller with masking - the data plane's own tests check it serves them as Python does
        from queryapigate import resultcolumns
        prepared = {'sql': 'SELECT id, day, email FROM events', 'mask_plan': None}
        described = {'columns': [{'name': 'id', 'kind': 'integer'}, {'name': 'day', 'kind': 'date'},
                                 {'name': 'email', 'kind': 'string'}]}
        with mock.patch.object(resultcolumns, 'load', return_value=described):
            plan = dataplane._keyset_plan('feed', 1, {'keyset': ['email', 'id desc']}, prepared, 'postgres')
            self.assertEqual(plan['check'], keyset.fingerprint('feed', keyset.parse(['email', 'id desc'])))
            self.assertEqual(plan['columns'], [{'name': 'email', 'quoted': False}, {'name': 'id', 'quoted': False}])
            self.assertIn({'param': 'qag_after_1'}, plan['after']['segments'])
            self.assertIsNone(dataplane._keyset_plan('feed', 1, {'keyset': ['day desc', 'id']}, prepared, 'postgres'))
            self.assertIsNone(dataplane._keyset_plan('feed', 1, {'keyset': ['id']}, {**prepared, 'mask_plan': object()},
                                                     'postgres'))
        with mock.patch.object(resultcolumns, 'load', return_value=None):
            self.assertIsNone(dataplane._keyset_plan('feed', 1, {'keyset': ['id']}, prepared, 'postgres'))


if __name__ == '__main__':
    unittest.main()
