"""OpenAPI description of the API, served at /openapi.json and rendered at /docs."""
import functools
import re
from urllib.parse import quote

from . import config, deprecations, experimental, schema, v1_spec
from .params import json_schema

_FORMAT_PARAM = {'name': 'format', 'in': 'query', 'schema': {
    'type': 'string', 'enum': ['json', 'ndjson', 'csv', 'tsv', 'xml', 'yaml', 'xlsx', 'parquet'], 'default': 'json'}}
_PAGE_PARAMS = [
    {'name': 'page', 'in': 'query', 'schema': {'type': 'integer', 'minimum': 1, 'default': 1}},
    {'name': 'page_size', 'in': 'query', 'schema': {'type': 'integer', 'minimum': 1, 'default': 10},
     'description': 'Upper limit is QUERYAPIGATE_MAX_PAGE_SIZE (default 1000).'},
    {'name': 'timeout', 'in': 'query', 'schema': {'type': 'number', 'minimum': 0, 'exclusiveMinimum': True},
     'description': 'Seconds the query may run before it is cancelled (504). Can lower, never raise, the server '
                    'limit QUERYAPIGATE_QUERY_TIMEOUT (default 30; 0 disables the server limit).'},
    {'name': 'stream', 'in': 'query', 'schema': {'type': 'boolean', 'default': False},
     'description': 'The whole result, written as rows arrive rather than one page - csv, tsv, ndjson or parquet '
                    '(QUERYAPIGATE_STREAM_MAX_ROWS caps it).'},
]
_ROWS = {'description': 'The requested page. Header X-Has-More says whether another page follows.',
         'headers': {'X-Page': {'schema': {'type': 'integer'}}, 'X-Page-Size': {'schema': {'type': 'integer'}},
                     'X-Has-More': {'schema': {'type': 'string', 'enum': ['true', 'false']}}},
         'content': {'application/json': {'schema': {'type': 'array', 'items': {'type': 'object'}}},
                     **{mimetype: {'schema': {'type': 'string'}} for mimetype in (
                         'application/x-ndjson', 'text/csv', 'text/tab-separated-values', 'application/xml',
                         'application/x-yaml')},
                     **{mimetype: {'schema': {'type': 'string', 'format': 'binary'}} for mimetype in (
                         'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                         'application/vnd.apache.parquet')}}}
_ERRORS = {c: {'$ref': '#/components/responses/Error'} for c in ('400', '401', '403', '404', '429', '500', '504')}
_QUERY_ENTRY_SCHEMA = {'oneOf': [
    {'type': 'string', 'description': 'A saved-query name - read access only.'},
    {'type': 'object', 'description': 'Read access, plus write access to this one query specifically.',
     'properties': {'name': {'type': 'string'}, 'allow_writes': {'type': 'boolean'}}, 'required': ['name']}]}


def _object_schema(properties, required=()):
    """An object schema; OpenAPI 3.0 forbids an empty ``required`` list, so it is only included when non-empty."""
    schema = {'type': 'object', 'properties': properties}
    if required:
        schema['required'] = list(required)
    return schema


def _body(properties, required):
    return {'required': True, 'content': {'application/json': {'schema': _object_schema(properties, required)}}}


_EXEC_PROPS = {
    'connection_name': {'type': 'string'},
    'format': {'type': 'string'},
    'params': {'type': 'object', 'description': 'Values for :name (bound) and {name} (text) parameters.'},
    'placeholders': {'type': 'object', 'deprecated': True,
                     'description': 'Deprecated since 1.0.0, may be removed in 2.0.0: the same as params.'},
    'version': {'type': 'integer', 'description': 'Saved version to run (default: the published one).'},
    'timeout': {'type': 'number', 'description': 'Seconds the query may run - as the timeout query argument.'},
}


@functools.cache
def operation_ids():
    """{(path, method): operationId} for every route the server answers - its Flask endpoint's function name
    (`v1.create_connection` is `create_connection`), with the blueprint before it where two share a name
    (`api_connection_schema`, `v1_connection_schema`), and `_post` after a second method of one function; a trailing
    `_endpoint` dropped, the sign-in routes' as `auth_...`, and `publish_query`/`unpublish_query` (rc1, B18:
    there were none, and adding them later would rename every generated client's methods). Read from the blueprints
    registered on a bare app, so building the document needs no server; covered by the compatibility promise."""
    from flask import Flask

    from . import app, jobs, sso, v1
    bare = Flask(__name__)
    for blueprint in (app.bp, v1.bp, sso.bp, jobs.bp):
        bare.register_blueprint(blueprint)
    routes = []
    for rule in bare.url_map.iter_rules():
        if rule.endpoint == 'static':
            continue
        path = re.sub(r'<[^>]+>', '{}', rule.rule)  # matched whatever the document names a path parameter
        blueprint, function = rule.endpoint.split('.', 1)
        function = _RENAMED.get(function, function.removesuffix('_endpoint'))
        if blueprint == 'auth':
            function = 'auth_' + function  # session, login, callback: the Console's sign-in, said so
        for number, method in enumerate(sorted(rule.methods - {'HEAD', 'OPTIONS'}, key=_METHOD_ORDER.index)):
            routes.append((path, method.lower(), blueprint, function + ('_post' if number else '')))
    blueprints = {}
    for _path, _method, blueprint, function in routes:
        blueprints.setdefault(function, set()).add(blueprint)
    return {(path, method): f'{blueprint}_{function}' if len(blueprints[function]) > 1 else function
            for path, method, blueprint, function in routes}


_METHOD_ORDER = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
_RENAMED = {'publish': 'publish_query', 'unpublish': 'unpublish_query'}  # what they act on, in the name


_CURSOR_PARAM = {'name': 'cursor', 'in': 'query', 'schema': {'type': 'string'},
                 'description': "The page after the one whose X-Next-Cursor this is - this query pages by its keyset's "
                                'order. Not with page.'}
_CURSOR_HEADERS = {
    'X-Next-Cursor': {'schema': {'type': 'string'},
                      'description': 'While more rows follow: send it back as ?cursor= for the next page.'},
    'Link': {'schema': {'type': 'string'}, 'description': 'The next page\'s URL, as <...>; rel="next".'},
}


def _rows(row_ref, cursor=False):
    """_ROWS, its JSON rows typed by a saved query's row schema (ADR 0034) when its columns are known - and, for a
    query paged by its keyset, the cursor headers."""
    rows = _ROWS if not cursor else {**_ROWS, 'headers': {**_ROWS['headers'], **_CURSOR_HEADERS}}
    if row_ref is None:
        return rows
    content = {**rows['content'], 'application/json': {'schema': {'type': 'array', 'items': {'$ref': row_ref}}}}
    return {**rows, 'content': content}


def _saved_query_paths(queries, taken=frozenset()):
    """One documented endpoint per saved query, with its declared parameters and rules - and its typed row, as
    ({path: item}, {schema name: row schema}). Its operationId is `run_` and its name, never one of ``taken`` - the
    fixed operations' (operation_ids()) - which keep theirs whatever is saved. Its row schema is `<operationId>_row`."""
    paths, schemas, seen = {}, {}, set(taken)
    for query in queries:
        name = query['name']
        has_default_connection = bool(query.get('connection_name'))
        properties, required, query_params = {}, [], []
        for param, spec in query['parameters'].items():
            schema = json_schema(spec)
            entry = {'name': param, 'in': 'query', 'required': spec['required'], 'schema': schema}
            if spec['description']:
                entry['description'] = spec['description']
            query_params.append(entry)
            properties[param] = {**schema, **({'description': spec['description']} if spec['description'] else {})}
            if spec['required']:
                required.append(param)
        connection = {'name': 'connection_name', 'in': 'query', 'required': not has_default_connection,
                      'schema': {'type': 'string', **({'default': query['connection_name']}
                                                      if has_default_connection else {})}}
        paging = [*_PAGE_PARAMS, _CURSOR_PARAM] if query.get('keyset') else _PAGE_PARAMS
        common = [connection, {'name': 'version', 'in': 'query', 'schema': {'type': 'integer'},
                               'description': f"Saved version to run (default: the published one, "
                                              f"{query['version']})."},
                  _FORMAT_PARAM, *paging]
        summary = query.get('description') or f'Run the saved query {name}'
        tags = query.get('tags')
        detail = f"Runs version {query['version']} of the saved query '{name}'."
        if tags:
            detail += ' Tags: ' + (tags if isinstance(tags, str) else ', '.join(map(str, tags))) + '.'
        on_its_way_out = query.get('lifecycle')
        if on_its_way_out:  # lifecycle.py: its operations are marked, so a generated client warns where it's called
            from . import lifecycle
            detail = f'**{lifecycle.note(on_its_way_out)}** {detail}'
        operation_id = 'run_' + re.sub(r'\W', '_', name)
        while operation_id in seen:
            operation_id += '_'
        seen.add(operation_id)
        row_ref = None
        if query.get('row_schema'):
            schemas[operation_id + '_row'] = query['row_schema']
            row_ref = f'#/components/schemas/{operation_id}_row'
        body_properties = {'params': _object_schema(properties, required),
                           'connection_name': connection['schema'], 'version': {'type': 'integer'},
                           'format': {'type': 'string'}, 'timeout': {'type': 'number'}}
        rows = _rows(row_ref, cursor=bool(query.get('keyset')))
        paths['/q/' + quote(name, safe='')] = {
            'get': {'summary': summary, 'description': detail, 'tags': ['Saved queries (live)'],
                    'operationId': operation_id, 'parameters': [*query_params, *common],
                    'responses': {'200': rows, **_ERRORS}},
            'post': {'summary': summary + ' (parameters in a JSON body)', 'description': detail,
                     'tags': ['Saved queries (live)'], 'operationId': operation_id + '_post',
                     'parameters': [_FORMAT_PARAM, *paging],
                     'requestBody': {'required': bool(required), 'content': {'application/json': {
                         'schema': _object_schema(body_properties)}}},
                     'responses': {'200': rows, **_ERRORS}},
        }
        if on_its_way_out:
            for operation in paths['/q/' + quote(name, safe='')].values():
                operation['deprecated'] = True
    return paths, schemas


def build_spec(version, saved_queries=None, jwt=None):
    """`jwt` (default: whether JWT is configured) adds the BearerAuth scheme - pinned by dump() so the committed
    copy never depends on the environment it was generated in."""
    if jwt is None:
        jwt = config.jwt_enabled()
    spec = {
        'openapi': '3.0.3',
        'info': {'title': 'QueryAPIGate', 'version': version,
                 'description': 'Run SQL against configured databases and get the results back over HTTP.'},
        'components': {
            'securitySchemes': {'ApiKey': {'type': 'apiKey', 'in': 'header', 'name': 'X-API-Key'},
                                **({'BearerAuth': {'type': 'http', 'scheme': 'bearer', 'bearerFormat': 'JWT',
                                                   'description': "A signed-in user's token (see jwtauth.py)"}}
                                   if jwt else {})},
            'responses': {'Error': {'description': 'Error', 'content': {
                'application/json': {'schema': {'$ref': '#/components/schemas/V1Error'}},  # one shape (errors.py)
                # RFC 9457, for a client that asks in Accept (problem.py)
                'application/problem+json': {'schema': {'$ref': '#/components/schemas/ProblemDetails'}}}}},
        },
        'security': [{}, {'ApiKey': []}, *([{'BearerAuth': []}] if jwt else [])],
        'paths': {
            '/execute_sql': {'post': {
                'summary': 'Execute SQL', 'tags': ['Query'],
                'parameters': [_FORMAT_PARAM, *_PAGE_PARAMS],
                'requestBody': _body({'sql': {'type': 'string'}, 'connection_name': {'type': 'string'},
                                      'params': {'type': 'object', 'additionalProperties': True,
                                                 'description': 'Values for :name bound parameters.'},
                                      'mask': {'type': 'array', 'items': {'$ref': '#/components/schemas/MaskRule'},
                                               'description': 'Ad-hoc column-masking rules for this result (ADR 0005), '
                                                              "e.g. previewing a query's mask - unioned with the "
                                                              "caller's own key mask."},
                                      'database': {'type': 'string', 'description':
                                          'Run against a different database on the same server than this '
                                          "connection's own configured one (admin only - 403 for a scoped "
                                          'key, even one already granted this connection).'}},
                                     ['sql', 'connection_name']),
                'responses': {'200': _ROWS, **_ERRORS}}},
            '/execute_mongo': {'post': {
                'summary': 'Run a Mongo find() query - read-only (BACKLOG #36: find-only for now)',
                'tags': ['Query'],
                'parameters': [_FORMAT_PARAM, *_PAGE_PARAMS],
                'requestBody': _body({'collection': {'type': 'string'}, 'connection_name': {'type': 'string'},
                                      'filter': {'type': 'object', 'description':
                                          'A find() filter document. ":name" string leaves are bound '
                                          'parameters, filled from params.'},
                                      'projection': {'type': 'object'}, 'sort': {'type': 'object'},
                                      'params': {'type': 'object',
                                                 'description': 'Values for :name bound parameters.'}},
                                     ['collection', 'connection_name']),
                'responses': {'200': _ROWS, **_ERRORS}}},
            '/q/{name}': {
                'parameters': [{'name': 'name', 'in': 'path', 'required': True, 'schema': {'type': 'string'}}],
                'get': {'summary': 'Run a saved query; extra query-string arguments become parameters',
                        'tags': ['Saved queries'],
                        'parameters': [_FORMAT_PARAM, *_PAGE_PARAMS,
                                       {'name': 'connection_name', 'in': 'query', 'schema': {'type': 'string'}},
                                       {'name': 'version', 'in': 'query', 'schema': {'type': 'integer'}}],
                        'responses': {'200': _ROWS, **_ERRORS}},
                'post': {'summary': 'Run a saved query with a JSON body of parameters', 'tags': ['Saved queries'],
                         'parameters': [_FORMAT_PARAM, *_PAGE_PARAMS],
                         'requestBody': {**_body(_EXEC_PROPS, []), 'required': False},  # no body: no params
                         'responses': {'200': _ROWS, **_ERRORS}}},
            '/events': {'get': {
                'summary': 'Live events (Server-Sent Events)', 'tags': ['Saved queries'],
                'description': 'One `data: {...}` line per event as it happens - today a run, `query.run`, of a '
                    'saved query or of ad-hoc SQL - what keeps the admin UI\'s Home screen live. Any authenticated '
                    'key may connect: the admin key sees every event; a scoped key sees only the runs it made '
                    'itself (its own personal activity feed, filtered by API key name). The filters narrow that, '
                    'never widen it; they combine with AND.',
                'parameters': [
                    {'name': 'type', 'in': 'query', 'required': False, 'schema': {'type': 'string'},
                     'description': 'Only events of this type, e.g. query.run.'},
                    {'name': 'kind', 'in': 'query', 'required': False,
                     'schema': {'type': 'string', 'enum': ['saved', 'adhoc']},
                     'description': 'Only runs of a saved query, or only ad-hoc SQL.'},
                    {'name': 'query', 'in': 'query', 'required': False, 'schema': {'type': 'string'},
                     'description': 'Only runs of this saved query.'},
                    {'name': 'connection', 'in': 'query', 'required': False, 'schema': {'type': 'string'},
                     'description': 'Only runs on this connection.'},
                    {'name': 'status', 'in': 'query', 'required': False,
                     'schema': {'type': 'string', 'enum': ['success', 'error']},
                     'description': 'Only runs that succeeded, or only runs that failed.'}],
                'responses': {'200': {'description': 'text/event-stream of events',
                                      'content': {'text/event-stream': {'schema': {'type': 'string'}}}},
                             **_ERRORS}}},
            '/ingest/cdc/{source}': {'post': {
                'summary': "Debezium Server's changes, for live queries", 'tags': ['Saved queries'],
                'description': "Debezium Server's HTTP sink posts its change events here - one, or a batch - signed "
                    "with Standard Webhooks using the source's secret (/api/v1/cdc-sources, or "
                    'QUERYAPIGATE_CDC_SOURCES); outside the `default` workspace, at '
                    '/w/{workspace}/ingest/cdc/{source}. No API key or token is accepted; an unknown source and a '
                    'bad signature both answer 404 `cdc_source_not_found`. The changes are reduced to the tables '
                    'they touched and stored as one '
                    '`table.changed` event, with no row data, before the 204; live queries reading those tables '
                    'are re-run. Only with QUERYAPIGATE_LIVE_QUERIES on.',
                'security': [],
                'parameters': [{'name': 'source', 'in': 'path', 'required': True, 'schema': {'type': 'string'}}],
                'requestBody': {'required': True, 'content': {'application/json': {'schema': {}}}},
                'responses': {'204': {'description': 'Stored'}, **_ERRORS}}},
            '/connections/{name}/schema': {'get': {
                'summary': "List a connection's tables/views and their columns", 'tags': ['Connections'],
                'description': "'database' browses a different database on the same server than the "
                    "connection's own configured one (admin only; a scoped key gets 403 on it, even one "
                    "granted this connection) - Run SQL's own database picker, not a new grant.",
                'parameters': [{'name': 'name', 'in': 'path', 'required': True, 'schema': {'type': 'string'}},
                               {'name': 'database', 'in': 'query', 'required': False, 'schema': {'type': 'string'}}],
                'responses': {'200': {'description': 'Tables and columns', 'content': {'application/json': {
                    'schema': {'type': 'object', 'properties': {
                        'tables': {'type': 'array', 'items': {'type': 'object', 'properties': {
                            'name': {'type': 'string'}, 'type': {'type': 'string', 'enum': ['table', 'view']},
                            'columns': {'type': 'array', 'items': {'type': 'object', 'properties': {
                                'name': {'type': 'string'}, 'type': {'type': 'string'},
                                'nullable': {'type': 'boolean'}, 'position': {'type': 'integer'}}}}}}},
                        'truncated': {'type': 'boolean', 'description':
                            f'True if the schema has more than {schema.ROW_CAP} columns and was cut off.'}}}}}},
                    **_ERRORS}}},
            '/connections/{name}/table_ddl': {'get': {
                'summary': "A table's real CREATE TABLE text", 'tags': ['Connections'],
                'description': "Only 'mysql', 'sqlite' and 'clickhouse' connections support this - "
                    "Postgres has no single-statement DDL dump, H2/DuckDB are unverified here, and Mongo "
                    "has no DDL at all. 'database' is the same admin-only database-override as the schema "
                    "endpoint above.",
                'parameters': [{'name': 'name', 'in': 'path', 'required': True, 'schema': {'type': 'string'}},
                               {'name': 'table', 'in': 'query', 'required': True, 'schema': {'type': 'string'}},
                               {'name': 'database', 'in': 'query', 'required': False, 'schema': {'type': 'string'}}],
                'responses': {'200': {'description': 'The real CREATE TABLE text', 'content': {'application/json': {
                    'schema': {'type': 'object', 'properties': {'ddl': {'type': 'string'}}}}}},
                    **_ERRORS}}},
            '/catalog': {'get': {
                'summary': 'Every saved query this caller can reach, and the terms it is offered under',
                'tags': ['Saved queries'],
                'description': 'Not just what /openapi.json already documents (parameters, description, '
                    'connection) but the governance half it has no field for: whether a response can be '
                    'cached and for how long, whether this specific caller can write through this query '
                    '(may differ per query - see per-query write curation under Authentication and '
                    'permissions), and this caller\'s own rate limit alongside the server-wide one. Scoped '
                    'the same way /openapi.json already scopes its saved-query list - a query this caller '
                    'cannot reach through /q/<name> is never listed here either. Requires authentication '
                    'like any other functional endpoint (unlike /openapi.json, this is never public), since '
                    'the whole point is answering "what can *I* use."',
                'responses': {'200': {'description': 'Reachable queries and this caller\'s own terms',
                    'content': {'application/json': {'schema': {'type': 'object', 'properties': {
                        'queries': {'type': 'array', 'items': {'type': 'object', 'properties': {
                            'name': {'type': 'string'}, 'version': {'type': 'integer'},
                            'description': {'type': 'string'}, 'tags': {'type': 'array', 'items':
                                {'type': 'string'}}, 'connection_name': {'type': 'string'},
                            'parameters': {'type': 'object'},
                            'cache_ttl': {'type': 'integer', 'nullable': True, 'description':
                                'Seconds a response may be served from cache, or null when uncached.'},
                            'can_write': {'type': 'boolean', 'description':
                                'Whether this caller specifically can write through this query.'},
                            'deprecated': {'type': 'string', 'format': 'date', 'nullable': True, 'description':
                                'When the query was deprecated, or null.'},
                            'sunset': {'type': 'string', 'format': 'date', 'nullable': True, 'description':
                                'When it stops answering (410 query_sunset from then on), or null.'},
                            'successor': {'type': 'string', 'nullable': True, 'description':
                                'What to use instead, or null.'},
                            'columns': {'type': 'array', 'description':
                                'Its result columns as this caller gets them - their masking applied - with their '
                                'kinds (ADR 0034, experimental); empty until the query is described.',
                                'items': {'type': 'object', 'properties': {
                                    'name': {'type': 'string'}, 'kind': {'type': 'string'},
                                    'db_type': {'type': 'string', 'nullable': True},
                                    'nullable': {'type': 'boolean'},
                                    'description': {'type': 'string', 'nullable': True}}}},
                            'masking': {'type': 'object', 'description':
                                'Only for a caller with column-masking rules: the result columns it gets masked, and '
                                'how - or, in refused, why its rules would refuse this query (experimental).',
                                'properties': {
                                    'masked': {'type': 'array', 'items': {'type': 'object', 'properties': {
                                        'column': {'type': 'string'}, 'action': {'type': 'string'}}}},
                                    'refused': {'type': 'string', 'nullable': True}}}}}},
                        'caller': {'type': 'object', 'properties': {
                            'name': {'type': 'string', 'nullable': True},
                            'admin': {'type': 'boolean'}, 'allow_writes': {'type': 'boolean'},
                            'allowed_write_ops': {'type': 'array', 'items': {'type': 'string'}, 'nullable': True},
                            'mask': {'type': 'array', 'nullable': True, 'items': {'type': 'object'},
                                     'description': "This caller's column-masking rules, or null for none."},
                            'rate_limit': {'type': 'string', 'nullable': True, 'description':
                                'This caller\'s own additional limit, e.g. "100/minute", or null when it has '
                                'none of its own.'},
                            'server_rate_limit': {'type': 'string', 'nullable': True, 'description':
                                'QUERYAPIGATE_RATE_LIMIT, checked in addition to rate_limit above, or null when '
                                'the server has no limit configured.'}}}}}}}}, **_ERRORS}}},
            '/health': {'get': {'summary': 'Liveness check', 'tags': ['Service'],
                                'responses': {'200': {'description': 'OK', 'content': {'application/json': {
                                    'schema': {'type': 'object', 'required': ['status', 'version'], 'properties': {
                                        'status': {'type': 'string', 'enum': ['ok']},
                                        'version': {'type': 'string', 'description': 'Server version.'},
                                        'time_zone': {'type': 'string', 'nullable': True, 'description':
                                                      "IANA name of the zone the server's timestamps are in, where "
                                                      'it can tell (e.g. Asia/Kolkata).'},
                                        'utc_offset': {'type': 'string', 'description':
                                                       "That zone's current UTC offset, e.g. +05:30."}}}}}}}}},
            '/ready': {'get': {
                'summary': 'Readiness check', 'tags': ['Service'],
                'description': 'Whether this instance can serve: its metadata store answers. Redis, when set, is '
                               'reported but never fails it - everything that uses Redis falls back without it. For '
                               "a load balancer or a readinessProbe; /health is the liveness check.",
                'responses': {s: {'description': d, 'content': {'application/json': {'schema': {
                    'type': 'object', 'required': ['status', 'checks'], 'properties': {
                        'status': {'type': 'string', 'enum': e},
                        'checks': {'type': 'object', 'description': 'Each dependency checked: ok or failed.',
                                   'properties': {'metadata_store': {'type': 'string', 'enum': ['ok', 'failed']},
                                                  'redis': {'type': 'string', 'enum': ['ok', 'failed']}}}}}}}}
                    for s, d, e in (('200', 'Ready (or degraded: Redis is down, and the instance still serves)',
                                     ['ready', 'degraded']),
                                    ('503', 'Not ready: the metadata store did not answer', ['not_ready']))}}},
            '/auth/sso/login': {'get': {
                'summary': "Console sign-in through SSO: redirects to the identity provider (ADR 0007)",
                'tags': ['Console sign-in'], 'security': [],
                'parameters': [{'name': 'next', 'in': 'query', 'required': False, 'schema': {'type': 'string'},
                                'description': 'The Console page to land on - only ever a /console/ path.'}],
                'responses': {'302': {'description': "To the provider's sign-in"},
                              '404': {'description': 'SSO is not configured'}}}},
            '/auth/sso/callback': {'get': {
                'summary': 'Where the identity provider sends the person back: starts a Console session',
                'tags': ['Console sign-in'], 'security': [],
                'responses': {'302': {'description': 'To the Console - signed in, or with sso_error saying why not'},
                              '404': {'description': 'SSO is not configured'}}}},
            '/auth/session': {'get': {
                'summary': "Whether SSO is on, and the Console session's administrator and CSRF token",
                'tags': ['Console sign-in'], 'security': [],
                'responses': {'200': {'description': 'OK', 'content': {'application/json': {'schema': {
                    'type': 'object', 'required': ['sso', 'signed_in', 'sso_only'], 'properties': {
                        'sso': {'type': 'boolean'}, 'signed_in': {'type': 'boolean'}, 'sso_only': {'type': 'boolean'},
                        'admin': {'type': 'string'}, 'role': {'type': 'string'},
                        'email': {'type': 'string', 'nullable': True}, 'expires_at': {'type': 'string'},
                        'csrf': {'type': 'string', 'description': 'Send as X-QAG-CSRF with every request the '
                                                                  'session cookie should authenticate.'}}}}}}}}},
            '/auth/sso/logout': {'post': {
                'summary': 'Ends the Console session (needs X-QAG-CSRF)', 'tags': ['Console sign-in'],
                'security': [],
                'responses': {'200': {'description': "Signed out; provider_sign_out is the provider's own sign-out, "
                                                     'where it has one', 'content': {'application/json': {'schema': {
                                                         'type': 'object', 'required': ['signed_out'],
                                                         'properties': {'signed_out': {'type': 'boolean'},
                                                                        'provider_sign_out': {'type': 'string',
                                                                                              'nullable': True}}}}}},
                              '401': {'description': 'Not signed in'}}}},
            '/metrics': {'get': {
                'summary': 'Prometheus text-format metrics: request/query counts and latencies, pool occupancy, '
                           'rate-limit rejections', 'tags': ['Service'],
                'responses': {'200': {'description': 'Metrics', 'content': {'text/plain': {'schema': {
                    'type': 'string'}}}}}}},
        },
    }
    # The Management API (/api/v1, ADR 0001) - fully described, responses included.
    spec['components']['schemas'] = dict(v1_spec.SCHEMAS)
    spec['paths'].update(v1_spec.PATHS)
    # The legacy saved-query management routes /api/v1/queries replaces: still working, marked deprecated.
    for path, entry in deprecations.ROUTES.items():  # on their way out (deprecations.py)
        for method, operation in list(spec['paths'][path].items()):
            spec['paths'][path] = {**spec['paths'][path], method: {
                **operation, 'deprecated': True,
                'description': (f"**Deprecated** since {entry['since']} - use `{entry['successor']}`; may be removed "
                                f"in {entry['removal']}. " + operation.get('description', '')).strip()}}
    # Outside the compatibility promise (experimental.py, BACKLOG #64): flagged for tools, and said for people.
    for method, path in experimental.OPERATIONS:
        # Copies: the operations are module-level dicts (v1_spec.PATHS) shared by every build of this document
        operation = dict(spec['paths'][path][method])
        operation['x-experimental'] = True
        operation['description'] = ('**Experimental** - may change in any minor release, noted in the changelog. '
                                    + operation.get('description', '')).strip()
        spec['paths'][path] = {**spec['paths'][path], method: operation}
    for path in [p for p in spec['paths'] if p.startswith('/auth/')]:  # rc1 (C6): the Console's, not the API's
        spec['paths'][path] = {method: {**operation, 'x-internal': True, 'description': (
            "**The Console's own sign-in** - outside the compatibility promise: it may change in any release. "
            + operation.get('description', '')).strip()} for method, operation in spec['paths'][path].items()}
    ids = operation_ids()
    for path, item in list(spec['paths'].items()):  # copies, as above: v1_spec.PATHS' items are shared
        route = re.sub(r'\{[^}]+\}', '{}', path)
        spec['paths'][path] = {method: {**operation, 'operationId': ids[(route, method)]}
                               if (route, method) in ids else operation for method, operation in item.items()}
    if saved_queries:
        paths, schemas = _saved_query_paths(saved_queries, frozenset(ids.values()))
        spec['paths'].update(paths)
        spec['components'].setdefault('schemas', {}).update(schemas)
        spec['tags'] = [{'name': 'Saved queries (live)',
                         'description': 'One endpoint per saved query, generated from its published version: its '
                                        'declared parameters and their rules, and its default connection.'}]
    return spec


# /docs is where people type their API key, so what it loads is pinned (ADR 0010): one exact Swagger UI release, each
# file with its Subresource Integrity hash - a changed file is refused by the browser - and a CSP naming exactly those.
# Change the version and the hashes together; tests/test_security_headers.py checks the hashes against the CDN.
# 5.33.0's files are identical to the npm package's (checked when pinned, 2026-10-11).
SWAGGER_UI_VERSION = '5.33.0'
SWAGGER_UI_BASE = f'https://cdn.jsdelivr.net/npm/swagger-ui-dist@{SWAGGER_UI_VERSION}/'
SWAGGER_UI_FILES = {
    'swagger-ui.css': 'sha384-Ov4/wv3j2bmct8cDc5X4ngJZohVPzEmc6uDPH8WeljUxO5vtoykvMEfbu9Vh6RaW',
    'swagger-ui-bundle.js': 'sha384-YDALVcy8kj8yltLBVi1vBiBAUqdxvus673gM8XKwiy6aDUJFXivF/KCufekjYbVf',
}

_DOCS_SCRIPT = """
  var stored = '';
  try { stored = sessionStorage.getItem('queryapigate-key') || ''; } catch (e) {}
  document.getElementById('key').value = stored;
  document.getElementById('save-key').onclick = function () {
    try { sessionStorage.setItem('queryapigate-key', document.getElementById('key').value); } catch (e) {}
    location.reload();
  };
  SwaggerUIBundle({
    url: 'openapi.json', dom_id: '#ui', validatorUrl: null,
    requestInterceptor: function (req) { if (stored) { req.headers['X-API-Key'] = stored; } return req; }
  });
"""


def _sri(name):
    return f'integrity="{SWAGGER_UI_FILES[name]}" crossorigin="anonymous"'


def _script_hash(text):
    import base64
    import hashlib
    return "'sha256-" + base64.b64encode(hashlib.sha256(text.encode()).digest()).decode() + "'"


# Swagger UI sets inline style attributes, so styles need 'unsafe-inline'; scripts are only the pinned bundle and
# this page's own script, by hash. Requests ("Try it out", openapi.json) go to this server only.
DOCS_CSP = (f"default-src 'none'; script-src {SWAGGER_UI_BASE}swagger-ui-bundle.js {_script_hash(_DOCS_SCRIPT)}; "
            f"style-src {SWAGGER_UI_BASE}swagger-ui.css 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; "
            "base-uri 'none'; form-action 'none'; frame-ancestors 'none'")

DOCS_HTML = f"""<!doctype html>
<html><head><meta charset="utf-8"><title>QueryAPIGate docs</title>
<link rel="stylesheet" href="{SWAGGER_UI_BASE}swagger-ui.css" {_sri('swagger-ui.css')}>
<style>
  body {{ margin: 0; font-family: sans-serif; }}
  #key-bar {{ padding: 8px 16px; background: #f4f4f4; border-bottom: 1px solid #ddd; font-size: 14px; }}
  #key-bar input {{ width: 260px; padding: 4px; }}
</style></head>
<body>
<div id="key-bar">
  <a href="console/">Admin UI</a> &middot;
  API key (only needed if the server sets QUERYAPIGATE_API_KEY; it reveals your saved queries below and is
  sent with "Try it out" requests; kept for this browser tab only):
  <input id="key" type="password" autocomplete="off" placeholder="X-API-Key">
  <button id="save-key">Apply</button>
</div>
<div id="ui"></div>
<script src="{SWAGGER_UI_BASE}swagger-ui-bundle.js" {_sri('swagger-ui-bundle.js')}></script>
<script>{_DOCS_SCRIPT}</script></body></html>
"""


def dump():
    """The static API description (no saved queries, no environment-dependent parts, version pinned to "dev"),
    as stable, sorted JSON. frontend/openapi.json is this output, committed: the Console's TypeScript types are
    generated from it, so the frontend build needs no Python, and a test fails when the two drift apart.
    Regenerate it with:  python frontend/scripts/dump_openapi.py"""
    import json
    return json.dumps(build_spec('dev', jwt=False), indent=2, sort_keys=True) + '\n'
