"""The security posture page (2026-12-01, posture.py, GET /api/v1/security/posture): what could be safer, check by
check, with what to change, and a score - from what the server holds, never a database."""
import os
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta
from unittest import mock

from queryapigate import apikeys, create_app, posture

ADMIN = {'X-API-Key': 'admin-key'}


class PostureTestCase(unittest.TestCase):
    env = {'QUERYAPIGATE_API_KEY': 'admin-key'}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = os.path.join(self.tmp.name, 'shop.db')
        conn = sqlite3.connect(self.db)
        conn.execute('CREATE TABLE customers (id INTEGER, email TEXT, address_id INTEGER, notes TEXT, city TEXT)')
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, **self.env})
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ('QUERYAPIGATE_ALLOW_WRITES', 'QUERYAPIGATE_RATE_LIMIT', 'QUERYAPIGATE_ENCRYPTION_KEY',
                     'QUERYAPIGATE_SECRET_KEY', *(() if 'QUERYAPIGATE_API_KEY' in self.env else
                                                  ('QUERYAPIGATE_API_KEY',))):
            os.environ.pop(name, None)
        self.app = create_app()
        self.client = self.app.test_client()
        self.post('/api/v1/connections', {'name': 'shop', 'db': 'sqlite', 'database': self.db, 'active': True})

    def post(self, path, body, status=201):
        res = self.client.post(path, json=body, headers=ADMIN)
        self.assertEqual(res.status_code, status, res.get_data(as_text=True))
        return res.get_json()

    def save(self, name, sql, **fields):
        self.post('/api/v1/queries', {'name': name, 'connection_name': 'shop', 'description': 'd', 'sql': sql,
                                      'publish': True, **fields})

    def key(self, name, **grants):
        self.post('/api/v1/api-keys', {'name': name, 'connections': ['shop'], **grants})

    def posture(self):
        res = self.client.get('/api/v1/security/posture', headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        return res.get_json()

    def check(self, check_id):
        return next(c for c in self.posture()['checks'] if c['id'] == check_id)

    def items(self, check_id):
        return [(item['name'], item['note']) for item in self.check(check_id)['items']]


class KeyTests(PostureTestCase):
    def test_keys_that_never_expire_or_work_from_anywhere(self):
        self.assertEqual(self.check('keys_expire')['status'], 'pass')  # no keys yet
        self.key('forever')
        self.key('careful', expires_at=(datetime.now() + timedelta(days=30)).strftime('%Y-%m-%d'),
                 allowed_ips=['10.0.0.0/8'])
        self.assertEqual(self.check('keys_expire')['status'], 'fail')
        self.assertEqual(self.items('keys_expire'), [('forever', None)])
        self.assertEqual(self.items('keys_pinned'), [('forever', None)])
        self.assertIn('expires_at', self.check('keys_expire')['fix'])

    def test_unused_keys_and_expired_ones_still_active(self):
        self.key('idle')
        self.key('old', expires_at='2020-01-01')
        later = datetime.now() + timedelta(days=200)
        with self.app.test_request_context('/'):
            checks = {c['id']: c for c in posture.assess(now=later)['checks']}
        self.assertEqual([i['name'] for i in checks['keys_used']['items']], ['idle'])  # an expired key isn't "unused"
        self.assertIn('never used since', checks['keys_used']['items'][0]['note'])
        self.assertEqual([i['name'] for i in checks['keys_expired']['items']], ['old'])

    def test_keys_and_roles_on_every_connection(self):
        self.post('/api/v1/api-keys', {'name': 'everything', 'connections': '*'})
        self.post('/api/v1/roles', {'name': 'wide', 'connections': '*'})
        self.key('narrow')
        found = {(i['name'], i['type']) for i in self.check('scoped_connections')['items']}
        self.assertEqual(found, {('everything', 'key'), ('wide', 'role')})

    def test_writes_held_to_nothing(self):
        self.key('writer', allow_writes=True)
        self.key('careful-writer', allow_writes=True, allowed_write_ops=['insert'])
        self.assertEqual(self.check('narrow_writes')['status'], 'pass')  # writes are off: nobody can
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_ALLOW_WRITES': '1'}):
            self.assertEqual(self.items('narrow_writes'), [('writer', None)])


class QueryTests(PostureTestCase):
    def test_personal_data_a_query_returns_unmasked(self):
        self.save('contacts', 'SELECT c.id, c.email, c.address_id, c.city FROM customers c')
        check = self.check('pii_masked')
        self.assertEqual((check['status'], check['severity']), ('fail', 'high'))
        self.assertEqual(self.items('pii_masked'), [('contacts', 'customers.email')])  # address_id is a reference

    def test_a_persons_name_is_personal_data_a_products_is_not(self):
        conn = sqlite3.connect(self.db)
        conn.execute('CREATE TABLE staff (id INTEGER, first_name TEXT, last_name TEXT, name TEXT)')
        conn.commit()
        conn.close()
        self.save('team', "SELECT s.first_name || ' ' || s.last_name AS who, s.name FROM staff s")
        self.assertEqual(self.items('pii_masked'), [('team', 'staff.first_name'), ('team', 'staff.last_name')])

    def test_masked_by_the_query_or_by_every_caller(self):
        self.save('contacts', 'SELECT email FROM customers', mask=[{'column': 'customers.email', 'action': 'hash'}])
        self.assertEqual(self.check('pii_masked')['status'], 'pass')
        self.save('raw', 'SELECT email FROM customers')
        self.key('a', mask=[{'column': '*.email', 'action': 'mask'}])
        self.key('b')
        self.assertEqual(self.items('pii_masked'), [('raw', 'customers.email')])  # b still gets it in the clear
        self.client.patch('/api/v1/api-keys/b', json={'mask': [{'column': 'customers.email', 'action': 'drop'}]},
                          headers=ADMIN)
        self.assertEqual(self.check('pii_masked')['status'], 'pass')
        # `keep` is a decision to show it, not a mask
        self.client.patch('/api/v1/api-keys/b', json={'mask': [{'column': 'customers.email', 'action': 'keep'}]},
                          headers=ADMIN)
        self.assertEqual(self.check('pii_masked')['status'], 'fail')

    def test_personal_data_by_its_description(self):
        self.save('notes', 'SELECT notes, city FROM customers')
        self.assertEqual(self.check('pii_masked')['status'], 'pass')
        res = self.client.patch('/api/v1/connections/shop/descriptions', json={'items': [
            {'table': 'customers', 'column': 'notes', 'description': "The customer's home address, as they gave it"}]},
            headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(self.items('pii_masked'), [('notes', 'customers.notes')])
        self.save('cities', 'SELECT city FROM customers', columns={'city': 'Personal data: where they live'})
        self.assertIn(('cities', 'customers.city'), self.items('pii_masked'))

    def test_agent_inserts_without_approval(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_ALLOW_WRITES': '1'}):
            self.save('add_note', 'INSERT INTO customers (id, notes) VALUES (:id, :notes)',
                      parameters={'id': 'int', 'notes': 'str'}, agent_writes='insert', max_affected_rows=1)
            self.save('fix_city', 'UPDATE customers SET city = :city WHERE id = :id',
                      parameters={'id': 'int', 'city': 'str'}, agent_writes='approval')
            self.assertEqual(self.items('agent_writes_approved'), [('add_note', 'up to 1 rows')])
            self.assertEqual(self.check('writes_unused')['status'], 'pass')  # an agent tool writes


class ServerTests(PostureTestCase):
    def test_a_server_with_a_credential_and_nothing_wrong_scores_well(self):
        result = self.posture()
        self.assertEqual(self.check('open_server')['status'], 'pass')
        self.assertEqual(result['counts']['manual'], 1)
        self.assertEqual(self.check('read_only_accounts')['items'], [{'name': 'shop', 'type': 'connection',
                                                                      'note': 'sqlite'}])
        # the shared key with no named owners (low), no server-wide rate limit (low): 94, an A
        self.assertEqual({c['id'] for c in result['checks'] if c['status'] == 'fail'},
                         {'shared_admin_key', 'server_rate_limit'})
        self.assertEqual((result['score'], result['grade']), (94, 'A'))

    def test_failed_first_most_severe_first(self):
        self.key('forever')
        self.save('contacts', 'SELECT email FROM customers')
        statuses = [(c['status'], c['severity']) for c in self.posture()['checks']]
        order = {'fail': 0, 'manual': 1, 'pass': 2}
        ranks = {'critical': 0, 'high': 1, 'medium': 2, 'low': 3}
        self.assertEqual(statuses, sorted(statuses, key=lambda s: (order[s[0]], ranks[s[1]])))
        self.assertEqual(statuses[0], ('fail', 'high'))

    def test_the_shared_key_beside_named_owners(self):
        self.post('/api/v1/administrators', {'name': 'alice', 'role': 'owner'})
        check = self.check('shared_admin_key')
        self.assertEqual((check['status'], check['severity']), ('fail', 'medium'))

    def test_writes_on_that_nothing_uses(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_ALLOW_WRITES': '1'}):
            self.assertEqual(self.check('writes_unused')['status'], 'fail')
            self.key('writer', allow_writes=True, allowed_tables=['customers'])
            self.assertEqual(self.check('writes_unused')['status'], 'pass')

    def test_a_server_wide_rate_limit(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_RATE_LIMIT': '600/minute'}):
            self.assertEqual(self.check('server_rate_limit')['status'], 'pass')

    def test_mcp_tools_without_oauth(self):
        self.save('contacts', 'SELECT city FROM customers')
        self.assertEqual(self.items('mcp_oauth'), [('contacts', None)])
        self.save('hidden', 'SELECT id FROM customers', mcp=False)
        self.assertNotIn(('hidden', None), self.items('mcp_oauth'))

    def test_a_password_kept_in_plain_text(self):
        self.post('/api/v1/connections', {'name': 'pg', 'db': 'postgres', 'host': 'db.internal', 'port': 5432,
                                          'user': 'u', 'password': 'hunter2', 'database': 'shop', 'active': False})
        self.assertEqual(self.items('passwords_encrypted'), [('pg', None)])

    def test_an_administrator_who_is_never_active(self):
        self.post('/api/v1/administrators', {'name': 'carol', 'role': 'admin'})
        later = datetime.now() + timedelta(days=120)
        with self.app.test_request_context('/'):
            checks = {c['id']: c for c in posture.assess(now=later)['checks']}
        self.assertEqual([i['name'] for i in checks['stale_admins']['items']], ['carol'])

    def test_a_workspace_role_sees_its_workspace_only(self):
        with self.app.test_request_context('/'):
            ids = {c['id'] for c in posture.assess(server_wide=False)['checks']}
        self.assertFalse(ids & {'open_server', 'shared_admin_key', 'server_rate_limit', 'stale_admins', 'mcp_oauth',
                                'writes_unused', 'jwt_row_binding'})
        self.assertIn('pii_masked', ids)

    def test_jwt_roles_without_claim_binding(self):
        self.post('/api/v1/roles', {'name': 'customers', 'connections': []})  # no require_claim_binding
        self.post('/api/v1/roles', {'name': 'tenants', 'connections': [], 'require_claim_binding': True})
        self.assertEqual(self.check('jwt_row_binding')['status'], 'pass')  # JWT off: nothing to flag
        with mock.patch('queryapigate.config.jwt_enabled', return_value=True):
            check = self.check('jwt_row_binding')
        self.assertEqual((check['status'], check['severity']), ('manual', 'high'))
        self.assertEqual([i['name'] for i in check['items']], ['customers'])  # the bound role isn't listed

    def test_it_takes_access_read(self):
        from queryapigate import adminroles
        self.assertEqual(adminroles.OPERATIONS['v1.security_posture'], 'access.read')
        self.assertIn('access.read', adminroles.ROLES['auditor'])
        self.assertNotIn('access.read', adminroles.ROLES['developer'])


class OpenServerTests(PostureTestCase):
    env = {}

    def test_an_open_server_is_critical(self):
        self.assertFalse(apikeys.auth_required())
        result = self.client.get('/api/v1/security/posture').get_json()
        check = next(c for c in result['checks'] if c['id'] == 'open_server')
        self.assertEqual((check['status'], check['severity']), ('fail', 'critical'))
        self.assertEqual(result['checks'][0]['id'], 'open_server')
        self.assertLessEqual(result['score'], 60)

    def post(self, path, body, status=201):
        res = self.client.post(path, json=body)
        self.assertEqual(res.status_code, status, res.get_data(as_text=True))
        return res.get_json()


if __name__ == '__main__':
    unittest.main()
