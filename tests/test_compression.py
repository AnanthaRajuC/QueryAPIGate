"""Response compression (2026-12-01, compression.py): a response of 1 KiB or more is gzipped for a client that accepts
gzip - a page of JSON rows is 5-10x smaller on the wire. Before, nothing was compressed without a proxy in front."""
import gzip
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import compression, create_app
from tests.helpers import create_key, save_query, secret_of, write_connections

ADMIN = {'X-API-Key': 'admin-key'}
GZIP = {**ADMIN, 'Accept-Encoding': 'gzip, deflate, br'}


class AcceptEncodingTests(unittest.TestCase):
    def test_reads_q_values(self):
        for yes in ('gzip', 'deflate, gzip;q=0.5', 'GZIP', '*', 'x-gzip', 'br;q=1, gzip ; q=0.001',
                    'gzip;q=0, gzip;q=0.1'):
            self.assertTrue(compression.accepts_gzip(yes), yes)
        for no in (None, '', 'identity', 'br, deflate', 'gzip;q=0', 'gzip;q=0, *', '*;q=0', 'gzip;q=nonsense'):
            self.assertFalse(compression.accepts_gzip(no), no)


class CompressionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        path = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(path)
        conn.execute('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)')
        conn.executemany('INSERT INTO t VALUES (?, ?)', [(i, f'name number {i}') for i in range(500)])
        conn.commit()
        conn.close()
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop('QUERYAPIGATE_COMPRESSION', None)
        write_connections({'a': {'db': 'sqlite', 'database': path, 'active': True}})
        self.app = create_app()
        self.client = self.app.test_client()
        self.assertEqual(save_query(self.client, {'filename': 'rows', 'sql_query': 'SELECT * FROM t ORDER BY id',
                                                  'connection_name': 'a', 'description': 'All rows'},
                                    headers=ADMIN).status_code, 201)

    def assertGzipped(self, res, plain):
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.headers['Content-Encoding'], 'gzip')
        self.assertIn('Accept-Encoding', res.headers['Vary'])
        body = gzip.decompress(res.get_data())
        self.assertEqual(body, plain.get_data())
        self.assertLess(len(res.get_data()) * 4, len(body))
        self.assertEqual(int(res.headers['Content-Length']), len(res.get_data()))

    def test_a_page_is_gzipped_for_a_client_that_accepts_it(self):
        plain = self.client.get('/q/rows?page_size=200', headers=ADMIN)
        self.assertNotIn('Content-Encoding', plain.headers)
        self.assertIn('Accept-Encoding', plain.headers['Vary'])  # for any cache between: it differs by this header
        res = self.client.get('/q/rows?page_size=200', headers=GZIP)
        self.assertGzipped(res, plain)
        for name in ('X-Page', 'X-Row-Count', 'X-Has-More', 'X-Request-Id', 'Content-Security-Policy'):
            self.assertIn(name, res.headers)

    def test_every_text_format(self):
        for fmt in ('json', 'ndjson', 'csv', 'tsv', 'xml', 'yaml'):
            plain = self.client.get(f'/q/rows?page_size=200&format={fmt}', headers=ADMIN)
            self.assertGzipped(self.client.get(f'/q/rows?page_size=200&format={fmt}', headers=GZIP), plain)

    def test_not_parquet_or_xlsx_already_compressed(self):
        for fmt in ('parquet', 'xlsx'):
            res = self.client.get(f'/q/rows?page_size=200&format={fmt}', headers=GZIP)
            if res.status_code == 400 and 'driver' in res.get_data(as_text=True):
                continue
            self.assertEqual(res.status_code, 200, fmt)
            self.assertNotIn('Content-Encoding', res.headers)

    def test_a_small_body_is_sent_as_it_is(self):
        res = self.client.get('/q/rows?page_size=2', headers=GZIP)
        self.assertEqual(res.status_code, 200)
        self.assertNotIn('Content-Encoding', res.headers)
        self.assertIn('Accept-Encoding', res.headers['Vary'])

    def test_refused_by_q_zero_or_by_the_setting(self):
        res = self.client.get('/q/rows?page_size=200', headers={**ADMIN, 'Accept-Encoding': 'gzip;q=0, *'})
        self.assertNotIn('Content-Encoding', res.headers)
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_COMPRESSION': 'off'}):
            res = self.client.get('/q/rows?page_size=200', headers=GZIP)
        self.assertNotIn('Content-Encoding', res.headers)

    def test_a_setting_it_cannot_read_stops_the_server(self):
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_COMPRESSION': 'brotli'}), \
                self.assertRaisesRegex(ValueError, 'QUERYAPIGATE_COMPRESSION must be one of: gzip, off'):
            create_app()

    def test_a_stream_is_gzipped_as_it_goes(self):
        plain = self.client.get('/q/rows?stream=true&format=ndjson', headers=ADMIN)
        res = self.client.get('/q/rows?stream=true&format=ndjson', headers=GZIP)
        self.assertEqual(res.headers['Content-Encoding'], 'gzip')
        self.assertNotIn('Content-Length', res.headers)
        self.assertEqual(gzip.decompress(res.get_data()), plain.get_data())
        self.assertEqual(len(gzip.decompress(res.get_data()).splitlines()), 500)

    def test_a_cached_page_keeps_its_etag_and_304(self):
        self.assertEqual(save_query(self.client, {'filename': 'cached', 'sql_query': 'SELECT * FROM t ORDER BY id',
                                                  'connection_name': 'a', 'cache_ttl': 60, 'description': 'Cached'},
                                    headers=ADMIN).status_code, 201)
        first = self.client.get('/q/cached?page_size=200', headers=GZIP)
        self.assertEqual(first.headers['X-Cache'], 'MISS')
        hit = self.client.get('/q/cached?page_size=200', headers=GZIP)
        self.assertEqual((hit.headers['X-Cache'], hit.headers['Content-Encoding']), ('HIT', 'gzip'))
        self.assertEqual(gzip.decompress(hit.get_data()), gzip.decompress(first.get_data()))
        self.assertEqual(hit.headers['ETag'], first.headers['ETag'])
        for etag in (first.headers['ETag'], 'W/' + first.headers['ETag']):  # as sent, or weakened by a proxy
            again = self.client.get('/q/cached?page_size=200', headers={**GZIP, 'If-None-Match': etag})
            self.assertEqual(again.status_code, 304, etag)
            self.assertNotIn('Content-Encoding', again.headers)

    def test_management_api_responses_too(self):
        plain = self.client.get('/openapi.json', headers=ADMIN)
        self.assertGzipped(self.client.get('/openapi.json', headers=GZIP), plain)

    def test_a_response_carrying_a_secret_never_is(self):
        # BREACH reads a secret out of compressed responses that also hold text the attacker chose
        with mock.patch.object(compression, 'MIN_BYTES', 0):
            res = create_key(self.client, headers=GZIP, name='k', connections=['a'])
            self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
            self.assertNotIn('Content-Encoding', res.headers)
            self.assertTrue(secret_of(res))
            # an ordinary response of the same size is
            res = self.client.get('/api/v1/keys/k', headers=GZIP)
            self.assertEqual(res.headers['Content-Encoding'], 'gzip')

    def test_head_is_not_compressed(self):
        res = self.client.head('/openapi.json', headers=GZIP)
        self.assertEqual(res.status_code, 200)
        self.assertNotIn('Content-Encoding', res.headers)


if __name__ == '__main__':
    unittest.main()
