"""A saved query on its way out (2026-12-01, lifecycle.py): `deprecated`, `sunset` and `successor`, said where clients
and code generators look - RFC 9745's Deprecation and RFC 8594's Sunset headers, a successor Link, `deprecated: true`
in /openapi.json - and from its sunset a 410. Before, a query was retired by deleting it, and its callers found out from
a 404."""
import datetime as dt
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import apikeys, configcode, create_app, dataplane, lifecycle, mcp_server
from queryapigate.errors import ApiError
from tests.helpers import save_query, write_connections

ADMIN = {'X-API-Key': 'admin-key'}
FUTURE = (dt.date.today() + dt.timedelta(days=90)).isoformat()


class LifecycleUnitTests(unittest.TestCase):
    def test_validate(self):
        today = dt.date(2026, 12, 1)
        self.assertEqual(lifecycle.validate({}, today), {})
        self.assertEqual(lifecycle.validate({'deprecated': True}, today), {'deprecated': '2026-12-01'})
        self.assertEqual(lifecycle.validate({'deprecated': False}, today), {})
        self.assertEqual(lifecycle.validate({'sunset': '2027-03-01'}, today),
                         {'deprecated': '2026-12-01', 'sunset': '2027-03-01'})  # a sunset implies deprecated
        self.assertEqual(lifecycle.validate({'sunset': '2026-11-01'}, today),  # already past: deprecated then too
                         {'deprecated': '2026-11-01', 'sunset': '2026-11-01'})
        self.assertEqual(lifecycle.validate({'deprecated': '2026-11-15', 'successor': 'films_v2'}, today),
                         {'deprecated': '2026-11-15', 'successor': 'films_v2'})
        for bad in ({'deprecated': '2026-13-01'}, {'deprecated': 'soon'}, {'sunset': 3},
                    {'deprecated': '2026-12-10', 'sunset': '2026-12-09'}, {'successor': 'films_v2'},
                    {'deprecated': True, 'successor': 'not a name!'}, {'deprecated': True, 'successor': ''}):
            with self.assertRaises(ApiError, msg=bad):
                lifecycle.validate(bad, today)

    def test_headers(self):
        info = {'deprecated': '2026-11-01', 'sunset': '2027-01-01', 'successor': 'films v2'}
        self.assertEqual(lifecycle.headers(info, '/w/sales'), [
            ('Deprecation', '@1793491200'), ('Sunset', 'Fri, 01 Jan 2027 00:00:00 GMT'),
            ('Link', '</w/sales/q/films%20v2>; rel="successor-version"')])
        self.assertEqual(lifecycle.headers({'deprecated': '2026-11-01', 'successor': 'https://docs.example/v2'}),
                         [('Deprecation', '@1793491200'),
                          ('Link', '<https://docs.example/v2>; rel="successor-version"')])

    def test_retired_from_midnight_utc(self):
        info = {'deprecated': '2026-11-01', 'sunset': '2026-12-01'}
        utc = dt.timezone.utc
        self.assertFalse(lifecycle.retired(info, dt.datetime(2026, 11, 30, 23, 59, 59, tzinfo=utc)))
        self.assertTrue(lifecycle.retired(info, dt.datetime(2026, 12, 1, tzinfo=utc)))
        self.assertFalse(lifecycle.retired({'deprecated': '2026-11-01'}))
        self.assertFalse(lifecycle.retired(None))


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        path = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(path)
        conn.execute('CREATE TABLE films (id INTEGER PRIMARY KEY, title TEXT)')
        conn.execute("INSERT INTO films VALUES (1, 'Alpha')")
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        write_connections({'a': {'db': 'sqlite', 'database': path, 'active': True}})
        self.app = create_app()
        self.client = self.app.test_client()
        for name in ('films', 'films_v2'):
            self.assertEqual(save_query(self.client, {'filename': name, 'sql_query': 'SELECT * FROM films',
                                                      'connection_name': 'a', 'description': f'All {name}'},
                                        headers=ADMIN).status_code, 201)

    def deprecate(self, **fields):
        res = self.client.patch('/api/v1/queries/films/versions/1', json=fields, headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        return res.get_json()

    def test_a_deprecated_query_says_so_in_every_answer(self):
        self.assertNotIn('Deprecation', self.client.get('/q/films', headers=ADMIN).headers)
        self.deprecate(deprecated='2026-11-01', sunset=FUTURE, successor='films_v2')
        res = self.client.get('/q/films', headers=ADMIN)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.headers['Deprecation'], '@1793491200')
        self.assertTrue(res.headers['Sunset'].endswith('00:00:00 GMT'))
        self.assertEqual(res.headers.getlist('Link'), ['</q/films_v2>; rel="successor-version"'])
        self.assertEqual(res.get_json(), [{'id': 1, 'title': 'Alpha'}])  # still answering, unchanged
        # an error answer too, and the workspace prefix it was called under
        res = self.client.get('/w/default/q/films?page=0', headers=ADMIN)
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.headers.getlist('Link'), ['</w/default/q/films_v2>; rel="successor-version"'])
        self.assertNotIn('Deprecation', self.client.get('/q/films_v2', headers=ADMIN).headers)

    def test_from_its_sunset_a_410_naming_the_successor(self):
        self.deprecate(sunset=dt.date.today().isoformat(), successor='films_v2')
        res = self.client.get('/q/films', headers=ADMIN)
        self.assertEqual(res.status_code, 410)
        self.assertEqual(res.get_json()['code'], 'query_sunset')
        self.assertIn('use films_v2 instead', res.get_json()['error'])
        self.assertIn('Sunset', res.headers)
        # gone from what generates clients and lists tools; /catalog says why
        spec = self.client.get('/openapi.json', headers=ADMIN).get_json()
        self.assertNotIn('/q/films', spec['paths'])
        self.assertIn('/q/films_v2', spec['paths'])
        tools = [t['name'] for t in mcp_server.list_tools_for(apikeys.OPEN)]
        self.assertNotIn('films', tools)
        catalog = {q['name']: q for q in self.client.get('/catalog', headers=ADMIN).get_json()['queries']}
        self.assertEqual(catalog['films']['successor'], 'films_v2')
        with self.app.app_context():
            result = mcp_server.call_tool_for(self.app, apikeys.OPEN, 'films', {})
        self.assertEqual((result['isError'], result['structuredContent']['code']), (True, 'query_sunset'))

    def test_marked_in_openapi_and_mcp(self):
        self.deprecate(deprecated=True, successor='films_v2')
        spec = self.client.get('/openapi.json', headers=ADMIN).get_json()
        for operation in spec['paths']['/q/films'].values():
            self.assertTrue(operation['deprecated'])
            self.assertIn('use films_v2 instead', operation['description'])
        self.assertNotIn('deprecated', spec['paths']['/q/films_v2']['get'])
        tool = next(t for t in mcp_server.list_tools_for(apikeys.OPEN) if t['name'] == 'films')
        self.assertTrue(tool['description'].startswith('Deprecated since'))

    def test_who_still_calls_it_is_in_its_detail(self):
        self.client.get('/q/films', headers=ADMIN)
        detail = self.deprecate(deprecated=True)
        self.assertEqual(detail['lifecycle']['callers'], ['admin'])
        self.assertEqual(detail['versions'][0]['deprecated'], dt.datetime.now(dt.timezone.utc).date().isoformat())
        self.assertIsNone(self.client.get('/api/v1/queries/films_v2', headers=ADMIN).get_json()['lifecycle'])

    def test_audited_kept_by_a_new_version_and_undone(self):
        before = self.client.get('/api/v1/queries/films', headers=ADMIN).headers['ETag']
        self.deprecate(deprecated='2026-11-01', successor='films_v2')
        self.assertNotEqual(self.client.get('/api/v1/queries/films', headers=ADMIN).headers['ETag'], before)
        entries = self.client.get('/api/v1/audit?action=set_query_lifecycle', headers=ADMIN).get_json()['items']
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]['changes']['successor'], {'from': None, 'to': 'films_v2'})
        res = self.client.post('/api/v1/queries/films/versions', headers=ADMIN, json={
            'sql': 'SELECT id FROM films', 'connection_name': 'a', 'description': 'Ids', 'publish': True})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        self.assertEqual(res.get_json()['versions'][-1]['deprecated'], '2026-11-01')  # kept: still on its way out
        res = self.client.patch('/api/v1/queries/films/versions/2', json={'deprecated': False}, headers=ADMIN)
        version = res.get_json()['versions'][-1]
        self.assertEqual((version['deprecated'], version['successor']), (None, None))
        self.assertNotIn('Deprecation', self.client.get('/q/films', headers=ADMIN).headers)

    def test_refused_when_it_does_not_make_sense(self):
        for fields in ({'successor': 'films_v2'}, {'sunset': 'tomorrow'}, {'deprecated': 'yes'}):
            res = self.client.patch('/api/v1/queries/films/versions/1', json=fields, headers=ADMIN)
            self.assertEqual(res.status_code, 400, fields)

    def test_in_configuration_as_code_and_off_the_data_plane(self):
        self.deprecate(deprecated='2026-11-01', sunset=FUTURE)
        document, _, _ = configcode.export()
        films = next(q for q in document['queries'] if q['name'] == 'films')
        self.assertEqual((films['deprecated'], films['sunset']), ('2026-11-01', FUTURE))
        self.assertIsNone(dataplane.build({}, None, 'films', 1, {'deprecated': '2026-11-01', 'connection_name': 'a',
                                                                  'sql_query': 'SELECT 1'}, 'a', None, False))


if __name__ == '__main__':
    unittest.main()
