"""Workspaces' claims against a real identity provider (ADR 0023): Keycloak issues the tokens, each user's workspace
and role from their own attributes - as one company's provider would for several teams - and the server confines each
signed-in user, on REST (QUERYAPIGATE_JWT_WORKSPACE_CLAIM) and on MCP (the same claim, as
QUERYAPIGATE_MCP_WORKSPACE_CLAIM falls back to it), to the workspace their token names, whatever path they call.
Two workspaces with the same names for everything - the connection, the query, the role - so a token that reached
the wrong one would get the other's rows.

CI's integration job runs it against Keycloak 26; locally it's skipped unless QUERYAPIGATE_TEST_KEYCLOAK names a
Keycloak - see tests/test_mcp_keycloak.py for the one-line start."""
import os
import sqlite3
import tempfile
import unittest
import urllib.error
from unittest import mock

from queryapigate import create_app, jwtauth, oidc
from tests.helpers import write_connections
from tests.test_mcp_keycloak import KEYCLOAK, call
from tests.test_mcp_oauth import CLEARED, RESOURCE

REALM = 'qag-workspace-test'
ADMIN = {'X-API-Key': 'admin-key'}
B = '/w/team-b'
USERS = {'amy': {'qag_workspace': ['team-b'], 'qag_role': ['analyst']},  # a team-b user
         'dan': {'qag_role': ['analyst']},  # no workspace claim: default
         'zed': {'qag_workspace': ['team-z'], 'qag_role': ['analyst']}}  # a workspace that doesn't exist


def set_up_realm():
    token = call('POST', f'{KEYCLOAK}/realms/master/protocol/openid-connect/token', form=True,
                 body={'grant_type': 'password', 'client_id': 'admin-cli', 'username': 'admin',
                       'password': 'admin'})['access_token']
    try:
        call('DELETE', f'{KEYCLOAK}/admin/realms/{REALM}', token=token)
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise
    call('POST', f'{KEYCLOAK}/admin/realms', token=token, body={'realm': REALM, 'enabled': True})
    base = f'{KEYCLOAK}/admin/realms/{REALM}'
    profile = call('GET', f'{base}/users/profile', token=token)  # Keycloak 24+ drops attributes it doesn't manage
    call('PUT', f'{base}/users/profile', token=token, body={**profile, 'unmanagedAttributePolicy': 'ENABLED'})
    for name, audience in (('queryapigate.mcp', RESOURCE), ('rest-api', 'queryapigate')):
        call('POST', f'{base}/client-scopes', token=token, body={
            'name': name, 'protocol': 'openid-connect', 'attributes': {'include.in.token.scope': 'true'},
            'protocolMappers': [{'name': f'{name}-audience', 'protocol': 'openid-connect',
                                 'protocolMapper': 'oidc-audience-mapper',
                                 'config': {'included.custom.audience': audience, 'access.token.claim': 'true'}}]})
    mappers = [{'name': claim, 'protocol': 'openid-connect', 'protocolMapper': 'oidc-usermodel-attribute-mapper',
                'config': {'user.attribute': claim, 'claim.name': claim, 'jsonType.label': 'String',
                           'access.token.claim': 'true', 'id.token.claim': 'false', 'multivalued': 'false'}}
               for claim in ('qag_workspace', 'qag_role')]
    call('POST', f'{base}/clients', token=token, body={
        'clientId': 'portal', 'publicClient': True, 'directAccessGrantsEnabled': True, 'standardFlowEnabled': True,
        'redirectUris': ['http://127.0.0.1/callback'], 'protocolMappers': mappers})
    client_id = call('GET', f'{base}/clients?clientId=portal', token=token)[0]['id']
    for scope in call('GET', f'{base}/client-scopes', token=token):
        if scope['name'] in ('queryapigate.mcp', 'rest-api'):
            call('PUT', f"{base}/clients/{client_id}/optional-client-scopes/{scope['id']}", token=token)
    for user, attributes in USERS.items():
        call('POST', f'{base}/users', token=token, body={
            'username': user, 'enabled': True, 'email': f'{user}@example.com', 'emailVerified': True,
            'firstName': user.title(), 'lastName': 'Test', 'attributes': attributes,
            'credentials': [{'type': 'password', 'value': 'pw', 'temporary': False}]})


def user_token(user, scope):
    return call('POST', f'{KEYCLOAK}/realms/{REALM}/protocol/openid-connect/token', form=True,
                body={'grant_type': 'password', 'client_id': 'portal', 'username': user, 'password': 'pw',
                      'scope': scope})['access_token']


@unittest.skipUnless(KEYCLOAK, 'set QUERYAPIGATE_TEST_KEYCLOAK to a Keycloak URL')
class WorkspaceClaimTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        set_up_realm()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        databases = {}
        for team in ('default', 'team-b'):
            databases[team] = os.path.join(self.tmp.name, f'{team}.db')
            conn = sqlite3.connect(databases[team])
            conn.execute('CREATE TABLE orders (id INTEGER, ref TEXT)')
            conn.executemany('INSERT INTO orders VALUES (?, ?)', [(n, f'{team}-{n}') for n in (1, 2)])
            conn.commit()
            conn.close()
        issuer = f'{KEYCLOAK}/realms/{REALM}'
        patcher = mock.patch.dict(os.environ, {
            **CLEARED, 'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
            'QUERYAPIGATE_JWT_JWKS_URL': f'{issuer}/protocol/openid-connect/certs', 'QUERYAPIGATE_JWT_ISSUER': issuer,
            'QUERYAPIGATE_JWT_AUDIENCE': 'queryapigate', 'QUERYAPIGATE_JWT_ROLE_CLAIM': 'qag_role',
            'QUERYAPIGATE_JWT_USER_CLAIM': 'preferred_username', 'QUERYAPIGATE_JWT_WORKSPACE_CLAIM': 'qag_workspace',
            'QUERYAPIGATE_MCP_RESOURCE_URL': RESOURCE, 'QUERYAPIGATE_MCP_AUTH_SERVER': issuer,
            'QUERYAPIGATE_MCP_ROLE_CLAIM': 'qag_role'})
        patcher.start()
        self.addCleanup(patcher.stop)
        jwtauth._jwks_clients.clear()
        self.addCleanup(jwtauth._jwks_clients.clear)
        oidc.forget()
        self.addCleanup(oidc.forget)
        write_connections({'warehouse': {'db': 'sqlite', 'database': databases['default'], 'active': True}})
        self.app = create_app()
        self.client = self.app.test_client()
        self.ok('post', '/api/v1/workspaces', json={'name': 'team-b'}, status=201)
        self.ok('post', f'{B}/api/v1/connections', status=201,
                json={'name': 'warehouse', 'db': 'sqlite', 'database': databases['team-b'], 'active': True})
        for prefix in ('', B):
            self.ok('post', f'{prefix}/api/v1/queries', status=201, json={
                'name': 'orders', 'description': 'Orders', 'connection_name': 'warehouse', 'publish': True,
                'sql': 'SELECT id, ref FROM orders ORDER BY id'})
            self.ok('post', f'{prefix}/api/v1/roles', status=201,
                    json={'name': 'analyst', 'connections': ['warehouse'], 'queries': ['orders']})

    def ok(self, method, url, status=200, **kwargs):
        res = getattr(self.client, method)(url, headers=ADMIN, **kwargs)
        self.assertEqual(res.status_code, status, res.get_data(as_text=True))
        return res

    def rest(self, user, path='/q/orders'):
        return self.client.get(path, headers={'Authorization': f"Bearer {user_token(user, 'openid rest-api')}"})

    def refs(self, res):
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        return sorted({row['ref'].rsplit('-', 1)[0] for row in res.get_json()})

    def tool(self, user):
        from queryapigate import mcp_server
        return mcp_server.handle_call(self.app, '', f"Bearer {user_token(user, 'openid queryapigate.mcp')}",
                                      '10.0.0.1', 'orders', {})

    def test_a_user_reaches_the_workspace_their_token_names_with_or_without_the_prefix(self):
        self.assertEqual(self.refs(self.rest('amy')), ['team-b'])
        self.assertEqual(self.refs(self.rest('amy', f'{B}/q/orders')), ['team-b'])
        self.assertEqual(self.refs(self.rest('dan')), ['default'])

    def test_a_prefix_naming_another_workspace_is_404(self):
        for user, path in (('amy', '/w/default/q/orders'), ('dan', f'{B}/q/orders'), ('dan', '/w/team-z/q/orders')):
            with self.subTest(user=user, path=path):
                res = self.rest(user, path)
                self.assertEqual(res.status_code, 404, res.get_data(as_text=True))
                self.assertEqual(res.get_json()['code'], 'workspace_not_found')

    def test_a_claim_naming_no_workspace_gets_no_rows(self):
        res = self.rest('zed')
        self.assertIn(res.status_code, (401, 403, 404), res.get_data(as_text=True))

    def test_an_agent_on_mcp_is_confined_by_the_same_claim(self):
        for user, team in (('amy', 'team-b'), ('dan', 'default')):
            with self.subTest(user=user):
                result = self.tool(user)
                self.assertFalse(result.get('isError'), result)
                self.assertEqual({row['ref'].rsplit('-', 1)[0] for row in result['structuredContent']['rows']},
                                 {team})
        self.assertTrue(self.tool('zed').get('isError'))


if __name__ == '__main__':
    unittest.main()
