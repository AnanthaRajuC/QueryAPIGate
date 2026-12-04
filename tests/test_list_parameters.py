"""A list parameter (experimental, production-test gap 3): `{"type": "list", "items": "int"}` for `IN (:ids)`. JPA's
`IN (:ids)` had to become a JSON string read with JSON_TABLE - a charset mismatch lost the index, a malformed array
was a 500, not a 400. Now each item is checked by the parameter's value rules and bound on its own, `IN (?, ?, ?)`:
given as a JSON array, or in the query string as the name repeated (`?ids=1&ids=2`, OpenAPI's default for an array).
The data plane serves them too (dataplane/tests/test_differential.py, params_vectors.jsonl)."""
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import configcode, create_app, history, params, postman, sqltools
from queryapigate.errors import ApiError
from queryapigate.services import queries as query_service
from tests.helpers import write_connections

ADMIN = {'X-API-Key': 'admin-key'}
IDS = {'type': 'list', 'items': 'int', 'max_items': 3, 'min': 1}


class DefinitionTests(unittest.TestCase):
    def refused(self, spec):
        with self.assertRaises(ApiError) as caught:
            params.parse_definitions({'p': spec})
        return caught.exception.extra['errors']['p']

    def test_a_list_needs_its_item_type_and_takes_value_rules_for_its_items(self):
        params.parse_definitions({'ids': IDS, 'tags': {'type': 'list', 'items': 'str', 'pattern': '[a-z]+',
                                                      'default': ['a'], 'example': ['b', 'c']},
                                  'also': {'type': 'array', 'items': 'integer'}})
        self.assertIn("needs 'items'", self.refused({'type': 'list'}))
        self.assertIn("needs 'items'", self.refused({'type': 'list', 'items': 'bool'}))
        self.assertIn('only applies to a list', self.refused({'type': 'int', 'max_items': 2}))
        self.assertIn('from 1 to 1000', self.refused({'type': 'list', 'items': 'int', 'min_items': 0}))
        self.assertIn('from 1 to 1000', self.refused({'type': 'list', 'items': 'int', 'max_items': 1001}))
        self.assertIn('greater', self.refused({'type': 'list', 'items': 'int', 'min_items': 3, 'max_items': 2}))
        self.assertIn('only applies to text', self.refused({'type': 'list', 'items': 'int', 'min_length': 1}))
        self.assertIn("can't be 'embed'", self.refused({'type': 'list', 'items': 'str', 'embed': True}))
        self.assertIn("can't be 'from_claim'", self.refused({'type': 'list', 'items': 'str', 'from_claim': 'sub'}))
        self.assertIn("'default' that item 1", self.refused({**IDS, 'default': [0]}))
        self.assertIn("'default' that must be a list", self.refused({**IDS, 'default': 1}))

    def test_an_unreadable_stored_list_is_untyped_at_run_time(self):
        for spec in ('list', 'array', {'type': 'list'}):
            self.assertIsNone(params.read_definition(spec)['type'])

    def test_its_schema_for_openapi_and_mcp(self):
        self.assertEqual(params.json_schema(params.read_definition({**IDS, 'default': [1, 2]})), {
            'type': 'array', 'items': {'type': 'integer', 'minimum': 1}, 'minItems': 1, 'maxItems': 3,
            'default': [1, 2]})

    def test_the_v1_shape_and_a_configuration_file_read_back_the_same(self):
        rule = query_service.parameter_rule({**IDS, 'default': [2]})
        self.assertEqual(rule, {'type': 'array', 'required': False, 'items': 'integer', 'min_items': 1,
                                'max_items': 3, 'default': [2], 'min': 1})
        params.parse_definitions({'ids': rule})
        self.assertEqual(query_service.parameter_rule(rule), rule)
        self.assertEqual(configcode._parameter({'type': 'list', 'items': 'str'}), {'type': 'array', 'items': 'string'})

    def test_postman_sends_one_item(self):
        spec = params.read_definition(IDS)
        self.assertEqual(postman.example_value(spec), '1')
        self.assertIn('list of integer', postman._rules_text(spec))


class ResolveTests(unittest.TestCase):
    def error(self, supplied):
        with self.assertRaises(ApiError) as caught:
            params.resolve({'ids': IDS}, supplied)
        return caught.exception.extra['errors']['ids']

    def test_each_item_is_checked_and_the_list_is_a_tuple(self):
        self.assertEqual(params.resolve({'ids': IDS}, {'ids': ['1', 2]}), {'ids': (1, 2)})
        self.assertEqual(self.error({'ids': []}), 'must have at least 1 item(s)')
        self.assertEqual(self.error({'ids': [1, 2, 3, 4]}), 'must have at most 3 items')
        self.assertEqual(self.error({'ids': [1, 'x']}), 'item 2 must be an integer')
        self.assertEqual(self.error({'ids': [0]}), 'item 1 must be at least 1')
        self.assertEqual(self.error({'ids': '1'}), 'must be a list')
        self.assertEqual(self.error({'ids': [[1]]}), 'item 1 must be an integer')
        self.assertEqual(self.error({}), 'is required')

    def test_optional_and_absent_is_null(self):
        self.assertEqual(params.resolve({'ids': {**IDS, 'required': False}}, {}), {'ids': None})


class BindTests(unittest.TestCase):
    def test_one_marker_per_item_in_each_style(self):
        sql = 'SELECT 1 WHERE id IN (:ids) AND x = :x'
        self.assertEqual(sqltools.bind_parameters(sql, {'ids': (1, 2), 'x': 'a'}, 'format', 'postgres'),
                         ('SELECT 1 WHERE id IN (%s, %s) AND x = %s', [1, 2, 'a']))
        self.assertEqual(sqltools.bind_parameters(sql, {'ids': (1, 2), 'x': 'a'}, 'qmark'),
                         ('SELECT 1 WHERE id IN (?, ?) AND x = ?', [1, 2, 'a']))
        self.assertEqual(sqltools.bind_parameters(sql, {'ids': (1, 2), 'x': 'a'}, 'pyformat'),
                         ('SELECT 1 WHERE id IN (%(0_ids)s, %(1_ids)s) AND x = %(x)s',
                          {'0_ids': 1, '1_ids': 2, 'x': 'a'}))

    def test_an_array_no_list_parameter_checked_is_still_refused(self):
        for value in ([1], ()):
            with self.assertRaises(ApiError):
                sqltools.bind_parameters('SELECT :ids', {'ids': value}, 'qmark')
        with self.assertRaises(ApiError):  # an item PostgreSQL can't hold
            sqltools.bind_parameters('SELECT :ids', {'ids': ('a\x00',)}, 'format', 'postgres')


class EndpointTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key'})
        patcher.start()
        self.addCleanup(patcher.stop)
        data = os.path.join(self.tmp.name, 'data.db')
        conn = sqlite3.connect(data)
        conn.execute('CREATE TABLE film (id INTEGER PRIMARY KEY, title TEXT)')
        conn.executemany('INSERT INTO film VALUES (?, ?)', [(1, 'Alien'), (2, 'Brazil'), (3, 'Casablanca')])
        conn.commit()
        conn.close()
        write_connections({'films': {'db': 'sqlite', 'database': data, 'active': True}})
        self.client = create_app().test_client()
        self.addCleanup(history.flush)
        res = self.client.post('/api/v1/queries', headers=ADMIN, json={
            'name': 'films', 'sql': 'SELECT id, title FROM film WHERE id IN (:ids) AND title <> :not ORDER BY id',
            'parameters': {'ids': IDS, 'not': {'type': 'str', 'default': ''}},
            'connection_name': 'films', 'description': 'Films by id', 'publish': True})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))

    def ids(self, res):
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        return [row['id'] for row in res.get_json()]

    def test_the_name_repeated_in_the_query_string(self):
        self.assertEqual(self.ids(self.client.get('/q/films?ids=1&ids=3', headers=ADMIN)), [1, 3])
        self.assertEqual(self.ids(self.client.get('/q/films?ids=2', headers=ADMIN)), [2])
        # the other parameters still take their first value
        self.assertEqual(self.ids(self.client.get('/q/films?ids=1&ids=2&not=Alien&not=x', headers=ADMIN)), [2])

    def test_a_json_array_and_the_body_over_the_query_string(self):
        self.assertEqual(self.ids(self.client.post('/q/films', json={'params': {'ids': [3, '2']}}, headers=ADMIN)),
                         [2, 3])
        self.assertEqual(self.ids(self.client.post('/q/films?ids=1', json={'params': {'ids': [3]}},
                                                   headers=ADMIN)), [3])

    def test_a_bad_list_is_a_400_naming_the_item(self):
        for path, body, said in (('/q/films?ids=1&ids=x', None, 'ids item 2 must be an integer'),
                                 ('/q/films?ids=1&ids=2&ids=3&ids=4', None, 'ids must have at most 3 items'),
                                 ('/q/films', {'params': {'ids': '1,2'}}, 'ids must be a list'),
                                 ('/q/films', {'params': {'ids': []}}, 'ids must have at least 1 item(s)'),
                                 ('/q/films', None, 'ids is required')):
            with self.subTest(path=path, body=body):
                res = (self.client.post(path, json=body, headers=ADMIN) if body
                       else self.client.get(path, headers=ADMIN))
                self.assertEqual(res.status_code, 400)
                self.assertIn(said, res.get_json()['error'])

    def test_openapi_describes_an_array(self):
        spec = self.client.get('/openapi.json', headers=ADMIN).get_json()
        parameters = {p['name']: p for p in spec['paths']['/q/films']['get']['parameters']}
        self.assertEqual(parameters['ids']['schema']['type'], 'array')
        self.assertEqual(parameters['ids']['schema']['items'], {'type': 'integer', 'minimum': 1})


if __name__ == '__main__':
    unittest.main()
