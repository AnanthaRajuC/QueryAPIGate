"""Importing a collection bundle over the API (2026-12-02, POST /api/v1/collections/import) - what only `queryapigate
collection import` could do before, so the Console's API Repository can import one too. The same bundle.import_bundle()
does the work: the bundle is checked whole, then every query is written or none. A dry run answers what would happen
to each query, conflicts included, without refusing; filing new queries in a collection keys are granted takes
access.write, as moving a query in does."""
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import admins, create_app, history
from tests.helpers import create_key, secret_of, write_connections

ADMIN = {'X-API-Key': 'admin-key'}


def bundle(collection, *names, connection='hr'):
    return {'format': 'queryapigate-collection', 'format_version': 2, 'collection': collection,
            'queries': [{'name': name, 'sql': 'SELECT n FROM numbers', 'description': f'About {name}',
                         'connection_name': connection} for name in names]}


class CollectionImportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        data = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(data)
        conn.execute('CREATE TABLE numbers (n INTEGER)')
        conn.execute('INSERT INTO numbers VALUES (7)')
        conn.commit()
        conn.close()
        write_connections({'hr': {'db': 'sqlite', 'database': data, 'active': True}})
        self.client = create_app().test_client()
        for name, collection in (('existing', 'partner'), ('loose', None)):
            body = {'name': name, 'sql': 'SELECT 1 AS x', 'connection_name': 'hr', 'description': 'd',
                    'publish': True, **({'collection': collection} if collection else {})}
            self.assertEqual(self.client.post('/api/v1/queries', headers=ADMIN, json=body).status_code, 201)
        self.partner = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='partner-key',
                                                          connections=[], collections=['partner']))}
        admins.create_admin('dev', 'developer')
        admins.create_admin('reader', 'auditor')
        self.dev = {'X-API-Key': admins.issue_token('dev')[1]}
        self.reader = {'X-API-Key': admins.issue_token('reader')[1]}
        self.addCleanup(history.flush)  # the runs' history, written before the home goes

    def post(self, body, headers=ADMIN):
        return self.client.post('/api/v1/collections/import', headers=headers, json=body)

    def names(self):
        return {q['name'] for q in self.client.get('/api/v1/queries', headers=ADMIN).get_json()['items']}

    def test_a_dry_run_says_what_happens_to_each_query_and_writes_nothing(self):
        res = self.post({'bundle': bundle('reports', 'daily', 'weekly', connection='nowhere'), 'dry_run': True})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        body = res.get_json()
        self.assertEqual((body['collection'], body['on_conflict'], body['dry_run']), ('reports', 'fail', True))
        self.assertEqual([(q['name'], q['outcome'], q['connection_missing']) for q in body['queries']],
                         [('daily', 'created', True), ('weekly', 'created', True)])
        self.assertEqual(body['queries'][0]['description'], 'About daily')
        self.assertEqual(body['missing_connections'], ['nowhere'])
        self.assertEqual(body['gaining_access'], {'keys': [], 'roles': []})
        self.assertEqual(self.names(), {'existing', 'loose'})

    def test_it_imports_every_query_and_audits_it_as_the_caller(self):
        res = self.post({'bundle': bundle('reports', 'daily', 'weekly')})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertFalse(res.get_json()['dry_run'])
        self.assertEqual(self.names(), {'existing', 'loose', 'daily', 'weekly'})
        self.assertEqual(self.client.get('/api/v1/queries/daily', headers=ADMIN).get_json()['collection'], 'reports')
        self.assertEqual(self.client.get('/q/daily', headers=ADMIN).get_json(), [{'n': 7}])  # published, runs
        audit = self.client.get('/api/v1/audit', headers=ADMIN).get_json()['items']
        summary = next(e for e in audit if e['action'] == 'import_collection')
        self.assertEqual((summary['target'], summary['actor']), ('reports', 'admin'))
        self.assertEqual(summary['changes']['created'], 2)
        saved = [e for e in audit if e['action'] == 'save_query' and e['target'] in ('daily', 'weekly')]
        self.assertEqual({(e['actor'], e['changes']['source']) for e in saved}, {('admin', 'import')})

    def test_a_conflict_is_reported_by_a_dry_run_and_refused_by_an_import(self):
        payload = {'bundle': bundle('partner', 'existing', 'fresh')}
        preview = self.post({**payload, 'dry_run': True}).get_json()
        self.assertEqual([(q['name'], q['outcome'], q['current_collection']) for q in preview['queries']],
                         [('existing', 'conflict', 'partner'), ('fresh', 'created', None)])
        res = self.post(payload)
        self.assertEqual((res.status_code, res.get_json()['code']), (409, 'query_exists'))
        self.assertNotIn('fresh', self.names())  # all or nothing

    def test_the_choices_for_a_query_that_exists(self):
        skip = self.post({'bundle': bundle('partner', 'existing', 'fresh'), 'on_conflict': 'skip'}).get_json()
        self.assertEqual([q['outcome'] for q in skip['queries']], ['skipped', 'created'])
        versions = self.client.get('/api/v1/queries/existing', headers=ADMIN).get_json()['versions']
        self.assertEqual(len(versions), 1)  # left as it was
        res = self.post({'bundle': bundle('partner', 'existing'), 'on_conflict': 'new-version'})
        self.assertEqual([q['outcome'] for q in res.get_json()['queries']], ['new_version'])
        self.assertEqual(len(self.client.get('/api/v1/queries/existing', headers=ADMIN).get_json()['versions']), 2)
        # never a new version over a query filed in another collection: that would change who reaches it
        moved = self.post({'bundle': bundle('elsewhere', 'existing'), 'on_conflict': 'new-version', 'dry_run': True})
        self.assertEqual(moved.get_json()['queries'][0]['outcome'], 'conflict')

    def test_another_collection_than_the_bundles(self):
        res = self.post({'bundle': bundle('reports', 'daily'), 'collection': 'archive'})
        self.assertEqual(res.get_json()['collection'], 'archive')
        self.assertEqual(self.client.get('/api/v1/queries/daily', headers=ADMIN).get_json()['collection'], 'archive')

    def test_new_reach_for_a_key_takes_access_write(self):
        payload = {'bundle': bundle('partner', 'payroll')}
        preview = self.post({**payload, 'dry_run': True}, headers=self.dev).get_json()
        self.assertEqual(preview['gaining_access'], {'keys': ['partner-key'], 'roles': []})
        res = self.post(payload, headers=self.dev)
        body = res.get_json()
        self.assertEqual((res.status_code, body['code'], body['capability']), (403, 'role_forbidden', 'access.write'))
        self.assertNotIn('payroll', self.names())
        self.assertEqual(self.client.get('/q/payroll', headers=self.partner).status_code, 404)
        # a developer's own collection, which no key holds, is theirs to import into
        self.assertEqual(self.post({'bundle': bundle('drafts', 'payroll')}, headers=self.dev).status_code, 200)
        # and an owner may give the key the new query
        self.assertEqual(self.post({'bundle': bundle('partner', 'payroll2')}).status_code, 200)
        self.assertEqual(self.client.get('/q/payroll2', headers=self.partner).status_code, 200)

    def test_a_new_version_filing_a_loose_query_in_a_granted_collection_is_new_reach(self):
        res = self.post({'bundle': bundle('partner', 'loose'), 'on_conflict': 'new-version', 'dry_run': True},
                        headers=self.dev)
        self.assertEqual(res.get_json()['gaining_access']['keys'], ['partner-key'])

    def test_who_may_import(self):
        res = self.post({'bundle': bundle('reports', 'daily')}, headers=self.reader)
        self.assertEqual((res.status_code, res.get_json()['code']), (403, 'role_forbidden'))

    def test_a_bad_request_says_what_is_wrong(self):
        for label, body, status, code in (
                ('no bundle', {}, 400, 'invalid_body'),
                ('not a bundle', {'bundle': {'queries': []}}, 400, 'invalid_bundle'),
                ('no queries', {'bundle': {**bundle('reports'), 'queries': []}}, 400, 'invalid_bundle'),
                ('a bad query', {'bundle': {**bundle('reports'), 'queries': [{'name': 'x', 'sql': ''}]}}, 400, None),
                ('an unknown field', {'bundle': bundle('reports', 'a'), 'force': True}, 400, 'unknown_field'),
                ('dry_run not a boolean', {'bundle': bundle('reports', 'a'), 'dry_run': 'yes'}, 400, 'invalid_body'),
                ('a bad policy', {'bundle': bundle('reports', 'a'), 'on_conflict': 'overwrite'}, 400, 'invalid_body'),
                ('a bad collection', {'bundle': bundle('reports', 'a'), 'collection': 'Bad Name'}, 400, None)):
            with self.subTest(label):
                res = self.post(body)
                self.assertEqual(res.status_code, status, res.get_data(as_text=True))
                if code:
                    self.assertEqual(res.get_json()['code'], code)
        self.assertEqual(self.names(), {'existing', 'loose'})


if __name__ == '__main__':
    unittest.main()
