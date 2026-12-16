"""Outbound webhooks (ADR 0035 §5-6, webhooks.py): a workspace's events POSTed to a receiver, signed the Standard
Webhooks way, retried with backoff, dropped only when they age out - and never to an address the SSRF rules refuse,
checked when each request is made, against a resolver that lies."""
import datetime as dt
import http.server
import json
import os
import socket
import sqlite3
import ssl
import tempfile
import threading
import time
import unittest
from unittest import mock

from queryapigate import alerts, create_app, db, jobs, live, runstore, scope, webhooks
from tests.helpers import create_key, save_query, secret_of, write_connections

ADMIN = {'X-API-Key': 'admin-key'}


class _Receiver(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, tls_context=None):
        self.received, self.status, self.location = [], 200, None
        super().__init__(('127.0.0.1', 0), _Handler)
        if tls_context is not None:
            tls_context.minimum_version = ssl.TLSVersion.TLSv1_2
            self.socket = tls_context.wrap_socket(self.socket, server_side=True)
        threading.Thread(target=self.serve_forever, daemon=True).start()

    @property
    def port(self):
        return self.server_address[1]


class _Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802 - http.server's name
        body = self.rfile.read(int(self.headers['Content-Length']))
        self.server.received.append({'path': self.path, 'headers': {k.lower(): v for k, v in self.headers.items()},
                                     'body': body})
        self.send_response(self.server.status)
        if self.server.location:
            self.send_header('Location', self.server.location)
        reply = b'x' * 10000  # more than is ever read
        self.send_header('Content-Length', str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)

    def log_message(self, *args):
        pass


def _resolver(*answers):
    """getaddrinfo's stand-in: each call answers the next address (the last again once they run out)."""
    calls = []

    def resolve(host, port, *_args):
        address = answers[min(len(calls), len(answers) - 1)]
        calls.append(host)
        family = socket.AF_INET6 if ':' in address else socket.AF_INET
        return [(family, socket.SOCK_STREAM, 6, '', (address, port))]

    resolve.calls = calls
    return resolve


class WebhooksTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(self.path)
        conn.execute('CREATE TABLE orders (id INTEGER PRIMARY KEY, item TEXT)')
        conn.executemany('INSERT INTO orders (item) VALUES (?)', [('a',), ('b',)])
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {
            'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key', 'QUERYAPIGATE_WEBHOOKS': '1',
            'QUERYAPIGATE_WEBHOOK_ALLOW_HTTP': '1', 'QUERYAPIGATE_JOBS': '1',
            'QUERYAPIGATE_HISTORY_FLUSH_INTERVAL': '0'})
        patcher.start()
        self.addCleanup(patcher.stop)
        for module in (webhooks, jobs):
            module.AUTO_START = False
            self.addCleanup(setattr, module, 'AUTO_START', True)
        for module, name in ((webhooks, 'SETTLE'), (runstore, 'SETTLE_SECONDS')):  # events go at once here (see below)
            settle = mock.patch.object(module, name, 0.0)
            settle.start()
            self.addCleanup(settle.stop)
        write_connections({'shop': {'db': 'sqlite', 'database': self.path, 'active': True}})
        self.app = create_app()
        self.client = self.app.test_client()
        for name in ('orders', 'items'):
            save_query(self.client, {'filename': name, 'sql_query': 'SELECT * FROM orders',
                                     'connection_name': 'shop', 'description': name}, headers=ADMIN)
        self.receiver = _Receiver()
        self.addCleanup(self.receiver.server_close)
        self.addCleanup(self.receiver.shutdown)

    def url(self, path='/hook'):
        return f'http://localhost:{self.receiver.port}{path}'

    def create(self, name='crm', **fields):
        body = {'name': name, 'url': self.url(), 'types': ['query.run'], **fields}
        res = self.client.post('/api/v1/webhooks', json=body, headers=ADMIN)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        return res.get_json()

    def deliver(self, name='crm', **kwargs):
        return webhooks.deliver_once('default', name, me='test', **kwargs)

    # ---- the resource ----

    def test_created_with_a_secret_shown_once(self):
        from cryptography.fernet import Fernet
        key = mock.patch.dict(os.environ, {'QUERYAPIGATE_ENCRYPTION_KEY': Fernet.generate_key().decode()})
        key.start()
        self.addCleanup(key.stop)
        made = self.create()
        self.assertTrue(made['secret'].startswith('whsec_'))
        self.assertEqual(made['types'], ['query.run'])
        self.assertEqual(made['delivery']['delivered'], 0)
        got = self.client.get('/api/v1/webhooks/crm', headers=ADMIN).get_json()
        self.assertNotIn('secret', got)
        self.assertNotIn('secret', self.client.get('/api/v1/webhooks', headers=ADMIN).get_json()['items'][0])
        stored = db.connection().execute("SELECT details_json FROM webhooks WHERE name = 'crm'").fetchone()[0]
        self.assertNotIn(made['secret'], stored)  # encrypted at rest, as a connection's password
        audit = self.client.get('/api/v1/audit?action=create_webhook', headers=ADMIN).get_json()['items']
        self.assertEqual(len(audit), 1)
        self.assertNotIn('secret', json.dumps(audit))

    def test_what_a_webhook_may_not_be(self):
        cases = [({'url': 'ftp://example.com/x'}, 'invalid_url'),
                 ({'url': 'http://example.com/x'}, 'invalid_url'),
                 ({'url': 'https://user:pw@example.com/x'}, 'invalid_url'),
                 ({'url': 'https://10.0.0.5/x'}, 'webhook_target_refused'),
                 ({'url': 'https://169.254.169.254/latest'}, 'webhook_target_refused'),
                 ({'url': 'https://example.com/x', 'types': ['table.changed']}, 'invalid_body'),
                 ({'url': 'https://example.com/x', 'types': []}, 'invalid_body'),
                 ({'url': 'https://example.com/x', 'filters': {'status': 'ok'}}, 'invalid_body'),
                 ({'url': 'https://example.com/x', 'filters': {'type': 'query.run'}}, 'invalid_body'),
                 ({'url': 'https://example.com/x', 'secret': 'whsec_mine'}, 'unknown_field'),
                 ({'url': 'https://example.com/x', 'as_key': 'nobody'}, 'key_not_found')]
        for fields, code in cases:
            with self.subTest(fields=fields):
                res = self.client.post('/api/v1/webhooks', json={'name': 'w', 'types': ['query.run'], **fields},
                                       headers=ADMIN)
                self.assertEqual(res.get_json()['code'], code, res.get_json())
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_WEBHOOK_ALLOW_HTTP': '0'}):
            res = self.client.post('/api/v1/webhooks', json={'name': 'w', 'url': self.url(), 'types': ['query.run']},
                                   headers=ADMIN)
            self.assertEqual(res.get_json()['code'], 'invalid_url')
            res = self.client.post('/api/v1/webhooks', json={'name': 'w', 'url': 'https://[::1]/x',
                                                             'types': ['query.run']}, headers=ADMIN)
            self.assertEqual(res.get_json()['code'], 'webhook_target_refused')

    def test_on_postgresql_an_event_waits_until_it_has_settled(self):
        # ids are taken before commit, so a later id can land first: the cursor never passes an id seen < SETTLE ago
        from queryapigate import events, runstore
        webhooks._newest_seen.clear()
        self.addCleanup(webhooks._newest_seen.clear)
        clock, newest = [100.0], [10]
        with mock.patch.object(webhooks, 'SETTLE', 5.0), \
                mock.patch.object(webhooks.db, 'is_postgres', return_value=True), \
                mock.patch.object(webhooks.time, 'monotonic', side_effect=lambda: clock[0]), \
                mock.patch.object(events, '_newest_id', side_effect=lambda: newest[0]), \
                mock.patch.object(runstore, 'enabled', return_value=False):
            self.assertEqual(webhooks._settled(), 0)  # nothing seen 5 s ago yet
            clock[0], newest[0] = 103.0, 12
            self.assertEqual(webhooks._settled(), 0)
            clock[0], newest[0] = 105.0, 15
            self.assertEqual(webhooks._settled(), 10)  # what was newest 5 s ago
            clock[0] = 108.5
            self.assertEqual(webhooks._settled(), 12)

    def test_off_they_can_be_set_up_but_nothing_is_sent(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_WEBHOOKS': '0'}):
            res = self.client.post('/api/v1/webhooks', json={'name': 'w', 'url': 'https://example.com/hook',
                                                             'types': ['query.run']}, headers=ADMIN)
            self.assertEqual(res.status_code, 201, res.get_json())
            listed = self.client.get('/api/v1/webhooks', headers=ADMIN).get_json()['items']
            self.assertEqual([w['name'] for w in listed], ['w'])
            res = self.client.post('/api/v1/webhooks/w/test', headers=ADMIN)
            self.assertEqual((res.status_code, res.get_json()['code']), (404, 'webhooks_disabled'))

    def test_a_scoped_key_cannot_manage_webhooks(self):
        key = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='app', connections=['shop']))}
        self.assertEqual(self.client.get('/api/v1/webhooks', headers=key).status_code, 403)

    # ---- delivery ----

    def test_a_run_is_posted_signed(self):
        made = self.create()
        self.client.get('/q/orders', headers=ADMIN)
        self.assertEqual(self.deliver(), 1)
        self.assertEqual(len(self.receiver.received), 1)
        got = self.receiver.received[0]
        self.assertEqual(got['path'], '/hook')
        body = json.loads(got['body'])
        self.assertEqual(body['type'], 'query.run')
        self.assertEqual(body['data']['query'], 'orders')
        self.assertEqual(got['headers']['webhook-id'], body['id'])
        self.assertTrue(live.verify_signature(made['secret'], got['headers'], got['body']))
        self.assertFalse(live.verify_signature(webhooks.new_secret(), got['headers'], got['body']))
        self.assertEqual(self.deliver(), 0)  # past it now
        self.assertEqual(len(self.receiver.received), 1)
        state = self.client.get('/api/v1/webhooks/crm', headers=ADMIN).get_json()['delivery']
        self.assertEqual((state['delivered'], state['attempts'], state['failing']), (1, 0, False))

    def test_only_events_after_it_was_made(self):
        self.client.get('/q/orders', headers=ADMIN)
        self.create()
        self.assertEqual(self.deliver(), 0)

    def test_types_and_filters_narrow(self):
        self.create(filters={'query': 'items'})
        self.client.get('/q/orders', headers=ADMIN)
        self.client.get('/q/items', headers=ADMIN)
        self.assertEqual(self.deliver(), 1)
        self.assertEqual(json.loads(self.receiver.received[0]['body'])['data']['query'], 'items')

    def test_as_a_key_it_gets_that_keys_events_only(self):
        app = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='app', queries=['orders']))}
        self.create(as_key='app')
        self.client.get('/q/orders', headers=ADMIN)
        self.client.get('/q/orders', headers=app)
        self.assertEqual(self.deliver(), 1)
        self.assertEqual(json.loads(self.receiver.received[0]['body'])['data']['entry']['key_name'], 'app')

    def test_a_finished_job_is_posted_without_rows(self):
        self.create(types=['job.finished'])
        job_id = self.client.get('/q/orders', headers={**ADMIN, 'Prefer': 'respond-async'}).get_json()['id']
        while jobs.run_next(self.app):
            pass
        self.assertEqual(self.deliver(), 1)
        data = json.loads(self.receiver.received[0]['body'])['data']
        self.assertEqual((data['type'], data['job'], data['status'], data['rows']),
                         ('job.finished', job_id, 'succeeded', 2))
        self.assertNotIn('item', json.dumps(data))

    def test_a_failure_is_retried_later_and_a_success_resets(self):
        self.create()
        self.client.get('/q/orders', headers=ADMIN)
        self.receiver.status = 500
        self.assertEqual(self.deliver(), 0)
        state = self.client.get('/api/v1/webhooks/crm', headers=ADMIN).get_json()['delivery']
        self.assertEqual((state['attempts'], state['last_error']), (1, 'HTTP 500'))
        self.assertIsNotNone(state['next_attempt_at'])
        self.assertIsNone(self.deliver())  # not due for 10 seconds
        self.assertEqual(len(self.receiver.received), 1)
        self.receiver.status = 204
        with mock.patch.object(webhooks.time, 'time', return_value=time.time() + webhooks.BACKOFF[0] + 1):
            self.assertEqual(self.deliver(), 1)
        state = self.client.get('/api/v1/webhooks/crm', headers=ADMIN).get_json()['delivery']
        self.assertEqual((state['attempts'], state['last_error'], state['failing_since']), (0, None, None))
        first, again = self.receiver.received
        self.assertEqual(first['headers']['webhook-id'], again['headers']['webhook-id'])  # the same event

    def test_the_backoff_grows(self):
        self.create()
        self.client.get('/q/orders', headers=ADMIN)
        self.receiver.status = 503
        now = time.time()
        for attempt, wait in enumerate(webhooks.BACKOFF + (webhooks.BACKOFF[-1],), start=1):
            with mock.patch.object(webhooks.time, 'time', return_value=now):
                self.deliver()
            delivery = webhooks._delivery(db.connection(), 'default', 'crm')[0]
            self.assertEqual(delivery['attempts'], attempt)
            self.assertAlmostEqual(delivery['next_attempt'] - now, wait, delta=1)
            now = delivery['next_attempt'] + 1

    def test_a_redirect_is_not_followed(self):
        self.create()
        self.client.get('/q/orders', headers=ADMIN)
        self.receiver.status, self.receiver.location = 302, 'http://169.254.169.254/'
        self.deliver()
        state = self.client.get('/api/v1/webhooks/crm', headers=ADMIN).get_json()['delivery']
        self.assertEqual(state['last_error'], 'HTTP 302 (redirects are not followed)')
        self.assertEqual(len(self.receiver.received), 1)

    def test_nothing_acknowledged_for_a_day_is_failing_and_alerts(self):
        self.create()
        self.client.get('/q/orders', headers=ADMIN)
        self.receiver.status = 500
        self.deliver()
        with db.transaction() as conn:
            delivery = webhooks._delivery(conn, 'default', 'crm')[0]
            delivery['failing_since'] = (dt.datetime.now() - dt.timedelta(hours=25)).strftime('%Y-%m-%d %H:%M:%S')
            conn.execute("UPDATE webhook_deliveries SET details_json = ? WHERE name = 'crm'", (json.dumps(delivery),))
        self.assertTrue(self.client.get('/api/v1/webhooks/crm', headers=ADMIN).get_json()['delivery']['failing'])
        with self.app.test_request_context():
            found = [a for a in alerts.collect() if a['kind'] == 'webhook_failing']
        self.assertEqual([a['id'] for a in found], ['webhook_failing:crm'])
        self.assertIn('queryapigate_webhooks_failing 1', webhooks.metrics_lines())
        self.client.patch('/api/v1/webhooks/crm', json={'active': False}, headers=ADMIN)
        self.assertEqual(webhooks.failing(), [])  # switched off: not an alert

    def test_an_event_about_to_age_out_is_dropped_and_counted(self):
        self.create()
        self.client.get('/q/orders', headers=ADMIN)
        later = dt.datetime.now() + dt.timedelta(hours=24)
        self.assertEqual(self.deliver(now=later), 0)
        self.assertEqual(self.receiver.received, [])
        state = self.client.get('/api/v1/webhooks/crm', headers=ADMIN).get_json()['delivery']
        self.assertEqual(state['dropped'], 1)
        self.assertEqual(self.deliver(), 0)  # and the cursor is past it

    def test_a_webhook_switched_off_waits_then_resumes(self):
        self.create()
        self.client.patch('/api/v1/webhooks/crm', json={'active': False}, headers=ADMIN)
        self.client.get('/q/orders', headers=ADMIN)
        self.assertIsNone(self.deliver())
        self.client.patch('/api/v1/webhooks/crm', json={'active': True}, headers=ADMIN)
        self.assertEqual(self.deliver(), 1)

    def test_rotation_signs_with_both_until_the_old_one_ends(self):
        old = self.create()['secret']
        rotated = self.client.post('/api/v1/webhooks/crm/rotate', json={}, headers=ADMIN).get_json()
        new = rotated['secret']
        self.assertIsNotNone(rotated['previous_expires_at'])
        self.client.get('/q/orders', headers=ADMIN)
        self.deliver()
        got = self.receiver.received[0]
        self.assertEqual(len(got['headers']['webhook-signature'].split()), 2)
        self.assertTrue(live.verify_signature(old, got['headers'], got['body']))
        self.assertTrue(live.verify_signature(new, got['headers'], got['body']))
        again = self.client.post('/api/v1/webhooks/crm/rotate', json={}, headers=ADMIN)
        self.assertEqual(again.get_json()['code'], 'webhook_rotation_pending')
        self.client.delete('/api/v1/webhooks/crm/previous', headers=ADMIN)
        self.client.get('/q/orders', headers=ADMIN)
        self.deliver()
        last = self.receiver.received[-1]
        self.assertFalse(live.verify_signature(old, last['headers'], last['body']))
        self.assertTrue(live.verify_signature(new, last['headers'], last['body']))

    def test_the_test_event(self):
        self.create()
        res = self.client.post('/api/v1/webhooks/crm/test', headers=ADMIN).get_json()
        self.assertEqual(res, {'status': 200, 'error': None, 'delivered': True})
        self.assertEqual(json.loads(self.receiver.received[0]['body'])['type'], 'webhook.test')
        self.receiver.status = 404
        res = self.client.post('/api/v1/webhooks/crm/test', headers=ADMIN).get_json()
        self.assertEqual((res['delivered'], res['error']), (False, 'HTTP 404'))

    def test_another_workspaces_events_never_reach_it(self):
        self.create()
        with db.transaction() as conn:
            conn.execute("INSERT INTO workspaces (name, created_at, details_json) VALUES ('other', '2026-01-01', '{}')")
        with scope.using('other'):
            from queryapigate import history
            history.record_event(('query.run', 'rest', '2026-12-05 10:00:00', 'k', 'c', 'q', 'success',
                                  json.dumps({'type': 'query.run', 'occurred_at': '2026-12-05 10:00:00'}), 'other'),
                                 'other')
        self.assertEqual(self.deliver(), 0)

    def test_rekey_moves_its_secret(self):
        from queryapigate import rekey
        self.assertIn('webhooks', [table for table, _kind, _fields in rekey.ENCRYPTED])

    def test_deleted(self):
        self.create()
        self.assertEqual(self.client.delete('/api/v1/webhooks/crm', headers=ADMIN).status_code, 204)
        self.assertEqual(self.client.get('/api/v1/webhooks/crm', headers=ADMIN).status_code, 404)
        self.assertIsNone(db.connection().execute("SELECT 1 FROM webhook_deliveries WHERE name = 'crm'").fetchone())


class ConfigAsCodeTests(WebhooksTests.__bases__[0]):
    """Webhooks as a kind of configuration file (ADR 0014): its secret a ${VAR}, or made by the server."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
                                               'QUERYAPIGATE_WEBHOOKS': '1', 'CRM_HOOK_SECRET': webhooks.new_secret(),
                                               'QUERYAPIGATE_SECRET_ENV_VARS': 'CRM_HOOK_SECRET'})
        patcher.start()
        self.addCleanup(patcher.stop)
        webhooks.AUTO_START = False
        self.addCleanup(setattr, webhooks, 'AUTO_START', True)
        self.app = create_app()
        self.client = self.app.test_client()

    def doc(self, **fields):
        return {'format': 'queryapigate-config', 'format_version': 1,
                'webhooks': [{'name': 'crm', 'url': 'https://crm.example.com/hook', 'types': ['job.finished'],
                              **fields}]}

    def test_applied_then_unchanged_then_changed(self):
        from queryapigate import configcode
        result = configcode.apply(self.doc(secret='${CRM_HOOK_SECRET}'), actor='test')
        self.assertEqual([(c['kind'], c['action']) for c in result['changes']], [('webhooks', 'create')])
        got = self.client.get('/api/v1/webhooks/crm', headers=ADMIN).get_json()
        self.assertEqual(got['types'], ['job.finished'])
        details = webhooks.stored_all()[0][1]
        self.assertEqual(details['secret'], '${CRM_HOOK_SECRET}')
        self.assertEqual(webhooks._secrets(details), [os.environ['CRM_HOOK_SECRET']])
        self.assertEqual(configcode.diff(self.doc(secret='${CRM_HOOK_SECRET}'))['changes'], [])
        changed = configcode.diff(self.doc(secret='${CRM_HOOK_SECRET}', filters={'query': 'q'}))['changes']
        self.assertEqual(list(changed[0]['fields']), ['filters'])
        configcode.apply(self.doc(secret='${CRM_HOOK_SECRET}', filters={'query': 'q'}), actor='test')
        self.assertEqual(self.client.get('/api/v1/webhooks/crm', headers=ADMIN).get_json()['filters'], {'query': 'q'})

    def test_a_secret_is_never_in_a_file(self):
        from queryapigate import configcode
        with self.assertRaises(configcode.ConfigInvalid) as caught:
            configcode.diff(self.doc(secret='whsec_literal'))
        self.assertIn('${VAR}', str(caught.exception.problems))
        with self.assertRaises(configcode.ConfigInvalid):
            configcode.diff(self.doc(as_key='nobody'))

    def test_left_out_the_server_makes_it_and_an_export_names_a_variable(self):
        from queryapigate import configcode
        result = configcode.apply(self.doc(), actor='test')
        self.assertIn('rotate it', ' '.join(result['changes'][0]['notes']))
        self.assertTrue(webhooks.stored_all()[0][1]['secret'].startswith('whsec_'))
        self.assertEqual(configcode.diff(self.doc())['changes'], [])  # the server's own secret is kept
        doc, variables, _ = configcode.export(kinds=('webhooks',))
        self.assertEqual(doc['webhooks'], [{'name': 'crm', 'url': 'https://crm.example.com/hook',
                                            'types': ['job.finished'], 'secret': '${QAG_WEBHOOK_CRM_SECRET}'}])
        self.assertEqual(variables[0]['name'], 'QAG_WEBHOOK_CRM_SECRET')

    def test_locked_it_changes_only_through_a_file(self):
        from queryapigate import configcode
        configcode.apply(self.doc(), actor='test')
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_CONFIG_LOCKED': '1'}):
            res = self.client.patch('/api/v1/webhooks/crm', json={'active': False}, headers=ADMIN)
            self.assertEqual(res.get_json()['code'], 'config_managed')


class SsrfTests(unittest.TestCase):
    """Every address a host resolves to is checked when the request is made, and the connection goes to the one
    checked - a resolver that answers differently the second time can't move it."""

    def setUp(self):
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_WEBHOOK_ALLOWED_HOSTS': '', 'HTTPS_PROXY': '',
                                               'https_proxy': '', 'QUERYAPIGATE_WEBHOOK_ALLOW_HTTP': ''})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_private_and_special_addresses_are_refused(self):
        for address in ('127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1',
                        '0.0.0.0', '224.0.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
                        # an IPv6 address carrying a private IPv4 one: NAT64, its local prefix, 6to4, Teredo, the old
                        # "compatible" form - and the old site-local range
                        '64:ff9b::a9fe:a9fe', '64:ff9b:1::10.0.0.1', '2002:a9fe:a9fe::1',
                        '2001:0:4136:e378:8000:63bf:f5ff:fffe', '::10.0.0.1', 'fec0::1'):
            with self.subTest(address=address):
                with self.assertRaises(webhooks.Refused):
                    webhooks.target('https://hooks.example.com/x', _resolver(address))

    def test_a_public_address_is_allowed(self):
        found = webhooks.target('https://hooks.example.com:8443/x?a=1', _resolver('93.184.216.34'))
        self.assertEqual(found, ('https', 'hooks.example.com', 8443, '/x?a=1', ('93.184.216.34',)))

    def test_a_public_address_over_ipv6_is_allowed(self):
        for address in ('2606:2800:220:1:248:1893:25c8:1946', '64:ff9b::5db8:d822'):  # NAT64, to a public one
            self.assertEqual(webhooks.target('https://hooks.example.com/', _resolver(address))[4], (address,))

    def test_an_international_url_is_sent_as_ascii(self):
        found = webhooks.target('https://bücher.example/größe/a b%20c?q=ü&x=[1]', _resolver('93.184.216.34'))
        self.assertEqual(found[1], 'xn--bcher-kva.example')
        self.assertEqual(found[3], '/gr%C3%B6%C3%9Fe/a%20b%20c?q=%C3%BC&x=[1]')

    def test_a_receiver_that_drips_is_given_up_on_at_the_deadline(self):
        """Each byte started the socket's timeout again, so one receiver held a delivery thread without end."""
        for answer, outcome in ((b'HTTP/1.1 200 OK\r\nX-Slow: ' + b'x' * 500, (None, 'no answer within 0.6 s')),
                                (b'HTTP/1.1 204 No Content\r\n\r\n', (204, None)),
                                (b'HTTP/1.1 200 OK\r\nContent-Length: 400\r\n\r\n' + b'x' * 400, (200, None))):
            whole = answer.index(b'\r\n\r\n') + 4 if b'\r\n\r\n' in answer else 0
            listener = socket.create_server(('127.0.0.1', 0))
            self.addCleanup(listener.close)

            def drip(listener=listener, answer=answer, whole=whole):
                conn, _ = listener.accept()
                with conn:
                    conn.recv(65536)
                    try:
                        conn.sendall(answer[:whole])
                        for byte in answer[whole:]:
                            conn.sendall(bytes([byte]))
                            time.sleep(0.05)
                    except OSError:
                        pass

            thread = threading.Thread(target=drip, daemon=True)
            thread.start()
            with mock.patch.dict(os.environ, {'QUERYAPIGATE_WEBHOOK_ALLOW_HTTP': '1'}), \
                    mock.patch.object(webhooks, 'TIMEOUT', 0.6):
                started = time.monotonic()
                found = webhooks.post(f'http://localhost:{listener.getsockname()[1]}/in', b'{}', {},
                                      _resolver('127.0.0.1'))
            self.assertEqual(found, outcome)
            self.assertLess(time.monotonic() - started, 3)
            thread.join(5)

    def test_a_slow_receiver_keeps_no_other_waiting(self):
        from concurrent.futures import ThreadPoolExecutor
        hold, ran = threading.Event(), []

        def deliver(workspace, name):
            ran.append(name)
            if name == 'slow':
                hold.wait(10)
            elif name == 'broken':
                raise RuntimeError('its receiver, its trouble')

        pool, running = ThreadPoolExecutor(2), {}
        self.addCleanup(pool.shutdown)
        self.addCleanup(hold.set)
        with mock.patch.object(webhooks, 'deliver_once', deliver), mock.patch.object(
                webhooks, '_due', return_value=[('default', n) for n in ('slow', 'quick', 'broken')]), \
                self.assertLogs('queryapigate', 'ERROR'):
            for _ in range(3):
                webhooks._submit(pool, running)
                for (_, name), future in list(running.items()):
                    if name != 'slow':
                        future.exception(5)
        self.assertEqual((ran.count('slow'), ran.count('quick'), ran.count('broken')), (1, 3, 3))

    def test_each_checked_address_is_tried_in_order(self):
        # localhost is ::1 first on GitHub's runners, and a receiver may listen on IPv4 only: the next address answers
        receiver = _Receiver()
        self.addCleanup(receiver.server_close)
        self.addCleanup(receiver.shutdown)

        def resolve(host, port, *_args):
            return [(socket.AF_INET6, socket.SOCK_STREAM, 6, '', ('::1', port, 0, 0)),
                    (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', port))]
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_WEBHOOK_ALLOW_HTTP': '1'}), \
                mock.patch.object(webhooks.socket, 'create_connection', wraps=socket.create_connection) as connect:
            self.assertEqual(webhooks.target(f'http://localhost:{receiver.port}/in', resolve)[4], ('::1', '127.0.0.1'))
            status, error = webhooks.post(f'http://localhost:{receiver.port}/in', b'{}', {}, resolve)
        self.assertEqual((status, error), (200, None))
        self.assertEqual([call.args[0][0] for call in connect.call_args_list], ['::1', '127.0.0.1'])
        self.assertEqual(len(receiver.received), 1)

    def test_one_private_address_among_public_ones_refuses(self):
        def resolve(host, port, *_args):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', port)),
                    (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('10.0.0.1', port))]
        with self.assertRaises(webhooks.Refused):
            webhooks.target('https://hooks.example.com/x', resolve)

    def test_an_allowed_host_may_be_inside_the_network(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_WEBHOOK_ALLOWED_HOSTS': 'Receiver.internal.'}):
            self.assertEqual(webhooks.target('https://receiver.internal/x', _resolver('10.0.0.9'))[4], ('10.0.0.9',))
            with self.assertRaises(webhooks.Refused):
                webhooks.target('https://other.internal/x', _resolver('10.0.0.9'))

    def test_http_only_to_localhost_when_allowed(self):
        with self.assertRaises(webhooks.Refused):
            webhooks.target('http://localhost:9/x', _resolver('127.0.0.1'))
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_WEBHOOK_ALLOW_HTTP': '1'}):
            self.assertEqual(webhooks.target('http://localhost:9/x', _resolver('127.0.0.1'))[4], ('127.0.0.1',))
            with self.assertRaises(webhooks.Refused):
                webhooks.target('http://example.com/x', _resolver('93.184.216.34'))

    def test_a_refused_target_is_a_failed_delivery_not_a_request(self):
        with self.assertLogs('queryapigate', 'INFO') as logged:
            status, error = webhooks.post('https://hooks.example.com/x', b'{}', {}, _resolver('169.254.169.254'))
        self.assertIsNone(status)
        self.assertEqual(error, webhooks._REFUSED['private'])  # fixed words; the address is in the server's log only
        self.assertIn('169.254.169.254', '\n'.join(logged.output))

    def test_a_failure_is_said_in_fixed_words_never_the_exception(self):
        with socket.socket() as unused:
            unused.bind(('127.0.0.1', 0))
            port = unused.getsockname()[1]
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_WEBHOOK_ALLOW_HTTP': '1'}):
            status, error = webhooks.post(f'http://localhost:{port}/in', b'{}', {}, _resolver('127.0.0.1'))
        self.assertEqual((status, error), (None, 'connection refused'))

    def test_the_connection_goes_to_the_address_checked_with_tls_to_the_name(self):
        """The resolver answers the allowed receiver first and a private address after: one lookup is made, and the
        connection - certificate checked against the name - goes to its answer."""
        cert, key = _self_signed('receiver.test')
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        receiver = _Receiver(context)
        self.addCleanup(receiver.server_close)
        self.addCleanup(receiver.shutdown)
        resolve = _resolver('127.0.0.1', '10.0.0.1')
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_WEBHOOK_ALLOWED_HOSTS': 'receiver.test',
                                          'SSL_CERT_FILE': cert}):
            status, error = webhooks.post(f'https://receiver.test:{receiver.port}/in', b'{"a":1}',
                                          {'webhook-id': '1'}, resolve)
        self.assertEqual((status, error), (200, None))
        self.assertEqual(resolve.calls, ['receiver.test'])
        self.assertEqual(receiver.received[0]['headers']['host'], f'receiver.test:{receiver.port}')

    def test_a_certificate_for_another_name_fails(self):
        cert, key = _self_signed('someone-else.test')
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        receiver = _Receiver(context)
        self.addCleanup(receiver.server_close)
        self.addCleanup(receiver.shutdown)
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_WEBHOOK_ALLOWED_HOSTS': 'receiver.test',
                                          'SSL_CERT_FILE': cert}):
            status, error = webhooks.post(f'https://receiver.test:{receiver.port}/in', b'{}', {},
                                          _resolver('127.0.0.1'))
        self.assertEqual((status, error), (None, "TLS: the receiver's certificate is not valid for its host"))
        self.assertEqual(receiver.received, [])

    def test_signing_matches_the_standard_webhooks_example(self):
        # standard-webhooks' own test vector
        secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'
        body = b'{"test": 2432232314}'
        self.assertEqual(webhooks.sign(secret, 'msg_p5jXN8AQM9LWM0D4loKWxJek', '1614265330', body),
                         'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')


_CERTS = {}


def _self_signed(name):
    """A certificate for ``name`` (and its key), as files - for a local TLS receiver."""
    if name in _CERTS:
        return _CERTS[name]
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - dt.timedelta(minutes=5))
            .not_valid_after(now + dt.timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName(name)]), critical=False)
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .sign(key, hashes.SHA256()))
    folder = tempfile.mkdtemp()
    cert_path, key_path = os.path.join(folder, 'cert.pem'), os.path.join(folder, 'key.pem')
    with open(cert_path, 'wb') as f:
        f.write(cert.public_bytes(serialization.Encoding.PEM))
    with open(key_path, 'wb') as f:
        f.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                  serialization.NoEncryption()))
    _CERTS[name] = (cert_path, key_path)
    return cert_path, key_path


if __name__ == '__main__':
    unittest.main()
