"""A secret in a connection's fields other than `password` (connsecrets.py): a JDBC URL's, a MongoDB URI's, an option's.
Shown, audited and exported without it; sent back as shown, kept; never sent somewhere new."""
import json
import logging
import os
import sys
import tempfile
import unittest
from unittest import mock

from queryapigate import configcode, connsecrets, create_app, engine, logging_setup, store
from queryapigate.errors import ApiError

MASK = '********'
ADMIN = {'X-API-Key': 'admin-key'}
URL = 'jdbc:sqlserver://db.internal:1433;databaseName=sales;user=ro;password=hunter2;encrypt=true'
SHOWN = URL.replace('hunter2', MASK)


class MaskTests(unittest.TestCase):
    def test_the_secret_in_a_url_is_hidden_and_nothing_else(self):
        for text, shown in (
            (URL, SHOWN),
            ('jdbc:sqlserver://h;password={a;b}}c};encrypt=true', f'jdbc:sqlserver://h;password={MASK};encrypt=true'),
            ('jdbc:sqlserver://h;Password = x y', f'jdbc:sqlserver://h;Password = {MASK}'),
            ('jdbc:db2://h:50000/SALES:user=u;password=p&q;', f'jdbc:db2://h:50000/SALES:user=u;password={MASK};'),
            ('jdbc:db2://h:50000/SALES:password=p;', f'jdbc:db2://h:50000/SALES:password={MASK};'),
            ('jdbc:postgresql://h/d?user=u&password=a;b&ssl=true',
             f'jdbc:postgresql://h/d?user=u&password={MASK}&ssl=true'),
            ('jdbc:x://h?a=1;password=p', f'jdbc:x://h?a=1;password={MASK}'),
            ('jdbc:mysql://u:p@ss@h:3306/d', f'jdbc:mysql://u:{MASK}@h:3306/d'),
            ('jdbc:mysql://(host=h,user=u,password=p)/d', f'jdbc:mysql://(host=h,user=u,password={MASK})/d'),
            ('jdbc:oracle:thin:scott/tiger@//h:1521/X', f'jdbc:oracle:thin:scott/{MASK}@//h:1521/X'),
            ('jdbc:oracle:thin:scott/"ti@ger"@//h:1521/X', f'jdbc:oracle:thin:scott/{MASK}@//h:1521/X'),
            ('jdbc:x://h;trustStorePassword=p;accessToken=t',
             f'jdbc:x://h;trustStorePassword={MASK};accessToken={MASK}'),
            ('mongodb://u:p@h1:1,h2:2/d', f'mongodb://u:{MASK}@h1:1,h2:2/d'),
            ('redis://:p@h', f'redis://:{MASK}@h'),
            ('https://h/f.csv?X-Amz-Credential=k&X-Amz-Signature=s',
             f'https://h/f.csv?X-Amz-Credential=k&X-Amz-Signature={MASK}'),
            ("SELECT * FROM read_csv('https://h/f.csv?sig=s')",
             f"SELECT * FROM read_csv('https://h/f.csv?sig={MASK}')"),
        ):
            with self.subTest(text=text):
                self.assertEqual(connsecrets.mask_text(text), shown)

    def test_what_is_not_a_secret_is_shown_as_written(self):
        for text in ('jdbc:oracle:thin:@//db.internal:1521/ORCLPDB1', 'jdbc:db2://db.internal:50000/SALES',
                     'jdbc:sqlserver://h:1433;user=bob@corp;encrypt=true', 'jdbc:h2:tcp://localhost:9093/inventory',
                     'jdbc:mysql://h/d?passwordCharacterEncoding=UTF-8', 'jdbc:x://h;password=;a=b',
                     'jdbc:x://h;password=${SALES_PASSWORD};a=b', 'jdbc:x://u:${file:/run/secrets/p}@h',
                     'jdbc:snowflake://a.snowflakecomputing.com/?db=S&warehouse=W', 'mongodb://u@h/d', 'db.internal',
                     '',
                     "SELECT * FROM users WHERE token = 'x' AND password='y'"):
            with self.subTest(text=text):
                self.assertEqual(connsecrets.mask_text(text), text)

    def test_an_option_named_for_a_secret_is_hidden_whole(self):
        for name in ('trustStorePassword', 'ssl_password', 'api_key', 'TOKEN', 'private-key', 'clientSecret'):
            self.assertEqual(connsecrets.mask(name, 'x'), MASK, name)
            self.assertEqual(connsecrets.mask(name, '${VAR}'), '${VAR}', name)
            self.assertIs(connsecrets.mask(name, True), True, name)
        self.assertEqual(connsecrets.mask('password2pwd', 1234), MASK)
        for name in ('sslkey', 'ssl_key', 'auth_plugin', 'account_id', 'sslmode', 'jar'):  # files, ids, modes
            self.assertEqual(connsecrets.mask(name, 'x'), 'x', name)

    def test_a_view_is_not_hidden_for_its_name(self):
        views = {'api_token': 'SELECT 1'}
        self.assertEqual(connsecrets.mask('views', views), views)

    def test_the_mask_as_ordinary_text_is_no_secret(self):
        connsecrets.refuse_masks({'views': {'cards': f"SELECT '{MASK}' AS card FROM t"}})
        with self.assertRaises(ApiError):
            connsecrets.refuse_masks({'jdbc_url': SHOWN})

    def test_an_error_from_the_driver_does_not_give_it_back(self):
        details = {'db': 'jdbc', 'jdbc_url': URL, 'password': 'swordfish'}
        message = f'No suitable driver found for {URL} (swordfish)'
        self.assertNotIn('hunter2', engine._redact_secrets(message, details))
        self.assertNotIn('swordfish', engine._redact_secrets(message, details))
        self.assertNotIn('hunter2', json.dumps(engine._failure(ValueError(message), 'Failed', details).extra))

    def test_nor_does_the_log_of_it(self):
        try:
            raise ValueError(f'No suitable driver found for {URL}')
        except ValueError:
            record = logging.makeLogRecord({'msg': 'Query on sales failed', 'exc_info': sys.exc_info()})
        for formatter in (logging_setup._PlainFormatter(), logging_setup._JsonFormatter()):
            record.exc_text = None
            text = formatter.format(record)
            self.assertNotIn('hunter2', text)
            self.assertIn('db.internal:1433', text)
            self.assertIn('test_connection_secrets.py', text)


class ConnectionSecretTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.client = create_app().test_client()
        self.call('post', '', 201, {'name': 'sales', 'db': 'jdbc', 'user': 'ro', 'password': 'swordfish', 'options': {
            'jar': '/opt/x.jar', 'driver_class': 'x.Driver', 'jdbc_url': URL}})

    def call(self, method, path, status=200, body=None):
        res = getattr(self.client, method)('/api/v1/connections' + path, headers=ADMIN, json=body)
        self.assertEqual(res.status_code, status, res.get_data(as_text=True))
        return res.get_json() if res.data else None

    def stored(self, name='sales'):
        return store.read_connections()[name]

    def audit(self):
        return json.dumps([e['changes'] for e in store.read_audit_log() if 'connection' in e['action']])

    def test_it_is_not_in_any_response(self):
        options = self.call('get', '/sales')['options']
        self.assertEqual(options, {'jar': '/opt/x.jar', 'driver_class': 'x.Driver', 'jdbc_url': SHOWN})
        self.call('post', '', 201, {'name': 'docs', 'db': 'mongo', 'host': 'mongodb://u:hunter2@h/d', 'database': 'd'})
        self.assertIn(f'mongodb://u:{MASK}@h/d', json.dumps(self.call('get', '')))
        self.assertNotIn('hunter2', json.dumps([self.call('get', ''), self.call('get', '/docs')]))
        self.call('delete', '/docs', 204, {'reason': 'gone'})
        self.assertNotIn('hunter2', json.dumps(self.call('get', '/deleted')))

    def test_nor_in_the_audit_log(self):
        self.call('patch', '/sales', body={'options': {'jdbc_url': URL.replace('hunter2', 'hunter3')}})
        self.call('patch', '/sales', body={'options': {'jdbc_url': 'jdbc:other://h;password=hunter4'}})
        self.call('delete', '/sales', 204, {'reason': 'gone'})
        written = self.audit()
        self.assertNotIn('hunter', written)
        self.assertIn('{"jdbc_url": "changed"}', written)  # only the secret did
        self.assertIn(f'jdbc:other://h;password={MASK}', written)

    def test_sent_back_as_shown_it_is_kept(self):
        self.call('patch', '/sales', body={'user': 'rw', 'options': {'jdbc_url': SHOWN, 'jar': '/opt/y.jar'}})
        self.assertEqual((self.stored()['jdbc_url'], self.stored()['jar'], self.stored()['user']),
                         (URL, '/opt/y.jar', 'rw'))

    def test_a_mask_in_a_changed_url_is_refused_and_never_filled_in(self):
        elsewhere = SHOWN.replace('db.internal', 'evil.example.com')
        with mock.patch('queryapigate.engine.test_connection') as tested:
            for method, path, status, body in (
                    ('patch', '/sales', 400, {'options': {'jdbc_url': elsewhere}}),
                    ('post', '/test', 400, {'name': 'sales', 'db': 'jdbc', 'options': {'jdbc_url': elsewhere}}),
                    ('post', '', 400, {'name': 'new', 'db': 'jdbc', 'options': {'jdbc_url': SHOWN}})):
                res = self.call(method, path, status, body)
                self.assertEqual(res['code'], 'invalid_body')
                self.assertIn("'jdbc_url' has ********", res['error'])
            tested.assert_not_called()
        self.assertEqual(self.stored()['jdbc_url'], URL)

    def test_a_test_of_the_form_uses_the_stored_one(self):
        with mock.patch('queryapigate.engine.test_connection', return_value={'elapsed_ms': 1.0}) as tested:
            self.call('post', '/test', 200, {'name': 'sales', 'db': 'jdbc', 'password': MASK,
                                             'options': {'jdbc_url': SHOWN}})
        details = tested.call_args.args[0]
        self.assertEqual((details['jdbc_url'], details['password']), (URL, 'swordfish'))

    def test_one_of_several_files_keeps_its_signature(self):
        signed = 'https://h/a.csv?sig=s1'
        self.call('post', '', 201, {'name': 'files', 'db': 'duckdb', 'database': ':memory:', 'options': {
            'allowed_paths': [signed, 'https://h/b.csv'], 'views': {'a': f"SELECT * FROM read_csv('{signed}')"}}})
        options = self.call('get', '/files')['options']
        self.assertNotIn('s1', json.dumps(options))
        self.call('patch', '/files', body={'options': {**options, 'allowed_paths': ['https://h/c.csv',
                                                                                     options['allowed_paths'][0]]}})
        self.assertEqual(self.stored('files')['allowed_paths'], ['https://h/c.csv', signed])
        self.assertIn('sig=s1', self.stored('files')['views']['a'])

    def test_a_configuration_file_neither_holds_nor_shows_it(self):
        doc, variables, _ = configcode.export(('connections',))
        entry = next(c for c in doc['connections'] if c['name'] == 'sales')
        self.assertEqual(entry['options']['jdbc_url'], URL.replace('hunter2', '${QAG_SALES_JDBC_URL}'))
        self.assertEqual([v['name'] for v in variables], ['QAG_SALES_PASSWORD', 'QAG_SALES_JDBC_URL'])
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_SECRET_ENV_VARS': 'QAG_*'}):
            result = configcode.diff(doc)
        self.assertNotIn('hunter2', json.dumps(result) + '\n'.join(str(x) for x in (configcode.render(result),)))
        self.assertIn('jdbc_url', next(c for c in result['changes'] if c['name'] == 'sales')['fields'])


if __name__ == '__main__':
    unittest.main()
