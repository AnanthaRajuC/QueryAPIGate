"""End to end: a connection's TLS settings, followed by the data plane as Python's driver follows them (src/tls.rs).
Each connection is opened by both - Python's runner and the data plane's - and both must agree: on whether it opens,
and on whether the session is encrypted, as the server sees it. Where they can't agree - libpq settings read from the
environment or ~/.postgresql/ - the data plane declines the connection, and its calls stay with Python.

PostgreSQL needs a server with TLS on, its certificate signed by the CA in QUERYAPIGATE_DATAPLANE_TEST_TLS_DIR
(ca.pem) for pg-tls.test and 127.0.0.1 only, and a role certuser that signs in with the client certificate there -
start_tls_postgres.sh starts one. MySQL's own generated certificates do for MySQL (and MariaDB 11.4's).

    dataplane/tests/start_tls_postgres.sh /tmp/qag-tls 55438
    QUERYAPIGATE_DATAPLANE_TEST_POSTGRES_TLS=127.0.0.1:55438:postgres:pw:postgres \\
    QUERYAPIGATE_DATAPLANE_TEST_TLS_DIR=/tmp/qag-tls \\
    QUERYAPIGATE_DATAPLANE_TEST_MYSQL=127.0.0.1:55436:root:pw:dp \\
    .venv/bin/python dataplane/tests/test_tls.py
"""
import datetime
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from test_forwarding import Pair, binary, request  # noqa: E402
from test_queries import ROOT, details  # noqa: E402

sys.path.insert(0, str(ROOT))

from queryapigate import dataplane, runners  # noqa: E402

POSTGRES = details('QUERYAPIGATE_DATAPLANE_TEST_POSTGRES_TLS')
MYSQL = details('QUERYAPIGATE_DATAPLANE_TEST_MYSQL')
CERTS = Path(os.environ.get('QUERYAPIGATE_DATAPLANE_TEST_TLS_DIR', '/nonexistent'))

PG_SSL = 'SELECT ssl::text AS encrypted FROM pg_stat_ssl WHERE pid = pg_backend_pid()'
MY_SSL = ("SELECT VARIABLE_VALUE <> '' AS encrypted FROM performance_schema.session_status "
          "WHERE VARIABLE_NAME = 'Ssl_cipher'")


def another_ca(directory):
    """A CA nobody's certificate is signed by."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'not-the-ca')])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now)
            .not_valid_after(now + datetime.timedelta(days=1))
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True).sign(key, hashes.SHA256()))
    path = Path(directory) / 'other-ca.pem'
    path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    return str(path)


class Both:
    """Opening a connection both ways, with HOME an empty directory - no ~/.postgresql/ - and no PGSSL* set, unless
    a test sets them."""

    dialect = None
    sql = None

    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.env = {name: value for name, value in os.environ.items()
                    if name not in dataplane.LIBPQ_TLS_ENV} | {'HOME': self.home.name}
        self.saved_env = dict(os.environ)
        os.environ.clear()
        os.environ.update(self.env)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.saved_env)
        self.home.cleanup()

    def python(self, connection):
        """Python's runner: 'on', 'off' (the session's encryption), or 'failed'."""
        try:
            _columns, rows = runners.RUNNERS[self.dialect](connection, self.sql, {}, 10, 0, True, 30.0)
        except Exception:  # noqa: BLE001 - any failure to connect is the answer
            return 'failed'
        return 'on' if str(rows[0][0]).lower() in ('true', '1') else 'off'

    def rust(self, connection, env=None):
        """The data plane's: 'on', 'off', 'failed', or 'declined' (left to Python)."""
        body = {'dialect': self.dialect, 'details': json.dumps(connection), 'requests': [
            {'statement': dataplane.statement(self.sql, self.dialect), 'values': {}, 'limit': 10, 'offset': 0,
             'timeout': 30.0, 'search_path': None}]}
        probe = subprocess.run([str(binary()), '--probe-query'], input=json.dumps(body), capture_output=True,
                               text=True, timeout=60, env={**self.env, **(env or {})})
        self.assertEqual(probe.returncode, 0, probe.stderr)
        result = json.loads(probe.stdout)
        if isinstance(result, dict):
            return 'declined' if result['error'] == 'declined' else 'failed'
        if 'error' in result[0]:
            return 'failed'
        return 'on' if str(result[0]['rows'][0][0]).lower() in ('true', '1', 't') else 'off'

    def agree(self, settings, expected, base=None):
        connection = {**(base or self.base), **settings}
        python, rust = self.python(connection), self.rust(connection)
        self.assertEqual((python, rust), (expected, expected), settings)


@unittest.skipIf(binary() is None, 'build the data plane first')
@unittest.skipIf(POSTGRES is None or not (CERTS / 'ca.pem').exists(),
                 'set QUERYAPIGATE_DATAPLANE_TEST_POSTGRES_TLS and QUERYAPIGATE_DATAPLANE_TEST_TLS_DIR')
class PostgresTlsTests(Both, unittest.TestCase):
    dialect = 'postgres'
    sql = PG_SSL

    def setUp(self):
        super().setUp()
        self.base = dict(POSTGRES)
        self.ca = str(CERTS / 'ca.pem')

    def test_unverified_modes(self):
        self.agree({'sslmode': 'disable'}, 'off')
        self.agree({}, 'on')  # prefer
        self.agree({'sslmode': 'prefer'}, 'on')
        # require with nothing to verify the server with: libpq binds Python's login to the TLS channel, which sqlx
        # can't - the data plane leaves it to Python (graduation review, 2026-12-04)
        connection = {**self.base, 'sslmode': 'require'}
        self.assertEqual((self.python(connection), self.rust(connection)), ('on', 'declined'))

    def test_verified_modes(self):
        self.agree({'sslmode': 'verify-ca', 'sslrootcert': self.ca}, 'on')
        self.agree({'sslmode': 'verify-full', 'sslrootcert': self.ca}, 'on')  # its IP is in the certificate
        # A root certificate makes require verify, as libpq does
        self.agree({'sslmode': 'require', 'sslrootcert': self.ca}, 'on')

    def test_a_name_the_certificate_isn_t_for(self):
        localhost = {**self.base, 'host': 'localhost'}
        self.agree({'sslmode': 'verify-full', 'sslrootcert': self.ca}, 'failed', localhost)
        self.agree({'sslmode': 'verify-ca', 'sslrootcert': self.ca}, 'on', localhost)

    def test_a_certificate_another_ca_signed(self):
        other = another_ca(self.home.name)
        self.agree({'sslmode': 'verify-full', 'sslrootcert': other}, 'failed')
        self.agree({'sslmode': 'verify-ca', 'sslrootcert': other}, 'failed')
        self.agree({'sslmode': 'require', 'sslrootcert': other}, 'failed')
        # prefer tries again without TLS, as libpq does - and this server lets a password in without it
        self.agree({'sslmode': 'prefer', 'sslrootcert': other}, 'off')

    def test_a_client_certificate(self):
        cert = {'user': 'certuser', 'password': None, 'sslcert': str(CERTS / 'client.crt'),
                'sslkey': str(CERTS / 'client.key')}
        self.agree({**cert, 'sslmode': 'prefer'}, 'on')  # sqlx's own TLS
        self.agree({**cert, 'sslmode': 'verify-full', 'sslrootcert': self.ca}, 'on')  # the bridge's
        self.agree({'user': 'certuser', 'password': None, 'sslmode': 'verify-full', 'sslrootcert': self.ca}, 'failed')

    def test_what_libpq_reads_from_outside_the_connection_is_declined(self):
        self.assertEqual(self.rust(self.base, {'PGSSLMODE': 'verify-full'}), 'declined')
        self.assertEqual(self.rust({**self.base, 'sslmode': 'disable'}, {'PGSSLROOTCERT': self.ca}), 'off')
        defaults = Path(self.home.name) / '.postgresql'
        defaults.mkdir()
        (defaults / 'root.crt').write_text(Path(self.ca).read_text())
        self.assertEqual(self.rust(self.base), 'declined')
        self.assertEqual(self.rust({**self.base, 'sslrootcert': self.ca}), 'on')
        # ...and Python keeps such a connection's calls
        self.assertTrue(dataplane.libpq_tls_defaults(self.base))
        self.assertFalse(dataplane.libpq_tls_defaults({**self.base, 'sslrootcert': self.ca}))
        self.assertFalse(dataplane.libpq_tls_defaults({**self.base, 'sslmode': 'disable'}))
        (defaults / 'root.crt').unlink()
        self.assertFalse(dataplane.libpq_tls_defaults(self.base))
        os.environ['PGSSLMODE'] = 'require'
        self.assertTrue(dataplane.libpq_tls_defaults(self.base))

    def test_settings_the_data_plane_leaves_to_python(self):
        self.assertEqual(self.rust({**self.base, 'sslmode': 'allow'}), 'declined')
        self.assertEqual(self.rust({**self.base, 'sslmode': 'verify-full', 'sslrootcert': 'system'}), 'declined')
        self.assertEqual(self.rust({**self.base, 'sslmode': 'verify-full'}), 'declined')


@unittest.skipIf(binary() is None, 'build the data plane first')
@unittest.skipIf(POSTGRES is None or not (CERTS / 'ca.pem').exists(),
                 'set QUERYAPIGATE_DATAPLANE_TEST_POSTGRES_TLS and QUERYAPIGATE_DATAPLANE_TEST_TLS_DIR')
class ServedTests(unittest.TestCase):
    """A verify-full connection's calls are served by the data plane, over TLS it verified, answering as Python
    does."""

    def test_a_verified_connection_s_call_is_served(self):
        admin = {'X-API-Key': 'tls-admin'}
        with tempfile.TemporaryDirectory() as tmp:
            env = {'QUERYAPIGATE_API_KEY': admin['X-API-Key'], 'HOME': tmp}
            pair = Pair(Path(tmp), env, dataplane_env={'QUERYAPIGATE_DATAPLANE_SERVED_HEADER': 'on'})
            try:
                python = ('127.0.0.1', pair.python_port)
                status, _h, body = request(*python, 'POST', '/api/v1/connections', admin, {
                    'name': 'verified', 'db': 'postgres', **POSTGRES, 'active': True,
                    'options': {'sslmode': 'verify-full', 'sslrootcert': str(CERTS / 'ca.pem')}})
                self.assertEqual(status, 201, body)
                status, _h, body = request(*python, 'POST', '/api/v1/queries', admin, {
                    'name': 'session_tls', 'connection_name': 'verified', 'description': 'tls', 'publish': True,
                    'sql': 'SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND :id = 1',
                    'parameters': {'id': 'int'}})
                self.assertEqual(status, 201, body)
                status, _h, body = request(*python, 'POST', '/api/v1/api-keys', admin,
                                           {'name': 'plain', 'connections': ['verified']})
                self.assertEqual(status, 201, body)
                key = json.loads(body)['secret']
                for request_id in ('warm-1', 'warm-2', 'same-id'):
                    through = request('127.0.0.1', pair.port, 'GET', '/q/session_tls?id=1',
                                      {'X-API-Key': key, 'X-Request-Id': request_id})
                direct = request(*python, 'GET', '/q/session_tls?id=1', {'X-API-Key': key, 'X-Request-Id': 'same-id'})
                self.assertEqual((through[0], through[2]), (direct[0], direct[2]))
                self.assertEqual(through[1].get('x-qag-served-by'), ['dataplane'])
                self.assertEqual(json.loads(through[2])[0]['ssl'], True, through[2])
            finally:
                pair.stop()


@unittest.skipIf(binary() is None, 'build the data plane first')
@unittest.skipIf(MYSQL is None, 'set QUERYAPIGATE_DATAPLANE_TEST_MYSQL')
class MysqlTlsTests(Both, unittest.TestCase):
    dialect = 'mysql'
    sql = MY_SSL

    def setUp(self):
        super().setUp()
        self.base = dict(MYSQL)
        # MariaDB keeps performance_schema off unless asked; its session status is in information_schema too
        if not runners.RUNNERS['mysql'](self.base, self.sql, {}, 10, 0, True, 30.0)[1]:
            self.sql = MY_SSL.replace('performance_schema.session_status', 'information_schema.SESSION_STATUS')

    def test_as_mysql_connector_does(self):
        self.agree({}, 'on')  # TLS when the server offers it, unverified
        self.agree({'ssl_disabled': True}, 'off')
        self.agree({'ssl_disabled': False}, 'on')
        # A CA alone doesn't verify: the connector checks a certificate only with ssl_verify_cert
        self.agree({'ssl_ca': another_ca(self.home.name)}, 'on')

    def test_verifying_is_left_to_python(self):
        self.assertEqual(self.rust({**self.base, 'ssl_verify_cert': True, 'ssl_ca': '/ca.pem'}), 'declined')
        self.assertEqual(self.rust({**self.base, 'ssl_verify_identity': True}), 'declined')


if __name__ == '__main__':
    unittest.main()
