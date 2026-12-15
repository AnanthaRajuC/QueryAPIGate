"""A saved query's steps (ADR 0040, steps.py): statements run in order in one transaction, committed only if every step
succeeds - a person and their contacts in one call, on every database that has transactions.

SQLite and DuckDB run everywhere. PostgreSQL, MySQL, MariaDB and H2 run when CI's integration variables name them
(QUERYAPIGATE_IT_POSTGRES / _MYSQL / _MARIADB / _H2, see test_integration.py); they create and drop qag_steps_* tables.
SQL Server runs when QUERYAPIGATE_IT_SQLSERVER names its JDBC driver jar and a server (SqlServerSteps) - not in CI."""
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
                      'detail': {'type': 'str', 'max_length': 200}}}
PARAMETERS = {'full_name': 'str', 'email': {'type': 'str', 'pattern': '[^@]+@[^@]+'}, 'contacts': CONTACTS}
INSERT_PERSON = 'INSERT INTO qag_steps_person (full_name, email) VALUES (:full_name, :email)'
INSERT_CONTACT = ('INSERT INTO qag_steps_contact (person_id, kind, detail) '
                  'VALUES (:person.id, :contact.kind, :contact.detail)')
SAVED = ('SELECT p.id, p.full_name, COUNT(c.kind) AS contacts FROM qag_steps_person p '
         'LEFT JOIN qag_steps_contact c ON c.person_id = p.id WHERE p.id = :person.id GROUP BY p.id, p.full_name')


def first_row(res):
    """A result's first row, its column names in lower case: H2 gives unquoted names in capitals."""
    return {name.lower(): value for name, value in res.get_json()[0].items()}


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
    batched = True  # whether a plain INSERT ... VALUES step's items go as one multi-row INSERT
    capitals = False  # whether the database names an unquoted column in capitals (H2, Oracle, DB2)
    last_id = None
    new_id_kind = 'integer'  # the new id's typed result column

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
        write_connections({'crm': {**self.details, 'active': True}})  # first: H2 and JDBC read it for their classpath
        plain(self.details, self.ddl())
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
                "detail VARCHAR(200) NOT NULL CHECK (detail <> 'boom'), "
                'FOREIGN KEY (person_id) REFERENCES qag_steps_person(id))']

    def first_steps(self):
        """The steps that insert the person and give its new id, as `person` - however this database gives it."""
        if self.returning:
            return [{'name': 'person', 'sql': INSERT_PERSON + ' RETURNING id', 'returns': 'one'}]
        return [{'name': 'insert_person', 'sql': INSERT_PERSON, 'returns': 'none'},
                {'name': 'person', 'sql': self.last_id, 'returns': 'one'}]

    def person_steps(self, contacts=None):
        first = self.first_steps()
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
                  'contacts': [{'kind': 'phone', 'detail': '555'}, {'kind': 'address', 'detail': '1 Main St'}]
                  if contacts is None else contacts, **params}
        return self.client.post(f'/q/{name}', json={'params': values}, headers=headers)

    def counts(self):
        row = first_row(self.client.get('/q/counts', headers=ADMIN))
        return int(row['people']), int(row['contacts'])

    def last_run(self, name='register_person'):
        history.flush()
        return self.client.get(f'/api/v1/queries/{name}/history', headers=ADMIN).get_json()['items'][0]

    # ---- the scenarios ----

    def test_a_person_and_their_contacts_in_one_call(self):
        res = self.call()
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(len(res.get_json()), 1)
        row = first_row(res)
        self.assertEqual((row['full_name'], int(row['contacts'])), ('Ada', 2))
        self.assertEqual(self.counts(), (1, 2))
        run = self.last_run()
        self.assertEqual(run['status'], 'success')
        self.assertEqual([step['name'] for step in run['steps']], [s['name'] for s in self.person_steps()])
        self.assertEqual(run['steps'][-2]['rows'], 2)

    def test_a_child_the_database_refuses_leaves_nothing(self):
        self.call()  # one person and two contacts already there
        res = self.call(contacts=[{'kind': 'phone', 'detail': '1'}, {'kind': 'phone', 'detail': 'boom'}])
        self.assertEqual(res.status_code, 500, res.get_data(as_text=True))
        body = res.get_json()
        self.assertEqual((body['code'], body['step']), ('query_failed', 'contacts'))
        if self.batched:
            self.assertNotIn('item', body)  # sent as one INSERT: the step, not the item
        else:
            self.assertEqual(body['item'], 1)
        self.assertEqual(self.counts(), (1, 2))
        run = self.last_run()
        self.assertEqual((run['status'], run['step']), ('error', 'contacts'))

    def test_item_by_item_the_failing_item_is_named(self):
        self.save('register_capped', self.person_steps({'returns': 'many'}))  # rows to give back: one by one
        res = self.call('register_capped', contacts=[{'kind': 'phone', 'detail': '1'}, {'kind': 'phone',
                                                                                       'detail': 'boom'}])
        self.assertEqual(res.status_code, 500, res.get_data(as_text=True))
        self.assertEqual((res.get_json()['step'], res.get_json()['item']), ('contacts', 1))
        self.assertEqual(self.counts(), (0, 0))

    def test_an_item_breaking_a_rule_is_a_400_before_anything_runs(self):
        res = self.call(contacts=[{'kind': 'phone', 'detail': '1'}, {'kind': 'fax', 'detail': '2'}])
        self.assertEqual(res.status_code, 400)
        self.assertIn('contacts[1].kind must be one of: phone, address', res.get_json()['error'])
        self.assertEqual(self.counts(), (0, 0))

    def test_no_items_runs_the_step_no_times(self):
        res = self.call(contacts=[])
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(int(first_row(res)['contacts']), 0)
        self.assertEqual(self.counts(), (1, 0))

    def test_many_items_in_batches(self):
        many = [{'kind': 'phone', 'detail': str(i)} for i in range(1000)]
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

    # ---- typed result columns (ADR 0034): the result step's, described without running a step ----

    def described(self, name='register_person'):
        detail = self.client.get(f'/api/v1/queries/{name}', headers=ADMIN).get_json()
        return detail['versions'][-1]['result_columns']

    def kinds(self, record):
        return {column['name'].lower(): column['kind'] for column in record['columns']}

    def test_the_result_steps_columns_are_typed_at_save(self):
        record = self.described()
        self.assertIsNone(record['error'], record)
        kinds = self.kinds(record)
        self.assertEqual(set(kinds), {'id', 'full_name', 'contacts'})
        self.assertEqual((kinds['id'], kinds['full_name']), ('integer', 'string'))
        self.assertEqual(self.counts(), (0, 0))

    def test_a_result_step_that_writes_is_typed_by_what_it_gives_back(self):
        # RETURNING id (an INSERT, read as SELECT id FROM the table), FINAL TABLE on H2, or MySQL's LAST_INSERT_ID()
        self.save('add_person', self.first_steps(), parameters={k: PARAMETERS[k] for k in ('full_name', 'email')})
        record = self.described('add_person')
        self.assertIsNone(record['error'], record)
        self.assertEqual(self.kinds(record), {'id': self.new_id_kind})
        self.assertEqual(self.counts(), (0, 0))  # the INSERT never ran to describe it

    def test_a_result_step_that_gives_back_no_rows_has_no_columns(self):
        self.save('touch_only', [{'name': 'touch', 'sql': "UPDATE qag_steps_person SET full_name = 'x' WHERE 1 = 0",
                                  'returns': 'none'}], parameters={})
        record = self.described('touch_only')
        self.assertEqual(record['columns'], [])
        self.assertEqual(record['error'], "The result step 'touch' writes and gives back no rows")

    def test_column_types_with_steps(self):
        capitals = self.capitals  # as the database names them
        self.save('typed_person', self.person_steps(), column_types={'CONTACTS' if capitals else 'contacts': 'integer'})
        self.assertEqual(self.kinds(self.described('typed_person'))['contacts'], 'integer')
        res = self.save('mistyped_person', self.person_steps(),
                        column_types={'FULL_NAME' if capitals else 'full_name': 'date'}, expect=400)
        self.assertIn('but the database says', res.get_json()['error'])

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
    new_id_kind = 'integer' if returning else 'unknown'  # SQLite types columns, not a function's result

    def target(self):
        path = os.path.join(self.tmp.name, 'crm.db')
        sqlite3.connect(path).close()
        return {'db': 'sqlite', 'database': path}

    # ---- what the other databases share: checked once, here ----

    def test_sqlite_checks_foreign_keys_in_steps(self):
        orphan = [{'name': 'orphan', 'sql': "INSERT INTO qag_steps_contact (person_id, kind, detail) "
                                            "VALUES (:pid, 'phone', '1')", 'returns': 'none'}]
        self.save('orphan', orphan, parameters={'pid': 'int'})
        res = self.client.post('/q/orphan', json={'params': {'pid': 999}}, headers=ADMIN)
        self.assertEqual(res.status_code, 500, res.get_data(as_text=True))
        self.assertIn('FOREIGN KEY', res.get_json()['detail'])

    def test_the_console_templates_steps_run_on_every_sqlite(self):
        # what Insert a row and A record and its children write for SQLite (templates.ts): no RETURNING, which 3.35
        # added, and the id read from its column, so it is typed
        insert = [{'name': 'insert_person', 'sql': INSERT_PERSON, 'returns': 'none'},
                  {'name': 'person', 'sql': 'SELECT id\nFROM qag_steps_person\nWHERE rowid = last_insert_rowid()',
                   'returns': 'one'}]
        self.save('person_create', insert, parameters={k: PARAMETERS[k] for k in ('full_name', 'email')})
        record = self.described('person_create')
        self.assertIsNone(record['error'], record)
        self.assertEqual(self.kinds(record), {'id': 'integer'})
        children = {'name': 'contacts', 'sql': INSERT_CONTACT, 'for_each': 'contacts', 'as': 'contact',
                    'returns': 'none'}
        self.save('person_create_with_contacts', [*insert, children], result='person')
        for expected in (1, 2):
            res = self.call('person_create_with_contacts')
            self.assertEqual((res.status_code, res.get_json()), (200, [{'id': expected}]))
        self.assertEqual(self.counts(), (2, 4))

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
        # the typed row (ADR 0034) follows the result step's masking, as the answer does
        from queryapigate import resultcolumns, store
        from queryapigate.services import queries
        _, content = queries.load('register_masked')
        data = content[str(store.read_published(content))]
        self.assertEqual(resultcolumns.masked_actions(None, data, 'crm'), {'full_name': 'mask'})
        spec = json.dumps(self.client.get('/openapi.json', headers=ADMIN).get_json())
        self.assertIn('"contacts"', spec)

    def test_runs_as_a_job(self):
        jobs.AUTO_START = False
        self.addCleanup(setattr, jobs, 'AUTO_START', True)
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_JOBS': '1'}):
            res = self.client.post('/q/register_person', json={'params': {
                'full_name': 'Ada', 'email': 'a@b.c', 'contacts': [{'kind': 'phone', 'detail': '1'}]}},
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

    def test_query_flow_has_a_lane_per_step_and_the_links_between_them(self):
        res = self.client.get('/api/v1/queries/register_person/versions/1/flow', headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        flow = res.get_json()
        self.assertEqual([step['name'] for step in flow['steps']], [step['name'] for step in self.person_steps()])
        self.assertIn({'from': 'person', 'column': 'id', 'to': 'contacts'}, flow['links'])
        self.assertIn({'from': 'person', 'column': 'id', 'to': 'saved'}, flow['links'])
        contacts = next(step for step in flow['steps'] if step['name'] == 'contacts')
        self.assertEqual((contacts['writes'], contacts['for_each'], contacts['as']), ('INSERT', 'contacts', 'contact'))
        self.assertEqual([use['name'] for use in contacts['parameters']],
                         ['person.id', 'contact.kind', 'contact.detail'])
        self.assertEqual([(c['name'], c['value']) for c in contacts['changes'][0]['columns']],
                         [('person_id', ':person.id'), ('kind', ':contact.kind'), ('detail', ':contact.detail')])
        saved = next(step for step in flow['steps'] if step['name'] == 'saved')
        self.assertIsNone(saved['writes'])
        self.assertEqual(saved['gives'], ['contacts', 'full_name', 'id'])
        self.assertEqual(set(flow['tables']), {'qag_steps_person', 'qag_steps_contact'})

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


class StepsOverMCP(unittest.TestCase):
    """A steps query as an MCP tool (ADR 0040, phase 2): one that reads answers with its rows, one that writes is an
    agent's write (ADR 0008) - its author marked it, and each writing step is held to its ceiling."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(os.environ, {'QUERYAPIGATE_HOME': self.tmp.name, 'QUERYAPIGATE_API_KEY': 'admin-key',
                                               'QUERYAPIGATE_ALLOW_WRITES': '1',
                                               'QUERYAPIGATE_HISTORY_FLUSH_INTERVAL': '0'})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.path = os.path.join(self.tmp.name, 'crm.db')
        self.details = {'db': 'sqlite', 'database': self.path}
        sqlite3.connect(self.path).close()
        plain(self.details, StepsScenarios.ddl(StepsScenarios()))
        write_connections({'crm': {**self.details, 'active': True}})
        self.app = create_app()
        self.client = self.app.test_client()
        first = ([{'name': 'person', 'sql': INSERT_PERSON + ' RETURNING id', 'returns': 'one'}]
                 if sqlite3.sqlite_version_info >= (3, 35) else
                 [{'name': 'insert_person', 'sql': INSERT_PERSON, 'returns': 'none'},
                  {'name': 'person', 'sql': 'SELECT last_insert_rowid() AS id', 'returns': 'one'}])
        self.person_steps = first + [
            {'name': 'contacts', 'sql': INSERT_CONTACT, 'for_each': 'contacts', 'as': 'contact', 'returns': 'none'},
            {'name': 'saved', 'sql': SAVED, 'returns': 'one'}]
        self.save('file_person', self.person_steps, agent_writes='insert')
        self.save('propose_person', self.person_steps, agent_writes='approval')
        self.save('register_person', self.person_steps)  # writes, but its author never said agents may
        self.save('people', [{'name': 'people', 'sql': 'SELECT id, full_name FROM qag_steps_person ORDER BY id',
                              'returns': 'many'}], parameters={})
        self.save('rename_everyone', [{'name': 'rename', 'sql': 'UPDATE qag_steps_person SET full_name = :full_name',
                                       'returns': 'none'}], parameters={'full_name': 'str'}, agent_writes='approval')
        self.agent = secret_of(create_key(self.client, headers=ADMIN, name='agent', connections=[], queries=[
            {'name': name, 'allow_writes': True} for name in ('file_person', 'propose_person', 'register_person',
                                                              'people', 'rename_everyone')]))

    def save(self, name, query_steps, parameters=None, **extra):
        res = self.client.post('/api/v1/queries', headers=ADMIN, json={
            'name': name, 'description': name, 'connection_name': 'crm', 'publish': True, 'steps': query_steps,
            'parameters': PARAMETERS if parameters is None else parameters, **extra})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))

    def call(self, tool, **arguments):
        from queryapigate import mcp_server
        return mcp_server.handle_call(self.app, self.agent, '', '10.0.0.1', tool, arguments)

    def person(self, tool='file_person', email='ada@example.com', **extra):
        return self.call(tool, full_name='Ada', email=email, contacts=[{'kind': 'phone', 'detail': '555'},
                                                                       {'kind': 'address', 'detail': '1 Main St'}],
                         **extra)

    def counts(self):
        conn = sqlite3.connect(self.path)
        try:
            return (conn.execute('SELECT COUNT(*) FROM qag_steps_person').fetchone()[0],
                    conn.execute('SELECT COUNT(*) FROM qag_steps_contact').fetchone()[0])
        finally:
            conn.close()

    def test_the_tools_an_agent_sees(self):
        from queryapigate import apikeys, mcp_server
        tools = {tool['name']: tool for tool in mcp_server.list_tools_for(apikeys.authenticate(self.agent))}
        self.assertNotIn('register_person', tools)
        self.assertTrue(tools['people']['readOnlyHint'])
        filed = tools['file_person']
        self.assertIn('runs 3 steps' if len(self.person_steps) == 3 else 'runs 4 steps', filed['description'])
        self.assertIn('once per item', filed['description'])
        contacts = filed['inputSchema']['properties']['contacts']
        self.assertEqual((contacts['type'], contacts['items']['type'], contacts['items']['additionalProperties']),
                         ('array', 'object', False))

    def test_an_insert_runs_at_once(self):
        done = self.person()['structuredContent']
        self.assertEqual((done['status'], done['rows_affected'], done['rows'][0]['full_name']), ('done', 3, 'Ada'))
        self.assertEqual(self.counts(), (1, 2))
        history.flush()
        [run] = self.client.get('/api/v1/queries/file_person/history', headers=ADMIN).get_json()['items']
        self.assertEqual((run['transport'], run['rows']), ('mcp', 3))
        self.assertEqual([step['name'] for step in run['steps']], [step['name'] for step in self.person_steps])

    def test_a_write_without_agent_writes_is_not_run(self):
        refused = self.person('register_person')
        self.assertEqual(refused['structuredContent']['code'], 'read_only')
        self.assertEqual(self.counts(), (0, 0))

    def test_a_read_answers_its_first_page(self):
        for email in ('a@b.c', 'b@b.c', 'c@b.c'):
            self.person(email=email)
        page = self.call('people', page_size=2)['structuredContent']
        self.assertEqual((len(page['rows']), page['truncated']), (2, True))
        self.assertEqual(self.counts(), (3, 6))

    def test_a_person_approves_every_step(self):
        asked = self.person('propose_person')['structuredContent']
        self.assertEqual(asked['status'], 'approval_required')
        self.assertEqual(self.counts(), (0, 0))
        request = self.client.get(f"/api/v1/write-requests/{asked['request']}", headers=ADMIN).get_json()
        self.assertIsNone(request['sql'])
        ceilings = {step['name']: step.get('max_affected_rows') for step in request['steps']}
        self.assertEqual((ceilings['person'] if len(self.person_steps) == 3 else ceilings['insert_person'],
                          ceilings['contacts']), (1, 1000))  # one row - and, for each contact, its list's max_items
        self.assertIsNone(ceilings['saved'])  # it reads
        res = self.client.post(f"/api/v1/write-requests/{asked['request']}/approve", headers=ADMIN, json={})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        done = self.person('propose_person', approval=asked['request'])['structuredContent']
        self.assertEqual((done['status'], done['rows_affected']), ('done', 3))
        self.assertEqual(self.counts(), (1, 2))

    def test_a_step_without_its_own_ceiling_changes_one_row(self):
        self.person(email='a@b.c')
        self.person(email='b@b.c')
        asked = self.call('rename_everyone', full_name='X')['structuredContent']
        self.client.post(f"/api/v1/write-requests/{asked['request']}/approve", headers=ADMIN, json={})
        failed = self.call('rename_everyone', full_name='X', approval=asked['request'])['structuredContent']
        self.assertEqual(failed['code'], 'too_many_rows_affected')
        self.assertIn("Step 'rename' would have changed 2 rows", failed['error'])
        conn = sqlite3.connect(self.path)
        self.assertEqual(conn.execute("SELECT COUNT(*) FROM qag_steps_person WHERE full_name = 'X'").fetchone()[0], 0)
        conn.close()

    def test_turned_off_for_mcp(self):
        res = self.client.post('/api/v1/queries', headers=ADMIN, json={
            'name': 'hidden', 'description': 'd', 'connection_name': 'crm', 'publish': True, 'mcp': False,
            'steps': [{'name': 'one', 'sql': 'SELECT 1 AS n', 'returns': 'one'}]})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        from queryapigate import apikeys, mcp_server
        self.assertNotIn('hidden', {tool['name'] for tool in mcp_server.list_tools_for(apikeys.OPEN)})
        self.assertEqual(self.call('hidden')['structuredContent']['code'], 'query_not_found')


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

    def test_agent_writes_with_steps(self):
        person = {'name': 'person', 'sql': 'INSERT INTO p (n) VALUES (:name)', 'returns': 'none'}
        update = {'name': 'touch', 'sql': 'UPDATE p SET n = :name', 'returns': 'none'}
        read = {'name': 'read', 'sql': 'SELECT :name AS n', 'returns': 'one'}
        params = {'name': 'str'}
        self.assertIn('set on each step', self.refused([person], params, agent_writes='approval',
                                                       max_affected_rows=5))
        self.assertIn("Step 'touch' of an agent-writable query in insert mode",
                      self.refused([person, update], params, agent_writes='insert'))
        self.assertIn('none of these steps does', self.refused([read], params, agent_writes='approval'))
        drop = {'name': 'drop', 'sql': 'DROP TABLE p', 'returns': 'none'}
        self.assertIn("Step 'drop'", self.refused([drop], {}, agent_writes='approval'))

    def test_a_steps_query_is_an_mcp_tool(self):
        from queryapigate import mcp_server
        self.assertTrue(mcp_server._is_runnable({'steps': [{'name': 'a', 'sql': 'SELECT 1'}]}))
        self.assertTrue(mcp_server.is_read_only({'steps': [{'name': 'a', 'sql': 'SELECT 1'}]}))
        self.assertFalse(mcp_server.is_read_only({'steps': [{'name': 'a', 'sql': 'SELECT 1'},
                                                            {'name': 'b', 'sql': 'DELETE FROM p'}]}))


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

    def test_a_new_row_from_a_jdbc_database_is_read(self):
        delta = "SELECT id AS new_id, full_name FROM FINAL TABLE (INSERT INTO p (n, note) VALUES (:n, 'a (b)'))"
        for dialect in ('h2', 'jdbc'):
            with self.subTest(dialect=dialect):
                self.assertEqual(steps.columns_of(delta, dialect), {'new_id', 'full_name'})
                self.assertEqual(steps.columns_of('INSERT INTO p (n) OUTPUT INSERTED.id VALUES (:n)', dialect), {'id'})
                self.assertEqual(steps.columns_of('SELECT person_seq.NEXTVAL AS id FROM dual', dialect), {'id'})
        self.assertEqual(steps.column({'ID': 7}, 'id'), 7)  # H2, Oracle and DB2 give unquoted names in capitals
        self.assertEqual(steps.column({'id': 1, 'ID': 2}, 'ID'), 2)  # the exact name first
        self.assertTrue(steps.has_column({'ID'}, 'id'))

    def test_the_result_step_is_described_as_a_read(self):
        def described(sql, dialect, **extra):
            return steps.result_as_select({'steps': [{'name': 'person', 'sql': sql}], **extra}, dialect)

        self.assertEqual(described(INSERT_PERSON + ' RETURNING id, full_name AS name', 'postgres'),
                         'SELECT id, full_name AS name FROM qag_steps_person')
        self.assertEqual(described(f'SELECT id FROM FINAL TABLE ({INSERT_PERSON})', 'h2'),
                         'SELECT id FROM qag_steps_person')
        self.assertEqual(described('INSERT INTO person (name) OUTPUT INSERTED.id VALUES (:name)', 'jdbc'),
                         'SELECT id FROM person')
        self.assertEqual(described('SELECT full_name FROM qag_steps_person WHERE id = :person.id', 'sqlite'),
                         'SELECT full_name FROM qag_steps_person WHERE id = :qag__person__id')
        with self.assertRaises(ApiError) as caught:
            described('DELETE FROM qag_steps_person WHERE 1 = 0', 'postgres')
        self.assertEqual(caught.exception.code, 'not_described')
        with self.assertRaises(ApiError) as caught:  # what a change joining another table gives back
            described('UPDATE t SET a = s.a FROM s WHERE t.id = s.id RETURNING s.a', 'postgres')
        self.assertIn('more than one table', caught.exception.message)
        two = {'steps': [{'name': 'person', 'sql': INSERT_PERSON + ' RETURNING id'},
                         {'name': 'contacts', 'sql': INSERT_CONTACT}], 'result': 'person'}
        self.assertEqual(steps.result_as_select(two, 'postgres'), 'SELECT id FROM qag_steps_person')

    def test_a_generic_jdbc_insert_is_never_batched(self):
        self.assertIsNone(steps.batch_parts('INSERT INTO c (a) VALUES (:x)', 'jdbc'))  # Oracle has no multi-row VALUES
        self.assertIsNotNone(steps.batch_parts('INSERT INTO c (a) VALUES (:x)', 'h2'))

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

    def test_each_step_that_reads_has_its_plan_checked(self):
        res = self.client.post('/api/v1/queries/register_person/versions/1/plan', headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        check = res.get_json()
        checked = {step['name']: step['checked'] for step in check['steps']}
        self.assertEqual((checked['contacts'], checked['saved']), (False, True))  # it writes; it reads
        saved = next(step for step in check['steps'] if step['name'] == 'saved')
        self.assertIsNone(saved['error'], saved)
        self.assertIsNotNone(saved['plan'])
        self.assertEqual(saved['values'], {'person.id': '1'})
        self.assertIsNone(check['error'])
        self.save('touch_only', [{'name': 'touch', 'sql': "UPDATE qag_steps_person SET full_name = 'x' WHERE 1 = 0",
                                  'returns': 'none'}], parameters={})
        res = self.client.post('/api/v1/queries/touch_only/versions/1/plan', headers=ADMIN)
        self.assertEqual((res.status_code, res.get_json()['code']), (400, 'not_checked'))


class PostgresSteps(_ServerSteps, unittest.TestCase):
    db, env_var, auto_id = 'postgres', 'QUERYAPIGATE_IT_POSTGRES', 'SERIAL PRIMARY KEY'


class MySQLSteps(_ServerSteps, unittest.TestCase):
    db, env_var, auto_id = 'mysql', 'QUERYAPIGATE_IT_MYSQL', 'INT AUTO_INCREMENT PRIMARY KEY'
    returning = False  # MySQL has no RETURNING: the new id comes from a step
    last_id = 'SELECT LAST_INSERT_ID() AS id'


class MariaDBSteps(_ServerSteps, unittest.TestCase):
    db, env_var, auto_id = 'mysql', 'QUERYAPIGATE_IT_MARIADB', 'INT AUTO_INCREMENT PRIMARY KEY'


class H2Steps(_ServerSteps, unittest.TestCase):
    """H2 (phase 3): the new id comes from a select over the insert's data change delta table - one statement, a
    write, whose ID column a later step reads as :person.id."""
    db, env_var, auto_id = 'h2', 'QUERYAPIGATE_IT_H2', 'INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY'
    returning = True  # the step that inserts the person is `person` itself
    capitals = True

    def first_steps(self):
        return [{'name': 'person', 'sql': f'SELECT id FROM FINAL TABLE ({INSERT_PERSON})', 'returns': 'one'}]

    def test_the_new_id_comes_back_in_capitals_and_is_found(self):
        res = self.call()
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(int(res.get_json()[0]['CONTACTS']), 2)  # as H2 names it; :person.id found ID all the same

    def test_each_step_that_reads_has_its_plan_checked(self):
        res = self.client.post('/api/v1/queries/register_person/versions/1/plan', headers=ADMIN)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertIn('Plans are checked on PostgreSQL and MySQL', res.get_json()['error'])

    def test_agents_cannot_write_through_it_but_can_read(self):
        res = self.save('agent_person', self.person_steps(), expect=400, agent_writes='insert')
        self.assertIn(f"Agents can't write on '{self.db}' connections", res.get_json()['error'])
        self.save('people_list', [{'name': 'people', 'sql': 'SELECT full_name FROM qag_steps_person',
                                   'returns': 'many'}], parameters={})
        from queryapigate import apikeys, mcp_server
        with mock.patch.dict(os.environ, {'QUERYAPIGATE_ALLOW_WRITES': '1'}):
            tools = {tool['name'] for tool in mcp_server.list_tools_for(apikeys.OPEN)}
        self.assertIn('people_list', tools)
        self.assertNotIn('register_person', tools)  # it writes, and no author marked it

    def test_query_flow_has_a_lane_per_step_though_its_sql_isnt_analyzed(self):
        flow = self.client.get('/api/v1/queries/register_person/versions/1/flow', headers=ADMIN).get_json()
        self.assertIsNone(flow['error'])
        self.assertEqual([(step['name'], step['writes']) for step in flow['steps']],
                         [('person', 'INSERT'), ('contacts', 'INSERT'), ('saved', None)])
        self.assertIn({'from': 'person', 'column': 'id', 'to': 'contacts'}, flow['links'])
        person, contacts, saved = (step['changes'] for step in flow['steps'])  # what each writes is read all the same
        self.assertEqual([(c['table'].lower(), c['gives']) for c in person], [('qag_steps_person', ['id'])])
        self.assertEqual([(c['name'], c['value']) for c in contacts[0]['columns']],
                         [('person_id', ':person.id'), ('kind', ':contact.kind'), ('detail', ':contact.detail')])
        self.assertEqual(saved, [])


class JdbcSteps(H2Steps):
    """A generic JDBC connection (phase 3), here H2 through its own driver jar: its items go one by one - Oracle, say,
    has no multi-row VALUES - and its statements have no timeout of their own."""
    db = 'jdbc'

    def target(self):
        from queryapigate import config
        details = super().target()
        host = details.get('host') or 'localhost'
        if details.get('port'):
            host = f"{host}:{details['port']}"
        return {'db': 'jdbc', 'jar': config.h2_jar(), 'driver_class': 'org.h2.Driver',
                'jdbc_url': f"jdbc:h2:tcp://{host}/~/{details['database']}", 'user': details.get('user'),
                'password': details.get('password')}

    batched = False


class SqlServerSteps(JdbcSteps):
    """SQL Server through its own JDBC driver, as a generic jdbc connection: the new id from `OUTPUT INSERTED.id`,
    one statement. Runs when QUERYAPIGATE_IT_SQLSERVER names the driver jar and the server:
    {"jar": ".../mssql-jdbc.jar", "jdbc_url": "jdbc:sqlserver://localhost:1433;encrypt=false", "user": "sa",
    "password": "..."}."""
    env_var, auto_id = 'QUERYAPIGATE_IT_SQLSERVER', 'INT IDENTITY PRIMARY KEY'
    capitals = False  # SQL Server keeps a name as it is written

    def target(self):
        raw = os.environ.get(self.env_var)
        if not raw:
            # not worded as the others' skips: the integration job fails on those, and it has no SQL Server
            self.skipTest(f'SQL Server is not in CI - set {self.env_var} to run it')
        details = {'db': 'jdbc', 'driver_class': 'com.microsoft.sqlserver.jdbc.SQLServerDriver', **json.loads(raw)}
        import jpype
        if jpype.isJVMStarted() and details['jar'] not in str(jpype.java.lang.System.getProperty('java.class.path')):
            # one JVM per process, its classpath fixed when it starts (runners._jvm_classpath): H2 started it here
            self.skipTest('the JVM started without the SQL Server driver: run SqlServerSteps in a process of its own')
        return details

    def first_steps(self):
        insert = INSERT_PERSON.replace(' VALUES', ' OUTPUT INSERTED.id VALUES')
        return [{'name': 'person', 'sql': insert, 'returns': 'one'}]

    def test_the_new_id_comes_back_in_capitals_and_is_found(self):
        res = self.call()
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(int(res.get_json()[0]['contacts']), 2)  # in lower case, as written


if __name__ == '__main__':
    unittest.main()
