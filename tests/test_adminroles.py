"""Admin roles (ADR 0003, adminroles.py): every /api/v1 operation needs a capability, each role holds a fixed set,
and the check is applied before any route runs - so each role reaches exactly what the table says."""
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import adminroles, admins, apikeys, create_app, store
from tests.helpers import create_key, save_query, secret_of, write_connections

ADMIN = {'X-API-Key': 'admin-key'}


def v1_operations(app):
    """The Management API's operations - not /api/v1/jobs, which is every caller's for their own jobs (jobs.py): an
    administrator's view of others' is checked in its routes (jobs.read, jobs.cancel)."""
    return {rule.endpoint for rule in app.url_map.iter_rules()
            if rule.rule.startswith('/api/v1/') and not rule.endpoint.startswith('jobs.')}


class TableTests(unittest.TestCase):
    def test_every_operation_has_a_capability(self):
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': home}):
            operations = v1_operations(create_app())
        self.assertEqual(operations - set(adminroles.OPERATIONS), set(),
                         'decide which capability each new /api/v1 operation needs, in adminroles.OPERATIONS')
        self.assertEqual(set(adminroles.OPERATIONS) - operations, set(), 'an entry for an operation that is gone')

    def test_the_table_is_consistent(self):
        self.assertLessEqual(set(adminroles.OPERATIONS.values()), set(adminroles.CAPABILITIES))
        self.assertEqual(set(adminroles.ROLES), set(adminroles.ROLE_NAMES))
        for role, capabilities in adminroles.ROLES.items():
            self.assertLessEqual(capabilities, set(adminroles.CAPABILITIES), role)
            self.assertIn('self', capabilities, role)
        self.assertEqual(adminroles.ROLES['owner'], set(adminroles.CAPABILITIES))

    def test_the_roles_nest_where_the_adr_says(self):
        roles = adminroles.ROLES
        self.assertLess(roles['admin'], roles['owner'])
        self.assertLess(roles['developer'], roles['admin'])
        self.assertNotIn('access.write', roles['auditor'])
        self.assertNotIn('queries.write', roles['auditor'])
        self.assertNotIn('connections.write', roles['developer'])
        self.assertNotIn('access.read', roles['developer'])


class RoleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        data = os.path.join(self.tmp.name, 'data.db')
        sqlite3.connect(data).close()
        write_connections({'lite': {'db': 'sqlite', 'database': data, 'active': True}})
        self.client = create_app().test_client()
        save_query(self.client, headers=ADMIN, body={'filename': 'one', 'description': 'd', 'connection_name': 'lite',
                                                     'sql_query': 'SELECT 1 AS n'})
        self.as_role = {}
        for role in adminroles.ROLE_NAMES:
            admins.create_admin(f'{role}-person', role)
            self.as_role[role] = {'X-API-Key': admins.issue_token(f'{role}-person')[1]}

    def status(self, role, method, path, **kwargs):
        res = self.client.open(path, method=method, headers=self.as_role[role], **kwargs)
        return res.status_code, (res.get_json() or {}).get('code') if res.status_code >= 400 else None

    def test_each_role_reaches_what_the_table_says(self):
        cases = [  # (method, path, body, capability)
            ('GET', '/api/v1/queries', None, 'queries.read'),
            ('POST', '/api/v1/queries/validate', {'sql': 'SELECT 1', 'connection_name': 'lite'}, 'queries.write'),
            ('GET', '/api/v1/connections', None, 'connections.read'),
            ('POST', '/api/v1/connections/test', {'db': 'sqlite', 'database': ':memory:'}, 'connections.write'),
            ('GET', '/api/v1/api-keys', None, 'access.read'),
            ('POST', '/api/v1/roles', {'name': 'r', 'connections': []}, 'access.write'),
            ('GET', '/api/v1/cache/entries', None, 'cache.read'),
            ('DELETE', '/api/v1/cache/entries', None, 'cache.write'),
            ('GET', '/api/v1/audit', None, 'observe'),
            ('GET', '/api/v1/settings', None, 'settings.read'),
            ('GET', '/api/v1/me', None, 'self'),
        ]
        for role in adminroles.ROLE_NAMES:
            for method, path, body, capability in cases:
                with self.subTest(role=role, path=path, method=method):
                    status, code = self.status(role, method, path, json=body)
                    if capability in adminroles.ROLES[role]:  # allowed: whatever the operation then says, not 403
                        self.assertNotEqual(status, 403, code)
                    else:
                        self.assertEqual((status, code), (403, 'role_forbidden'))

    def test_a_refusal_names_the_capability(self):
        res = self.client.post('/api/v1/roles',
                               headers=self.as_role['developer'], json={'connections': '*', 'name': 'r'})
        body = res.get_json()
        self.assertEqual((body['code'], body['capability'], body['role']), ('role_forbidden', 'access.write',
                                                                            'developer'))

    def test_who_am_i(self):
        me = self.client.get('/api/v1/me', headers=self.as_role['developer']).get_json()
        self.assertEqual((me['name'], me['role'], me['via'], me['data_access']),
                         ('developer-person', 'developer', 'token', True))
        self.assertEqual(me['capabilities'], sorted(adminroles.ROLES['developer']))
        me = self.client.get('/api/v1/me', headers=ADMIN).get_json()
        self.assertEqual((me['name'], me['role'], me['via']), ('admin', 'owner', 'break-glass'))

    def test_data_access_for_every_role_but_auditor(self):
        for role in adminroles.ROLE_NAMES:
            with self.subTest(role=role):
                adhoc = self.client.post('/execute_sql', headers=self.as_role[role],
                                         json={'sql': 'SELECT 2 AS n', 'connection_name': 'lite'})
                saved = self.client.get('/q/one', headers=self.as_role[role])
                if role in adminroles.DATA_ROLES:
                    self.assertEqual((adhoc.get_json(), saved.get_json()), ([{'n': 2}], [{'n': 1}]))
                else:
                    self.assertEqual(adhoc.status_code, 403)
                    self.assertEqual(saved.status_code, 403)

    def test_a_scoped_key_manages_nothing(self):
        key = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='app', connections=['lite']))}
        res = self.client.get('/api/v1/me', headers=key)
        self.assertEqual((res.status_code, res.get_json()['code']), (403, 'admin_only'))

    def test_an_open_server_is_an_owner(self):
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': home}):
            os.environ.pop('QUERYAPIGATE_API_KEY')
            me = create_app().test_client().get('/api/v1/me').get_json()
        self.assertEqual((me['name'], me['role'], me['via']), (None, 'owner', 'open'))



class CollectionAccessTests(unittest.TestCase):
    """Moving a query, or merging collections, decides who can call it - so when that gives an API key or role new
    reach it takes access.write, even for a developer who may otherwise organise queries."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        data = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(data)
        conn.execute('CREATE TABLE salaries (n INTEGER)')
        conn.execute('INSERT INTO salaries VALUES (1)')
        conn.commit()
        conn.close()
        write_connections({'hr': {'db': 'sqlite', 'database': data, 'active': True}})
        self.client = create_app().test_client()
        for name, sql, collection in (('report', 'SELECT 1 AS x', 'partner'),
                                      ('salaries', 'SELECT n FROM salaries', 'internal'),
                                      ('draft_ideas', 'SELECT 2 AS x', None)):
            body = {'name': name, 'sql': sql, 'connection_name': 'hr', 'description': 'd', 'publish': True}
            res = self.client.post('/api/v1/queries', headers=ADMIN,
                                   json={**body, **({'collection': collection} if collection else {})})
            self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        partner = secret_of(create_key(self.client, headers=ADMIN, name='partner-key', connections=[],
                                       collections=['partner']))
        self.partner = {'X-API-Key': partner}
        admins.create_admin('dev', 'developer')
        admins.create_admin('ops', 'admin')
        self.dev = {'X-API-Key': admins.issue_token('dev')[1]}
        self.ops = {'X-API-Key': admins.issue_token('ops')[1]}

    def move(self, headers, query, collection):
        return self.client.patch(f'/api/v1/queries/{query}', headers=headers, json={'collection': collection})

    def test_a_developer_cannot_move_a_query_to_a_partner(self):
        res = self.move(self.dev, 'salaries', 'partner')
        body = res.get_json()
        self.assertEqual((res.status_code, body['code'], body['capability']), (403, 'role_forbidden', 'access.write'))
        self.assertEqual(body['gaining'], {'keys': ['partner-key'], 'roles': []})
        self.assertIn("key 'partner-key'", body['error'])
        self.assertEqual(self.client.get('/q/salaries', headers=self.partner).status_code, 404)  # nothing changed

    def create(self, headers, name, **fields):
        return self.client.post('/api/v1/queries', headers=headers, json={
            'name': name, 'sql': 'SELECT n FROM salaries', 'connection_name': 'hr', 'description': 'd', **fields})

    def test_nor_create_one_there(self):
        for publish in (True, False):  # a draft too: publishing it is the developer's
            res = self.create(self.dev, 'pay', collection='partner', publish=publish)
            body = res.get_json()
            self.assertEqual((res.status_code, body['code']), (403, 'role_forbidden'))
            self.assertEqual(body['capability'], 'access.write')
            self.assertEqual(body['gaining'], {'keys': ['partner-key'], 'roles': []})
        self.assertEqual(self.client.get('/q/pay', headers=self.partner).status_code, 404)
        self.assertEqual(self.client.get('/api/v1/queries/pay', headers=ADMIN).status_code, 404)  # not saved at all

    def test_nor_where_only_a_role_reaches_it(self):  # the next key made from it, or a signed-in user's token, would
        apikeys.create_role('analyst', connections=[], collections=['internal'])
        res = self.create(self.dev, 'pay', collection='internal')
        self.assertEqual((res.status_code, res.get_json()['gaining']), (403, {'keys': [], 'roles': ['analyst']}))

    def test_nor_in_a_collection_emptied_since_it_was_granted(self):
        self.assertEqual(self.move(self.dev, 'report', None).status_code, 200)
        self.assertEqual(self.create(self.dev, 'pay', collection='partner').status_code, 403)

    def test_creating_where_no_one_gains_access_is_the_developers(self):
        self.assertEqual(self.create(self.dev, 'a').status_code, 201)
        self.assertEqual(self.create(self.dev, 'b', collection=None).status_code, 201)
        self.assertEqual(self.create(self.dev, 'c', collection='internal').status_code, 201)  # nobody holds it
        self.assertEqual(self.create(self.dev, 'd', collection='brand-new').status_code, 201)

    def test_an_admin_creates_one_there_and_the_audit_log_says_who_gained_it(self):
        apikeys.create_role('partners', connections=[], collections=['partner'])
        self.assertEqual(self.create(self.ops, 'pay', collection='partner', publish=True).status_code, 201)
        self.assertEqual(self.client.get('/q/pay', headers=self.partner).get_json(), [{'n': 1}])
        entry = [e for e in store.read_audit_log() if (e['action'], e['target']) == ('save_query', 'pay')][-1]
        changes = entry['changes']
        self.assertEqual((changes['collection'], changes['keys_gaining_access'], changes['roles_gaining_access']),
                         ('partner', ['partner-key'], ['partners']))

    def test_the_rest_of_the_definition_is_checked_first(self):  # as it was: a typo isn't reported as a refusal
        unknown = self.create(self.dev, 'pay', collection='partner', bogus=1)
        self.assertEqual(unknown.get_json()['code'], 'unknown_field')
        taken = self.create(self.dev, 'report', collection='partner')
        self.assertEqual(taken.get_json()['code'], 'query_exists')

    def test_a_collection_that_is_no_name_is_a_bad_request(self):
        for bad in ([], {}, 5, 'a/b', ''):
            with self.subTest(collection=bad):
                self.assertEqual(self.create(self.dev, 'pay', collection=bad).status_code, 400)
                self.assertEqual(self.move(self.dev, 'report', bad).status_code, 400)

    def test_moves_that_give_no_one_new_access_are_the_developers(self):
        self.assertEqual(self.move(self.dev, 'draft_ideas', 'internal').status_code, 200)  # nobody holds internal
        self.assertEqual(self.move(self.dev, 'report', None).status_code, 200)  # taking access away
        self.assertEqual(self.client.get('/q/report', headers=self.partner).status_code, 404)

    def test_an_admin_may_widen_access(self):
        self.assertEqual(self.move(self.ops, 'salaries', 'partner').status_code, 200)
        self.assertEqual(self.client.get('/q/salaries', headers=self.partner).get_json(), [{'n': 1}])

    def test_merging_collections_is_the_same_decision(self):
        res = self.client.patch('/api/v1/collections/internal', headers=self.dev,
                                json={'name': 'partner', 'merge': True})
        self.assertEqual((res.status_code, res.get_json()['code']), (403, 'role_forbidden'))
        self.assertEqual(self.client.get('/q/salaries', headers=self.partner).status_code, 404)
        # a plain rename gives no one anything new: the partner key follows its collection
        res = self.client.patch('/api/v1/collections/partner', headers=self.dev, json={'name': 'partners'})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(self.client.get('/q/report', headers=self.partner).get_json(), [{'x': 1}])
        res = self.client.patch('/api/v1/collections/internal', headers=self.ops,
                                json={'name': 'partners', 'merge': True})
        self.assertEqual(res.status_code, 200)


if __name__ == '__main__':
    unittest.main()
