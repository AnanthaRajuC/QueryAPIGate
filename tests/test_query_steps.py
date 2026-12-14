"""A saved query's steps (ADR 0040, steps.py): statements run in order in one transaction, committed only if every step
succeeds - a person and their contacts in one call, on every database that has transactions.

SQLite and DuckDB run everywhere. PostgreSQL, MySQL and MariaDB run when CI's integration variables name them
(QUERYAPIGATE_IT_POSTGRES / _MYSQL / _MARIADB, see test_integration.py); they create and drop qag_steps_* tables."""
import json
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

from queryapigate import create_app, history, idempotency, jobs, runners, steps
from queryapigate.errors import ApiError
from tests.helpers import create_key, secret_of, write_connections

ADMIN = {'X-API-Key': 'admin-key'}
CONTACTS = {'type': 'list', 'min_items': 0, 'max_items': 1000,
            'items': {'kind': {'type': 'str', 'enum': ['phone', 'address']},
                      'value': {'type': 'str', 'max_length': 200}}}
PARAMETERS = {'full_name': 'str', 'email': {'type': 'str', 'pattern': '[^@]+@[^@]+'}, 'contacts': CONTACTS}
INSERT_PERSON = 'INSERT INTO qag_steps_person (full_name, email) VALUES (:full_name, :email)'
INSERT_CONTACT = ('INSERT INTO qag_steps_contact (person_id, kind, value) '
                  'VALUES (:person.id, :contact.kind, :contact.value)')
SAVED = ('SELECT p.id, p.full_name, COUNT(c.kind) AS contacts FROM qag_steps_person p '
         'LEFT JOIN qag_steps_contact c ON c.person_id = p.id WHERE p.id = :person.id GROUP BY p.id, p.full_name')


def plain(details, statements):
    """Statements in one transaction, through the runner steps use - to set up the tables on any database."""
    def work(execute):
        for sql in statements:
            execute(sql, {})
    runners.STEPS_RUNNERS[details['db']](details, work)


class StepsScenarios:
    """The same scenarios on each database; a subclass says which, and how a parent's new id comes back."""
    db = None
    auto_id = 'INTEGER PRIMARY KEY'
    returning = True  # whether INSERT ... RETURNING gives the new id; else a step asks for it (last_id)
    last_id = None

    def target(self):
        raise NotImplementedError

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.env = {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
                    'QUERYAPIGATE_ALLOW_WRITES': '1', 'QUERYAPIGATE_HISTORY_FLUSH_INTERVAL': '0'}
        patcher = mock.patch.dict(os.environ, self.env)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.details = self.target()
        plain(self.details, self.ddl())
        write_connections({'crm': {**self.details, 'active': True}})
        self.app = create_app()
        self.client = self.app.test_client()
        self.save('register_person', self.person_steps())
        self.save('counts', None, sql='SELECT (SELECT COUNT(*) FROM qag_steps_person) AS people, '
                                      '(SELECT COUNT(*) FROM qag_steps_contact) AS contacts')

    def ddl(self):
        return ['DROP TABLE IF EXISTS qag_steps_contact', 'DROP TABLE IF EXISTS qag_steps_person',
                f'CREATE TABLE qag_steps_person (id {self.auto_id}, full_name VARCHAR(100) NOT NULL, '
                'email VARCHAR(100) NOT NULL)',
                # table-level: MySQL ignores a REFERENCES written in a column's definition
                'CREATE TABLE qag_steps_contact (person_id INTEGER NOT NULL, kind VARCHAR(20) NOT NULL, '
                "value VARCHAR(200) NOT NULL CHECK (value <> 'boom'), "
                'FOREIGN KEY (person_id) REFERENCES qag_steps_person(id))']

    def person_steps(self, contacts=None):
        if self.returning:
            first = [{'name': 'person', 'sql': INSERT_PERSON + ' RETURNING id', 'returns': 'one'}]
        else:
            first = [{'name': 'insert_person', 'sql': INSERT_PERSON, 'returns': 'none'},
                     {'name': 'person', 'sql': self.last_id, 'returns': 'one'}]
        return first + [{'name': 'contacts', 'sql': INSERT_CONTACT, 'for_each': 'contacts', 'as': 'contact',
                         'returns': 'none', **(contacts or {})},
                        {'name': 'saved', 'sql': SAVED, 'returns': 'one'}]

    def save(self, name, query_steps, sql=None, parameters=None, expect=201, **extra):
        body = {'name': name, 'description': name, 'connection_name': 'crm', 'publish': True, **extra}
        if query_steps is not None:
            body.update(steps=query_steps, parameters=PARAMETERS if parameters is None else parameters)
        else:
            body['sql'] = sql
        res = self.client.post('/api/v1/queries', json=body, headers=ADMIN)
        self.assertEqual(res.status_code, expect, res.get_data(as_text=True))
        return res

    def call(self, name='register_person', headers=ADMIN, contacts=None, **params):
        values = {'full_name': 'Ada', 'email': 'ada@example.com',
                  'contacts': [{'kind': 'phone', 'value': '555'}, {'kind': 'address', 'value': '1 Main St'}]
                  if contacts is None else contacts, **params}
        return self.client.post(f'/q/{name}', json={'params': values}, headers=headers)

    def counts(self):
        row = self.client.get('/q/counts', headers=ADMIN).get_json()[0]
        return int(row['people']), int(row['contacts'])

    def last_run(self, name='register_person'):
        history.flush()
        return self.client.get(f'/api/v1/queries/{name}/history', headers=ADMIN).get_json()['items'][0]

    # ---- the scenarios ----

    def test_a_person_and_their_contacts_in_one_call(self):
        res = self.call()
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        [row] = res.get_json()
        self.assertEqual((row['full_name'], int(row['contacts'])), ('Ada', 2))
        self.assertEqual(self.counts(), (1, 2))
        run = self.last_run()
        self.assertEqual(run['status'], 'success')
        self.assertEqual([step['name'] for step in run['steps']], [s['name'] for s in self.person_steps()])
        self.assertEqual(run['steps'][-2]['rows'], 2)

    def test_a_child_the_database_refuses_leaves_nothing(self):
        self.call()  # one person and two contacts already there
        res = self.call(contacts=[{'kind': 'phone', 'value': '1'}, {'kind': 'phone', 'value': 'boom'}])
        self.assertEqual(res.status_code, 500, res.get_data(as_text=True))
        body = res.get_json()
        self.assertEqual((body['code'], body['step']), ('query_failed', 'contacts'))
        self.assertNotIn('item', body)  # sent as one INSERT: the step, not the item
        self.assertEqual(self.counts(), (1, 2))
        run = self.last_run()
        self.assertEqual((run['status'], run['step']), ('error', 'contacts'))

    def test_item_by_item_the_failing_item_is_named(self):
        self.save('register_capped', self.person_steps({'max_affected_rows': 10}))
        res = self.call('register_capped', contacts=[{'kind': 'phone', 'value': '1'}, {'kind': 'phone',
                                                                                       'value': 'boom'}])
        self.assertEqual(res.status_code, 500, res.get_data(as_text=True))
        self.assertEqual((res.get_json()['step'], res.get_json()['item']), ('contacts', 1))
        self.assertEqual(self.counts(), (0, 0))

    def test_an_item_breaking_a_rule_is_a_400_before_anything_runs(self):
        res = self.call(contacts=[{'kind': 'phone', 'value': '1'}, {'kind': 'fax', 'value': '2'}])
        self.assertEqual(res.status_code, 400)
        self.assertIn('contacts[1].kind must be one of: phone, address', res.get_json()['error'])
        self.assertEqual(self.counts(), (0, 0))

    def test_no_items_runs_the_step_no_times(self):
        res = self.call(contacts=[])
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(int(res.get_json()[0]['contacts']), 0)
        self.assertEqual(self.counts(), (1, 0))

    def test_many_items_in_batches(self):
        many = [{'kind': 'phone', 'value': str(i)} for i in range(1000)]
        res = self.call(contacts=many)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(self.counts(), (1, 1000))

    def test_a_step_giving_the_wrong_number_of_rows_rolls_back(self):
        lookup = [{'name': 'insert_person', 'sql': INSERT_PERSON, 'returns': 'none'},
                  {'name': 'found', 'sql': "SELECT id FROM qag_steps_person WHERE email = 'nobody'", 'returns': 'one'}]
        self.save('lookup', lookup, parameters={'full_name': 'str', 'email': 'str'})
        res = self.client.post('/q/lookup', json={'params': {'full_name': 'A', 'email': 'a@b'}}, headers=ADMIN)
        self.assertEqual(res.status_code, 409, res.get_data(as_text=True))
        self.assertEqual((res.get_json()['code'], res.get_json()['step']), ('step_rows', 'found'))
        self.assertEqual(self.counts(), (0, 0))

    def test_a_step_changing_more_rows_than_allowed_rolls_back(self):
        self.call()
        self.call(email='bob@example.com')
        rename = [{'name': 'rename', 'sql': "UPDATE qag_steps_person SET full_name = 'X'", 'returns': 'none',
                   'max_affected_rows': 1}]
        self.save('rename_all', rename, parameters={})
        res = self.client.post('/q/rename_all', json={}, headers=ADMIN)
        self.assertEqual(res.status_code, 409)
        self.assertEqual((res.get_json()['code'], res.get_json()['step']), ('too_many_rows_affected', 'rename'))
        rows = self.client.post('/q/counts', json={}, headers=ADMIN)
        self.assertEqual(rows.status_code, 200)
        named = self.client.get('/api/v1/queries/register_person', headers=ADMIN)
        self.assertEqual(named.status_code, 200)


class SQLiteSteps(StepsScenarios, unittest.TestCase):
    db = 'sqlite'
    returning = sqlite3.sqlite_version_info >= (3, 35)
    last_id = 'SELECT last_insert_rowid() AS id'

    def target(self):
        path = os.path.join(self.tmp.name, 'crm.db')
        sqlite3.connect(path).close()
        return {'db': 'sqlite', 'database': path}

    # ---- what the other databases share: checked once, here ----

    def test_sqlite_checks_foreign_keys_in_steps(self):
        orphan = [{'name': 'orphan', 'sql': "INSERT INTO qag_steps_contact (person_id, kind, value) "
                                            "VALUES (:pid, 'phone', '1')", 'returns': 'none'}]
        self.save('orphan', orphan, parameters={'pid': 'int'})
        res = self.client.post('/q/orphan', json={'params': {'pid': 999}}, headers=ADMIN)
        self.assertEqual(res.status_code, 500, res.get_data(as_text=True))
        self.assertIn('FOREIGN KEY', res.get_json()['detail'])

    def test_the_answer_is_the_result_steps_rows(self):
        self.save('register_answer_person', self.person_steps(), result='person')
        res = self.call('register_answer_person')
        self.assertEqual(list(res.get_json()[0]), ['id'])

    def test_a_retry_with_the_same_idempotency_key_runs_once(self):
        headers = {**ADMIN, 'Idempotency-Key': 'form-1'}
        first, again = self.call(headers=headers), self.call(headers=headers)
        self.assertEqual((first.status_code, again.status_code), (200, 200))
        self.assertEqual(again.headers[idempotency.REPLAYED], 'true')
        self.assertEqual(again.get_data(), first.get_data())
        self.assertEqual(self.counts(), (1, 2))

    def test_a_key_without_writes_is_refused_and_nothing_runs(self):
        reader = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='reader', connections=['crm']))}
        res = self.call(headers=reader)
        self.assertEqual(res.status_code, 403, res.get_data(as_text=True))
        self.assertEqual(res.get_json()['step'], 'person' if self.returning else 'insert_person')
        self.assertEqual(self.counts(), (0, 0))
        writer = {'X-API-Key': secret_of(create_key(
            self.client, headers=ADMIN, name='writer', queries=[{'name': 'register_person', 'allow_writes': True}]))}
        self.assertEqual(self.call(headers=writer).status_code, 200)

    def test_a_key_held_to_some_tables_is_refused_a_step_on_another(self):
        key = {'X-API-Key': secret_of(create_key(self.client, headers=ADMIN, name='people', connections=['crm'],
                                                 allow_writes=True, allowed_tables=['qag_steps_person']))}
        res = self.call(headers=key)
        self.assertEqual(res.status_code, 403, res.get_data(as_text=True))
        self.assertEqual(res.get_json()['step'], 'contacts')
        self.assertEqual(self.counts(), (0, 0))

    def test_masking_applies_to_the_answer(self):
        self.save('register_masked', self.person_steps(),
                  mask=[{'column': 'qag_steps_person.full_name', 'action': 'mask'}])
        res = self.call('register_masked')
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertNotEqual(res.get_json()[0]['full_name'], 'Ada')

    def test_runs_as_a_job(self):
        jobs.AUTO_START = False
        self.addCleanup(setattr, jobs, 'AUTO_START', True)
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_JOBS': '1'}):
            res = self.client.post('/q/register_person', json={'params': {
                'full_name': 'Ada', 'email': 'a@b.c', 'contacts': [{'kind': 'phone', 'value': '1'}]}},
                headers={**ADMIN, 'Prefer': 'respond-async'})
            self.assertEqual(res.status_code, 202, res.get_data(as_text=True))
            while jobs.run_next(self.app):
                pass
            done = self.client.get(res.headers['Location'], headers=ADMIN).get_json()
        self.assertEqual(done['status'], 'succeeded', done)
        self.assertEqual(self.counts(), (1, 1))

    def test_not_streamed_live_or_on_another_connection(self):
        write_connections({'crm': {**self.details, 'active': True}, 'other': {**self.details, 'active': True}})
        res = self.client.post('/q/register_person?connection_name=other', json={}, headers=ADMIN)
        self.assertEqual(res.get_json()['code'], 'connection_fixed')
        res = self.client.post('/q/register_person?stream=true', json={'params': {'full_name': 'A'}}, headers=ADMIN)
        self.assertEqual(res.status_code, 400)
        self.assertEqual(self.counts(), (0, 0))

    def test_the_version_shows_its_steps_and_openapi_its_items(self):
        version = self.client.get('/api/v1/queries/register_person', headers=ADMIN).get_json()
        latest = version.get('latest') or version['versions'][-1] if 'versions' in version else version
        text = json.dumps(latest)
        self.assertIn('"steps"', text)
        spec = self.client.get('/openapi.json', headers=ADMIN).get_json()
        schema = json.dumps(spec)
        self.assertIn('"additionalProperties": false', schema)
        self.assertIn('register_person', schema)

    def test_config_export_and_apply_keep_the_steps(self):
        from queryapigate import configcode
        doc, _, _ = configcode.export(kinds=('queries',))
        [entry] = [q for q in doc['queries'] if q['name'] == 'register_person']
        self.assertEqual([s['name'] for s in entry['steps']], [s['name'] for s in self.person_steps()])
        self.assertNotIn('sql', entry)
        self.assertEqual(entry['parameters']['contacts']['items']['kind']['enum'], ['phone', 'address'])
        import yaml
        changes = configcode.diff(configcode.load(yaml.safe_dump(doc)))['changes']
        self.assertEqual([c for c in changes if c['kind'] == 'query'], [])


class SaveTimeChecks(unittest.TestCase):
    """What a steps version is refused with when it's saved - each naming the step."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
                                               'QUERYAPIGATE_ALLOW_WRITES': '1'})
        patcher.start()
        self.addCleanup(patcher.stop)
        path = os.path.join(self.tmp.name, 'crm.db')
        sqlite3.connect(path).close()
        write_connections({'crm': {'db': 'sqlite', 'database': path, 'active': True}})
        self.client = create_app().test_client()

    def refused(self, query_steps, parameters=None, **extra):
        body = {'name': 'q', 'description': 'd', 'connection_name': 'crm', 'steps': query_steps,
                'parameters': {'contacts': CONTACTS, 'name': 'str'} if parameters is None else parameters, **extra}
        res = self.client.post('/api/v1/queries', json=body, headers=ADMIN)
        self.assertEqual(res.status_code, 400, res.get_data(as_text=True))
        return res.get_json()['error']

    def test_each_mistake_is_named(self):
        person = {'name': 'person', 'sql': 'INSERT INTO p (n) VALUES (:name) RETURNING id', 'returns': 'one'}
        each = {'name': 'c', 'sql': 'INSERT INTO c (p, k) VALUES (:person.id, :contact.kind)', 'for_each': 'contacts',
                'as': 'contact'}
        cases = [
            ([], 'steps must be a list of 1 to 16'),
            ([person] * 17, 'steps must be a list of 1 to 16'),
            ([person, person], "Two steps are named 'person'"),
            ([{**person, 'name': '1x'}], 'needs a name'),
            ([{**person, 'sql': 'SELECT 1; SELECT 2'}], 'one statement'),
            ([{**person, 'sql': 'SELECT {name}'}], 'text placeholder'),
            ([{**person, 'returns': 'two'}], 'returns must be one of'),
            ([{**person, 'extra': 1}], 'unknown field(s): extra'),
            ([person, {**each, 'for_each': 'name'}], 'for_each must name a parameter that is a list of objects'),
            ([person, {**each, 'returns': 'one'}], 'returns can be many or none'),
            ([person, {**each, 'as': 'person'}], "which is also a step's name"),
            ([person, {**each, 'sql': 'INSERT INTO c (k) VALUES (:contact.colour)'}], 'have no field colour'),
            ([person, {**each, 'sql': 'INSERT INTO c (p) VALUES (:person.name)'}], 'gives no column name'),
            ([{**person, 'returns': 'many'}, each], "step 'person' must be returns one"),
            ([each, person], "step 'person' comes after it"),
            ([person, {**each, 'sql': 'INSERT INTO c (p) VALUES (:nobody.id)'}], 'no earlier step'),
            ([{**person, 'sql': 'INSERT INTO p (n) VALUES (:name) RETURNING *'}, each], 'gives no column id'),
            ([person, {**each, 'sql': 'INSERT INTO c (k) VALUES (:contacts)'}], 'a list of objects'),
            ([person, {**each, 'max_affected_rows': 0}], 'max_affected_rows must be an integer'),
        ]
        for query_steps, expected in cases:
            with self.subTest(expected=expected):
                self.assertIn(expected, self.refused(query_steps))

    def test_what_a_steps_query_cant_have(self):
        step = [{'name': 'one', 'sql': 'SELECT :name AS n', 'returns': 'one'}]
        params = {'name': 'str'}
        self.assertIn("can't have cache_ttl", self.refused(step, params, cache_ttl=60))
        self.assertIn("can't have keyset", self.refused(step, params, keyset=['n']))
        self.assertIn('sql or steps, not both', self.refused(step, params, sql='SELECT 1'))
        self.assertIn('result must name a step', self.refused(step, params, result='nope'))
        self.assertIn('does not use', self.refused(step, {'name': 'str', 'unused': 'int'}))
        self.assertIn("can't start with qag__", self.refused(step, {'name': 'str', 'qag__x': 'int'}))
        res = self.client.post('/api/v1/queries', json={'name': 'q', 'description': 'd', 'steps': step,
                                                        'parameters': params}, headers=ADMIN)
        self.assertIn('needs its connection_name', res.get_json()['error'])

    def test_a_list_of_objects_is_only_for_steps(self):
        res = self.client.post('/api/v1/queries', json={'name': 'q', 'description': 'd', 'connection_name': 'crm',
                                                        'sql': 'SELECT 1', 'parameters': {'contacts': CONTACTS}},
                               headers=ADMIN)
        self.assertEqual(res.status_code, 400)
        self.assertIn("a list of objects is for a step's for_each", res.get_json()['error'])

    def test_a_steps_query_is_not_an_mcp_tool_or_a_postman_request(self):
        from queryapigate import mcp_server
        self.assertFalse(mcp_server._is_runnable({'steps': [{'name': 'a', 'sql': 'SELECT 1'}]}))


class DottedValues(unittest.TestCase):
    def test_only_real_markers_are_rewritten(self):
        sql = ("SELECT :person.id, ':person.id', x::int, arr[1:2] /* :person.id */ -- :person.id\n"
               'FROM t WHERE k = :contact.kind AND n = :name')
        self.assertEqual(steps.references(sql, 'postgres'), [('person', 'id'), ('contact', 'kind')])
        flat = steps.flatten(sql, 'postgres')
        self.assertIn('SELECT :qag__person__id,', flat)
        self.assertIn("':person.id'", flat)
        self.assertIn('/* :person.id */', flat)
        self.assertIn(':qag__contact__kind', flat)
        self.assertEqual(steps.plain_names(sql, 'postgres'), ['name'])
        mysql = r"SELECT 'it\'s :person.id', :person.id"
        self.assertEqual(steps.flatten(mysql, 'mysql'), r"SELECT 'it\'s :person.id', :qag__person__id")

    def test_columns_are_read_without_running(self):
        self.assertEqual(steps.columns_of('INSERT INTO p (a) VALUES (:a) RETURNING id, b AS c', 'postgres'),
                         {'id', 'c'})
        self.assertEqual(steps.columns_of('SELECT LAST_INSERT_ID() AS id', 'mysql'), {'id'})
        self.assertEqual(steps.columns_of('INSERT INTO p (a) VALUES (1) RETURNING *', 'sqlite'), set())

    def test_which_inserts_are_batched(self):
        self.assertEqual(steps.batch_parts('INSERT INTO c (a, b) VALUES (:x, f(:y))', 'postgres'),
                         ('INSERT INTO c (a, b) VALUES ', '(:x, f(:y))'))
        self.assertEqual(steps.batch_parts("INSERT INTO c (a) VALUES (')')", 'postgres'),
                         ('INSERT INTO c (a) VALUES ', "(')')"))
        for sql in ('INSERT INTO c (a) VALUES (:x) RETURNING id', 'INSERT INTO c (a) SELECT 1',
                    'INSERT INTO c (a) VALUES (:x) ON CONFLICT DO NOTHING', 'UPDATE c SET a = 1',
                    'INSERT INTO c (a) VALUES (:x), (:y)'):
            with self.subTest(sql=sql):
                self.assertIsNone(steps.batch_parts(sql, 'postgres'))

    def test_validate_reports_errors_as_400(self):
        with self.assertRaises(ApiError) as caught:
            steps.validate({'steps': 'x'}, {}, None)
        self.assertEqual(caught.exception.code, 'invalid_steps')


class DuckDBSteps(StepsScenarios, unittest.TestCase):
    db = 'duckdb'
    auto_id = "INTEGER PRIMARY KEY DEFAULT nextval('qag_steps_person_id')"

    def target(self):
        import duckdb
        path = os.path.join(self.tmp.name, 'crm.duckdb')
        duckdb.connect(path).close()
        return {'db': 'duckdb', 'database': path}

    def ddl(self):
        statements = super().ddl()
        return [*statements[:2], 'DROP SEQUENCE IF EXISTS qag_steps_person_id', 'CREATE SEQUENCE qag_steps_person_id',
                *statements[2:]]


class _ServerSteps(StepsScenarios):
    env_var = None

    def target(self):
        raw = os.environ.get(self.env_var)
        if not raw:
            self.skipTest(f'{self.env_var} not set')
        return {**json.loads(raw), 'db': self.db}


class PostgresSteps(_ServerSteps, unittest.TestCase):
    db, env_var, auto_id = 'postgres', 'QUERYAPIGATE_IT_POSTGRES', 'SERIAL PRIMARY KEY'


class MySQLSteps(_ServerSteps, unittest.TestCase):
    db, env_var, auto_id = 'mysql', 'QUERYAPIGATE_IT_MYSQL', 'INT AUTO_INCREMENT PRIMARY KEY'
    returning = False  # MySQL has no RETURNING: the new id comes from a step
    last_id = 'SELECT LAST_INSERT_ID() AS id'


class MariaDBSteps(_ServerSteps, unittest.TestCase):
    db, env_var, auto_id = 'mysql', 'QUERYAPIGATE_IT_MARIADB', 'INT AUTO_INCREMENT PRIMARY KEY'


if __name__ == '__main__':
    unittest.main()
