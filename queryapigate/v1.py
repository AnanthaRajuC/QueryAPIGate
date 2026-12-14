"""The Management API, version 1: /api/v1/... (ADR 0001, BACKLOG #72).

A versioned, resource-oriented interface to QueryAPIGate's own configuration - built for the Console, and usable
by anything else (scripts, Terraform, GitOps, other platforms). The legacy routes it replaced were removed in 0.15.
Conventions, the same on every resource:

- Administrators only (it manages the server's configuration): each operation is allowed to the roles whose
  capabilities include it (adminroles.py, ADR 0003) - `403 admin_only` for any other caller, `403 role_forbidden`
  for an administrator whose role can't.
- Every error carries a stable machine-readable `code` alongside the human `error` message (BACKLOG #69).
- A resource that can be edited returns an `ETag`; a change may send `If-Match` and gets 412 if the resource changed
  since it was read, so two admins can't silently overwrite each other's work.
- Every response shape is described in /openapi.json (v1_spec.py) and checked against it by the tests.

Routes here translate HTTP to services/ calls and back; the meaning of each operation lives in the service.
"""
import json
import re
from datetime import datetime

from flask import Blueprint, Response, current_app, g, jsonify, request

from . import (
    adminroles,
    alerts,
    collection_admin,
    compression,
    config,
    descriptions,
    exports,
    history,
    instances,
    runcounts,
    schema,
    scope,
    sqlflow,
    store,
    usage,
)
from .app import caller_key_name, get_int, get_json_body
from .db import DEFAULT_WORKSPACE
from .errors import ApiError
from .services import access, administrators, audit, collections, connections, mcp, queries
from .services import cdc_sources as cdc_source_service
from .services import descriptions as description_service
from .services import destinations as destination_service
from .services import exports as export_service
from .services import webhooks as webhook_service
from .services import workspaces as workspace_service

bp = Blueprint('v1', __name__, url_prefix='/api/v1')


@bp.before_request
def admin_only():
    """Administrators only, each operation to the roles whose capabilities include it (adminroles.py) - and with
    QUERYAPIGATE_CONFIG_LOCKED, nothing a configuration file manages changed but through a file (ADR 0014)."""
    adminroles.authorize(g.permission, request.endpoint)
    from . import configcode
    configcode.refuse_if_locked(request.endpoint, request.view_args, request.get_json(silent=True))


@bp.after_request
def forget_what_was_deleted(response):
    """What the API deleted, no configuration file manages any more (ADR 0014)."""
    if request.method == 'DELETE' and 200 <= response.status_code < 300:
        from . import configcode
        configcode.forget_deleted(request.endpoint, request.view_args)
    return response


# Timestamps, as RFC 3339 with the server's offset (rc1, B7): the store keeps its local wall-clock time,
# 2026-11-22 12:03:10, which named no zone - a client had to ask /health for it. Converted on the way out, under the
# keys that hold one; a date (a key's expires_at) stays a date. Not inside what callers wrote - a run's parameters, an
# export's watermark, a write's arguments - nor a cached body or a Postman file, served as they are.
_LOCAL_TIME = re.compile(r'^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?$')
_TIME_KEYS = frozenset({'timestamp', 'last_seen', 'since', 'until'})
_THEIRS = frozenset({'params', 'parameters', 'arguments', 'result', 'watermark', 'example', 'default', 'options',
                     'mongo', 'columns', 'body', 'values'})
_AS_SERVED = frozenset({'v1.get_cache_entry', 'v1.collection_postman'})


def rfc3339(value):
    """A stored local time as RFC 3339 with the offset it had then: '2026-11-22T12:03:10+05:30'."""
    return datetime.fromisoformat(value.replace(' ', 'T')).astimezone().isoformat()


def _with_offsets(value):
    if isinstance(value, dict):
        return {k: (rfc3339(v) if isinstance(v, str) and (k.endswith(('_at', '_until')) or k in _TIME_KEYS)
                    and _LOCAL_TIME.match(v)
                    else v if k in _THEIRS else _with_offsets(v)) for k, v in value.items()}
    if isinstance(value, list):
        return [_with_offsets(v) for v in value]
    return value


@bp.after_request
def timestamps_with_offsets(response):
    if response.mimetype != 'application/json' or response.direct_passthrough or request.endpoint in _AS_SERVED:
        return response
    data = response.get_data()
    if not data:
        return response
    body = json.loads(data)
    response.set_data(current_app.json.response(_with_offsets(body)).get_data())
    return response


def _check_if_match(content):
    expected = request.headers.get('If-Match')
    if expected and not compression.etag_matches(expected, queries.etag(content)):
        raise ApiError('This query changed since you loaded it - reload it and try again', 412,
                       code='precondition_failed')


def _detail_response(name, status=200, plan_check=None):
    name, content = queries.load(name)
    detail = queries.to_detail(name, content)
    if plan_check is not None:  # a version just published, its plan checked (plancheck.at_publish())
        detail['plan_check'] = plan_check
    response = jsonify(detail)
    response.headers['ETag'] = queries.etag(content)
    return response, status


@bp.route('/me', methods=['GET'])
def me():
    """Who the caller is: name, role, what that role may do, and how they authenticated."""
    permission = g.permission
    return jsonify({'name': permission.name, 'role': permission.role, 'via': permission.via,
                    'capabilities': adminroles.capabilities(permission.role, permission.server_wide),
                    'data_access': permission.role in adminroles.DATA_ROLES,
                    'workspace': permission.workspace, 'server_wide': permission.server_wide,
                    'workspaces': permission.memberships or {}}), 200


# --------------------------------------------------------------------------------------
# Queries
# --------------------------------------------------------------------------------------

@bp.route('/queries', methods=['GET'])
def list_queries():
    args = request.args
    items = queries.list_queries(collection=args.get('collection'), connection=args.get('connection'),
                                 search=args.get('search'), status=args.get('status'))
    return jsonify({'items': items}), 200


@bp.route('/queries', methods=['POST'])
def create_query():
    data = get_json_body()
    number = queries.create(data, caller_key_name(), permission=g.permission)
    return _detail_response(data['name'], 201, _checked_if_published(data['name'], number, data))


@bp.route('/queries/validate', methods=['POST'])
def validate_query():
    return jsonify(queries.validate(get_json_body(), caller_key_name())), 200


@bp.route('/queries/<name>', methods=['GET'])
def get_query(name):
    return _detail_response(name)


@bp.route('/queries/<name>', methods=['PATCH'])
def update_query(name):
    """Query-level fields - today only `collection` (null removes it from any). Versions are immutable apart
    from their cache_ttl; anything else changes by adding a version."""
    name, content = queries.load(name)
    _check_if_match(content)
    data = get_json_body()
    unknown = sorted(set(data) - {'collection'})
    if unknown:
        raise ApiError(f"Only 'collection' can be changed on a query (unknown: {', '.join(unknown)}) - change "
                       'anything else by adding a version', code='unknown_field')
    if 'collection' in data:
        if data['collection'] is not None:
            store.validate_collection_name(data['collection'])
        access = collection_admin.access_change(store.read_collection(content), data['collection'])
        adminroles.require_to_widen_access(g.permission, {k: v['gain'] for k, v in access.items()},
                                           f"Moving '{name}' to collection '{data['collection']}'")
        previous = store.set_collection(name, data['collection'])
        if previous != data['collection']:
            store.record_audit(caller_key_name(), 'move_query', name,
                               {'collection': {'from': previous, 'to': data['collection']},
                                **collection_admin.audited_access(access)})
    return _detail_response(name)


@bp.route('/queries/<name>', methods=['DELETE'])
def delete_query(name):
    name, content = queries.load(name)
    _check_if_match(content)
    store.delete_saved(name)
    store.record_audit(caller_key_name(), 'delete_query', name, None)
    return '', 204


@bp.route('/queries/<name>/versions', methods=['POST'])
def add_version(name):
    name, content = queries.load(name)
    _check_if_match(content)
    data = get_json_body()
    number = queries.add_version(name, data, caller_key_name())
    return _detail_response(name, 201, _checked_if_published(name, number, data))


@bp.route('/queries/<name>/versions/<int:version>', methods=['GET'])
def get_version(name, version):
    name, content = queries.load(name)
    data = content.get(str(version))
    if not isinstance(data, dict):
        raise ApiError(f'Version {version} not found', 404, code='version_not_found')
    return jsonify(queries.to_version(content, version, data)), 200


@bp.route('/queries/<name>/versions/<int:version>/flow', methods=['GET'])
def version_flow(name, version):
    """The tables and joins the version's SQL touches, the columns it reads, where its parameters are used, where
    each result column comes from, and its SQL formatted - best effort (sqlflow.describe_flow): a query that can't be
    analyzed (a Mongo query, an unsupported dialect, a parse failure) has an `error` and no tables, rather than
    failing."""
    name, content = queries.load(name)
    data = content.get(str(version))
    if not isinstance(data, dict):
        raise ApiError(f'Version {version} not found', 404, code='version_not_found')
    if isinstance(data.get('steps'), list):  # ADR 0040: each step's own, and what one takes from another
        connection = store.read_connections().get(data.get('connection_name') or '')
        return jsonify(sqlflow.describe_steps(data['steps'], connection['db'] if connection else None)), 200
    if data.get('query_type') == 'mongo' or not isinstance(data.get('sql_query'), str):
        return jsonify({'tables': [], 'sources': [], 'joins': [], 'formatted': None, **sqlflow.EMPTY_DETAIL,
                        'error': "SQL analysis isn't available for this query"}), 200
    connection = store.read_connections().get(data.get('connection_name') or '')
    return jsonify(sqlflow.describe_flow(data['sql_query'], connection['db'] if connection else None)), 200


@bp.route('/queries/<name>/versions/<int:version>/describe', methods=['POST'])
def describe_version(name, version):
    """Describe a version's result columns again (ADR 0034) - after an ALTER TABLE behind its SELECT *, or a describe
    that failed. Audited; answers the query, the version's result_columns as now described."""
    from . import resultcolumns
    name, content = queries.load(name)
    data = content.get(str(version))
    if not isinstance(data, dict):
        raise ApiError(f'Version {version} not found', 404, code='version_not_found')
    before = resultcolumns.load(name, version)
    record = resultcolumns.describe_version(name, version, data)
    store.record_audit(caller_key_name(), 'describe_query', name, {
        'version': version, 'error': record['error'],
        'changes': resultcolumns.compare(before, record)})
    return _detail_response(name)


@bp.route('/queries/<name>/versions/<int:version>/plan', methods=['POST'])
def check_plan(name, version):
    """Check a version's plan (plancheck.py, experimental): EXPLAIN on its connection - never the query itself - and
    what it says of full scans, big sorts and unused indexes. `?rows=` is the table size that counts as big (default
    10,000). Changes nothing, so it isn't audited; a database's own error is the answer's `error`."""
    from . import plancheck
    name, content = queries.load(name)
    data = content.get(str(version))
    if not isinstance(data, dict):
        raise ApiError(f'Version {version} not found', 404, code='version_not_found')
    rows = request.args.get('rows', str(plancheck.ROWS))
    if not rows.isdigit() or int(rows) < 1:
        raise ApiError('rows must be a whole number of at least 1', code='invalid_body')
    return jsonify({'query': name, 'version': version, **plancheck.check(data, int(rows))}), 200


@bp.route('/queries/<name>/versions/<int:version>', methods=['PATCH'])
def update_version(name, version):
    """A version's `cache_ttl` (null or 0 turns caching off), `mcp` (whether it's exposed as an MCP tool), the
    query's own limits (`max_concurrent`, `rate_limit`, `rate_limit_burst`; null clears one) and its lifecycle
    (`deprecated`, `sunset`, `successor`; lifecycle.py) and `record_parameters` (whether run history keeps each run's
    parameter values) - what changes in place. Everything else changes by adding a version."""
    name, content = queries.load(name)
    _check_if_match(content)
    data = get_json_body()
    in_place = ('cache_ttl', 'mcp', 'record_parameters', *queries.QUERY_LIMIT_FIELDS, *queries.LIFECYCLE_FIELDS)
    unknown = sorted(set(data) - set(in_place))
    if unknown:
        raise ApiError(f"Only {', '.join(in_place)} can be changed on a version (unknown: {', '.join(unknown)})",
                       code='unknown_field')
    if not isinstance(content.get(str(version)), dict):
        raise ApiError(f'Version {version} not found', 404, code='version_not_found')
    if 'cache_ttl' in data:
        from . import definitions
        definitions.validate_cache_ttl(data['cache_ttl'])
        store.set_cache_ttl(name, version, data['cache_ttl'])
        store.record_audit(caller_key_name(), 'set_cache_ttl', name,
                           {'version': version, 'cache_ttl': data['cache_ttl'] or None})
    if 'mcp' in data:
        if not isinstance(data['mcp'], bool):
            raise ApiError('mcp must be true or false', code='invalid_body')
        store.set_mcp(name, version, data['mcp'])
        store.record_audit(caller_key_name(), 'set_mcp', name, {'version': version, 'mcp': data['mcp']})
    if 'record_parameters' in data:
        if not isinstance(data['record_parameters'], bool):
            raise ApiError('record_parameters must be true or false', code='invalid_body')
        before = store.set_version_fields(name, version,
                                          lambda fields: {'record_parameters': True if data['record_parameters']
                                                          else None})
        if bool(before.get('record_parameters')) != data['record_parameters']:
            store.record_audit(caller_key_name(), 'set_record_parameters', name,
                               {'version': version, 'record_parameters': data['record_parameters']})
    given = {field: data[field] for field in queries.QUERY_LIMIT_FIELDS if field in data}
    if given:
        from . import definitions

        def change(fields):
            merged = {field: fields.get(field) for field in queries.QUERY_LIMIT_FIELDS} | given
            if 'rate_limit_burst' not in given and not merged['rate_limit']:
                merged['rate_limit_burst'] = None  # clearing the limit clears its burst, as on a key
            checked = definitions.validate_query_limits(merged)
            return {field: checked.get(field) for field in queries.QUERY_LIMIT_FIELDS}

        before = store.set_version_fields(name, version, change)
        after = queries.load(name)[1].get(str(version)) or {}
        changes = {field: {'from': before.get(field), 'to': after.get(field)} for field in queries.QUERY_LIMIT_FIELDS
                   if before.get(field) != after.get(field)}
        if changes:
            store.record_audit(caller_key_name(), 'set_query_limits', name, {'version': version, **changes})
    given = {field: data[field] for field in queries.LIFECYCLE_FIELDS if field in data}
    if given:
        from . import lifecycle

        def change_lifecycle(fields):
            merged = {field: fields.get(field) for field in queries.LIFECYCLE_FIELDS} | given
            if 'deprecated' in given and not given['deprecated'] and 'sunset' not in given:
                merged['sunset'] = merged['successor'] = None  # undeprecating clears the rest
            checked = lifecycle.validate(merged)
            return {field: checked.get(field) for field in queries.LIFECYCLE_FIELDS}

        before = store.set_version_fields(name, version, change_lifecycle)
        after = queries.load(name)[1].get(str(version)) or {}
        changes = {field: {'from': before.get(field), 'to': after.get(field)} for field in queries.LIFECYCLE_FIELDS
                   if before.get(field) != after.get(field)}
        if changes:
            store.record_audit(caller_key_name(), 'set_query_lifecycle', name, {'version': version, **changes})
    return _detail_response(name)


@bp.route('/queries/<name>/versions/<int:version>', methods=['DELETE'])
def delete_version(name, version):
    name, content = queries.load(name)
    _check_if_match(content)
    if not isinstance(content.get(str(version)), dict):
        raise ApiError(f'Version {version} not found', 404, code='version_not_found')
    store.delete_saved(name, version)
    store.record_audit(caller_key_name(), 'delete_query', name, {'version': version})
    if not store.saved_query_exists(name):
        return '', 204
    return _detail_response(name)


@bp.route('/queries/<name>/publish', methods=['POST'])
def publish(name):
    """Make a version the one served - newer (publish a draft) or older (roll back)."""
    name, content = queries.load(name)
    _check_if_match(content)
    data = get_json_body()
    queries.publish(name, data.get('version'), caller_key_name())
    return _detail_response(name, plan_check=_checked_if_published(name, data['version'], {'publish': True}))


def _checked_if_published(name, number, body):
    """The plan check of version ``number`` when ``body`` published it (plancheck.at_publish()), else None."""
    from . import plancheck
    if body.get('publish') is not True:
        return None
    _name, content = queries.load(name)
    data = content.get(str(number))
    return plancheck.at_publish(name, number, data) if isinstance(data, dict) else None


@bp.route('/queries/<name>/unpublish', methods=['POST'])
def unpublish(name):
    """Stop serving the query at all; every version is kept, and any can be published again."""
    name, content = queries.load(name)
    _check_if_match(content)
    queries.unpublish(name, caller_key_name())
    return _detail_response(name)


@bp.route('/queries/<name>/history', methods=['GET'])
def query_history(name):
    """This query's runs, newest first, paged with a cursor - GET /history scoped to one query."""
    name, _ = queries.load(name)
    args = request.args
    limit = get_int(args.get('limit'), 'limit', 'invalid_filter')
    entries, next_cursor = history.search(
        query=name, version=get_int(args.get('version'), 'version', 'invalid_filter'), status=args.get('status'),
        key=args.get('key'), since=args.get('since'), until=args.get('until'),
        limit=50 if limit is None else limit, cursor=args.get('cursor'))
    return jsonify({'items': entries, 'next_cursor': next_cursor}), 200


@bp.route('/queries/<name>/stats', methods=['GET'])
def query_stats(name):
    """This query's figures from every run counted (runcounts.py) - what the Console shows, where history keeps only
    each version's newest runs, or a sample of them."""
    name, _ = queries.load(name)
    version = get_int(request.args.get('version'), 'version', 'invalid_filter')
    return jsonify(runcounts.stats(scope.current(), name, version)), 200


@bp.route('/queries/<name>/metrics', methods=['GET'])
def query_metrics(name):
    """This query's availability, latency percentiles, activity, callers and doors over a window (runcounts.py) - the
    Console's Metrics tab."""
    name, _ = queries.load(name)
    version = get_int(request.args.get('version'), 'version', 'invalid_filter')
    window, between = _metrics_range()
    return jsonify(runcounts.metrics(scope.current(), name, version, window, between=between)), 200


def _metrics_range():
    """A metrics read's window (24h, 7d, 30d, 90d), or the custom range ``from`` and ``to`` give in its place: the
    window, and the range (runcounts.span()) or None."""
    start, end = request.args.get('from'), request.args.get('to')
    if start or end:
        if not (start and end):
            raise ApiError('from and to go together', code='invalid_filter')
        try:
            return '24h', runcounts.span(start, end)
        except ValueError as error:
            raise ApiError(str(error), code='invalid_filter') from None
    window = request.args.get('window') or '24h'
    if window not in runcounts.WINDOWS:
        raise ApiError(f"window is one of {', '.join(runcounts.WINDOWS)}", code='invalid_filter')
    return window, None


@bp.route('/metrics', methods=['GET'])
def run_metrics():
    """Every saved query of the workspace together over a window (runcounts.py): availability, latency percentiles,
    activity, runs by query, callers and doors - Observability's Metrics. Read from every run counted, not from history,
    and on PostgreSQL from every instance's."""
    window, between = _metrics_range()
    return jsonify(runcounts.metrics(scope.current(), None, None, window, between=between)), 200


# --------------------------------------------------------------------------------------
# Connections (read side - what the query editor needs; the Connections slice grows this)
# --------------------------------------------------------------------------------------

@bp.route('/connections', methods=['GET'])
def list_connections():
    return jsonify({'items': connections.list_items()}), 200


@bp.route('/connections', methods=['POST'])
def create_connection():
    name = connections.create(get_json_body(), caller_key_name())
    return _connection_response(name, 201)


@bp.route('/connections/deleted', methods=['GET'])
def deleted_connections():
    """Deleted connections, newest first, with who deleted them and why - read from the audit log."""
    return jsonify({'items': connections.deleted()}), 200


@bp.route('/connections/test', methods=['POST'])
def test_connection():
    """Try to connect with the given fields (or a saved connection's, given only its `name`). Nothing is saved."""
    return jsonify(connections.test(get_json_body())), 200


@bp.route('/connections/databases', methods=['POST'])
def connection_databases():
    """Every database on the server the given fields (or a saved connection, by `name`) point at."""
    return jsonify({'databases': connections.databases(get_json_body())}), 200


def _connection_response(name, status=200):
    details = connections.load(name)
    response = jsonify(connections.to_detail(name, details))
    response.headers['ETag'] = connections.etag(details)
    return response, status


def _check_connection_if_match(details):
    expected = request.headers.get('If-Match')
    if expected and not compression.etag_matches(expected, connections.etag(details)):
        raise ApiError('This connection changed since you loaded it - reload it and try again', 412,
                       code='precondition_failed')


@bp.route('/connections/<name>', methods=['GET'])
def get_connection(name):
    return _connection_response(name)


@bp.route('/connections/<name>', methods=['PATCH'])
def update_connection(name):
    """Change some fields; everything not mentioned is kept. The password mask (or leaving `password` out) keeps the
    stored password; `null` removes an optional field."""
    _check_connection_if_match(connections.load(name))
    connections.update(name, get_json_body(), caller_key_name())
    return _connection_response(name)


@bp.route('/connections/<name>', methods=['DELETE'])
def delete_connection(name):
    """Every saved query using it stops working, so a `reason` is required; it is kept in the audit log."""
    _check_connection_if_match(connections.load(name))
    data = get_json_body(required=False) or {}
    connections.delete(name, data.get('reason'), caller_key_name())
    return '', 204


@bp.route('/connections/<name>/schema', methods=['GET'])
def connection_schema(name):
    """`?database=` browses another database on the same server (the API Designer's Database picker). Tables and
    columns carry their descriptions - the connection's own database's only."""
    connections.load(name)
    database = request.args.get('database') or None
    result = schema.fetch_schema(name, database=database)
    return jsonify(result if database else descriptions.annotate(result, name)), 200


@bp.route('/connections/<name>/generate-queries', methods=['POST'])
def generate_queries(name):
    """A table's read queries, generated (experimental): its list and its lookups by each index, as a configuration
    file's queries - nothing is saved. {"tables": [...], "names": "column" | "camel", "prefix", "collection",
    "schema"}."""
    from . import querygen
    connections.load(name)
    body = get_json_body()
    unknown = set(body) - {'tables', 'names', 'collection', 'schema', 'prefix'}
    if unknown:
        raise ApiError(f"Unknown field(s): {', '.join(sorted(unknown))}", code='unknown_field')
    for field in ('names', 'collection', 'schema', 'prefix'):
        if body.get(field) is not None and not isinstance(body[field], str):
            raise ApiError(f'{field} must be a string', code='invalid_body')
    return jsonify(querygen.generate(name, body.get('tables'), body.get('names') or 'column',
                                     body.get('collection') or None, body.get('schema') or None,
                                     body.get('prefix') or '')), 200


@bp.route('/connections/<name>/import-spring-repository', methods=['POST'])
def import_spring_repository(name):
    """Spring Data repositories' query methods, imported (experimental): native and JPQL @Query, findBy... names, as a
    configuration file's queries - nothing is saved - and every method's outcome. {"sources": [{"name", "text"}],
    "names", "naming", "prefix", "collection", "schema", "check"}."""
    from . import springimport
    connections.load(name)
    body = get_json_body()
    unknown = set(body) - {'sources', 'names', 'naming', 'collection', 'schema', 'prefix', 'check'}
    if unknown:
        raise ApiError(f"Unknown field(s): {', '.join(sorted(unknown))}", code='unknown_field')
    for field in ('names', 'naming', 'collection', 'schema', 'prefix'):
        if body.get(field) is not None and not isinstance(body[field], str):
            raise ApiError(f'{field} must be a string', code='invalid_body')
    return jsonify(springimport.import_repositories(
        name, body.get('sources'), body.get('names') or 'column', body.get('prefix') or '',
        body.get('collection') or None, body.get('schema') or None, body.get('naming') or 'spring',
        body.get('check', True))), 200


@bp.route('/connections/<name>/descriptions', methods=['GET'])
def list_descriptions(name):
    return jsonify(description_service.list_for(name)), 200


@bp.route('/connections/<name>/descriptions', methods=['PATCH'])
def update_descriptions(name):
    """Set or remove descriptions: {"items": [{"table", "column", "description"}]} - a null description removes one."""
    return jsonify(description_service.update(name, get_json_body(), caller_key_name())), 200


@bp.route('/connections/<name>/descriptions/import', methods=['POST'])
def import_descriptions(name):
    """The database's own table and column comments, as descriptions."""
    return jsonify(description_service.import_comments(name, get_json_body(required=False), caller_key_name())), 200


# --------------------------------------------------------------------------------------
# API keys and roles
# --------------------------------------------------------------------------------------

def _check_entry_if_match(entry, what):
    expected = request.headers.get('If-Match')
    if expected and not compression.etag_matches(expected, access.etag(entry)):
        raise ApiError(f'This {what} changed since you loaded it - reload it and try again', 412,
                       code='precondition_failed')


def _key_response(name, status=200, secret=None):
    entry = access.load_key(name)
    body = access.to_key(name, entry)
    if secret is not None:
        body['secret'] = secret
    response = jsonify(body)
    response.headers['ETag'] = access.etag(entry)
    if secret is not None:
        response.headers['Cache-Control'] = 'no-store'  # the one response that carries a secret
        compression.never(response)
    return response, status


@bp.route('/api-keys', methods=['GET'])
def list_api_keys():
    return jsonify({'items': access.list_keys()}), 200


@bp.route('/api-keys', methods=['POST'])
def create_api_key():
    """A new key, from explicit grants or copied from a `role`. The response's `secret` is the only time it is
    ever shown: store it now."""
    name, secret = access.create_key(get_json_body(), caller_key_name())
    return _key_response(name, 201, secret)


@bp.route('/api-keys/<name>', methods=['GET'])
def get_api_key(name):
    return _key_response(name)


@bp.route('/api-keys/<name>', methods=['PATCH'])
def update_api_key(name):
    """Change some grants, the expiry, or `active` (false revokes it at once); null clears an optional field."""
    _check_entry_if_match(access.load_key(name), 'API key')
    access.update_key(name, get_json_body(), caller_key_name())
    return _key_response(name)


@bp.route('/api-keys/<name>/rotate', methods=['POST'])
def rotate_api_key(name):
    """A new secret for the key, shown this once - the old one keeps working for `grace_minutes` (default 60, 0 stops
    it at once), so whoever uses the key can switch without an outage. Name, grants and history stay."""
    secret = access.rotate_key(name, get_json_body(required=False), caller_key_name())
    return _key_response(name, 200, secret)


@bp.route('/api-keys/<name>/previous', methods=['DELETE'])
def end_previous_secret(name):
    """Stop the key's old secret now, before its grace period ends."""
    access.end_previous_secret(name, caller_key_name())
    return _key_response(name)


@bp.route('/api-keys/<name>', methods=['DELETE'])
def delete_api_key(name):
    """Revoke and remove it: anything still using it stops working immediately."""
    _check_entry_if_match(access.load_key(name), 'API key')
    access.delete_key(name, caller_key_name())
    return '', 204


def _role_response(name, status=200):
    entry = access.load_role(name)
    response = jsonify(access.to_role(name, entry))
    response.headers['ETag'] = access.etag(entry)
    return response, status


@bp.route('/roles', methods=['GET'])
def list_roles():
    return jsonify({'items': access.list_roles()}), 200


@bp.route('/roles', methods=['POST'])
def create_role():
    return _role_response(access.create_role(get_json_body(), caller_key_name()), 201)


@bp.route('/roles/<name>', methods=['GET'])
def get_role(name):
    return _role_response(name)


@bp.route('/roles/<name>', methods=['PATCH'])
def update_role(name):
    """Change some of the template's grants. Keys already created from it are not touched."""
    _check_entry_if_match(access.load_role(name), 'role')
    access.update_role(name, get_json_body(), caller_key_name())
    return _role_response(name)


@bp.route('/roles/<name>', methods=['DELETE'])
def delete_role(name):
    """Remove the template; keys already created from it keep their grants."""
    _check_entry_if_match(access.load_role(name), 'role')
    access.delete_role(name, caller_key_name())
    return '', 204


# --------------------------------------------------------------------------------------
# Destinations: where exports may write (ADR 0004)
# --------------------------------------------------------------------------------------

def _destination_etag(destination):
    return destination_service.etag({k: v for k, v in destination.items() if k not in ('updated_at',)})


def _destination_response(name, status=200):
    destination = destination_service.load(name)
    response = jsonify(destination)
    response.headers['ETag'] = _destination_etag(destination)
    return response, status


def _check_destination_if_match(name):
    expected = request.headers.get('If-Match')
    if expected and not compression.etag_matches(expected, _destination_etag(destination_service.load(name))):
        raise ApiError('This destination changed since you loaded it - reload it and try again', 412,
                       code='precondition_failed')


@bp.route('/destinations', methods=['GET'])
def list_destinations():
    return jsonify({'items': destination_service.list_all()}), 200


@bp.route('/destinations', methods=['POST'])
def create_destination():
    """A bucket prefix or folder exports may write under, and the credentials to write there."""
    return _destination_response(destination_service.create(get_json_body(), caller_key_name()), 201)


@bp.route('/destinations/test', methods=['POST'])
def test_destination_fields():
    """Write the probe object with fields not saved yet - the form's Test button."""
    return jsonify(destination_service.test(fields=get_json_body())), 200


@bp.route('/destinations/<name>', methods=['GET'])
def get_destination(name):
    return _destination_response(name)


@bp.route('/destinations/<name>', methods=['PATCH'])
def update_destination(name):
    """Change some fields; null removes an optional one; the masked secret sent back keeps it."""
    _check_destination_if_match(name)
    destination_service.update(name, get_json_body(), caller_key_name())
    return _destination_response(name)


@bp.route('/destinations/<name>', methods=['DELETE'])
def delete_destination(name):
    _check_destination_if_match(name)
    destination_service.delete(name, caller_key_name(), used_by=exports.using_destination(name))
    return '', 204


@bp.route('/destinations/<name>/test', methods=['POST'])
def test_destination(name):
    """Write one small probe object under the prefix, as an export would: url, credentials and permission."""
    return jsonify(destination_service.test(name=name)), 200


# --------------------------------------------------------------------------------------
# CDC sources: the Debezium Servers that tell live queries what changed (ADR 0033 §11)
# --------------------------------------------------------------------------------------

def _cdc_source_etag(source):
    return cdc_source_service.etag({k: v for k, v in source.items() if k not in ('updated_at', 'last_received_at')})


def _cdc_source_response(source, status=200):
    response = jsonify(source)
    response.headers['ETag'] = _cdc_source_etag({k: v for k, v in source.items() if k != 'secret'})
    if 'secret' in source:
        response.headers['Cache-Control'] = 'no-store'  # the responses that carry a secret
        compression.never(response)
    return response, status


def _check_cdc_source_if_match(name):
    expected = request.headers.get('If-Match')
    if expected and not compression.etag_matches(expected, _cdc_source_etag(cdc_source_service.load(name))):
        raise ApiError('This CDC source changed since you loaded it - reload it and try again', 412,
                       code='precondition_failed')


def _grace_minutes():
    body = get_json_body(required=False) or {}
    if not isinstance(body, dict) or set(body) - {'grace_minutes'}:
        raise ApiError('The body may hold only grace_minutes', code='invalid_body')
    return body.get('grace_minutes')


@bp.route('/cdc-sources', methods=['GET'])
def list_cdc_sources():
    return jsonify({'items': cdc_source_service.list_all()}), 200


@bp.route('/cdc-sources', methods=['POST'])
def create_cdc_source():
    """A Debezium Server that reports a connection's changes. The response's `secret` - what Debezium signs its posts
    with - is the only time it is ever shown: store it now."""
    return _cdc_source_response(cdc_source_service.create(get_json_body(), caller_key_name()), 201)


@bp.route('/cdc-sources/<name>', methods=['GET'])
def get_cdc_source(name):
    return _cdc_source_response(cdc_source_service.load(name))


@bp.route('/cdc-sources/<name>', methods=['PATCH'])
def update_cdc_source(name):
    """Change `connection` or `server_name` (null: accept any server). The secret isn't a field: rotate it."""
    _check_cdc_source_if_match(name)
    cdc_source_service.update(name, get_json_body(), caller_key_name())
    return _cdc_source_response(cdc_source_service.load(name))


@bp.route('/cdc-sources/<name>/rotate', methods=['POST'])
def rotate_cdc_source(name):
    """A new secret, shown this once - the old one keeps working for `grace_minutes` (default 60, 0 stops it at
    once), so Debezium can be restarted with the new one without a post refused."""
    return _cdc_source_response(cdc_source_service.rotate(name, _grace_minutes(), caller_key_name()))


@bp.route('/cdc-sources/<name>/previous', methods=['DELETE'])
def end_cdc_source_previous_secret(name):
    """Stop the source's old secret now, before its grace period ends."""
    return _cdc_source_response(cdc_source_service.end_previous(name, caller_key_name()))


@bp.route('/cdc-sources/<name>', methods=['DELETE'])
def delete_cdc_source(name):
    """Remove it: Debezium's next post answers 404, and it retries until a source of that name exists again."""
    _check_cdc_source_if_match(name)
    cdc_source_service.delete(name, caller_key_name())
    return '', 204


# --------------------------------------------------------------------------------------
# Webhooks: the event log, POSTed to a URL (ADR 0035 §5) - experimental, QUERYAPIGATE_WEBHOOKS
# --------------------------------------------------------------------------------------

def _webhooks_on():
    """Only a test send is refused while webhooks are off: it makes a request. The rest works, as config as code does -
    webhooks can be set up first, and wait."""
    from . import webhooks
    if not webhooks.enabled():
        raise ApiError('Webhooks are off on this server (QUERYAPIGATE_WEBHOOKS): nothing is sent', 404,
                       code='webhooks_disabled')


def _webhook_etag(webhook):
    return webhook_service.etag({k: v for k, v in webhook.items() if k not in ('updated_at', 'delivery', 'secret')})


def _webhook_response(webhook, status=200):
    response = jsonify(webhook)
    response.headers['ETag'] = _webhook_etag(webhook)
    if 'secret' in webhook:
        response.headers['Cache-Control'] = 'no-store'  # the responses that carry a secret
        compression.never(response)
    return response, status


def _check_webhook_if_match(name):
    expected = request.headers.get('If-Match')
    if expected and not compression.etag_matches(expected, _webhook_etag(webhook_service.load(name))):
        raise ApiError('This webhook changed since you loaded it - reload it and try again', 412,
                       code='precondition_failed')


@bp.route('/webhooks', methods=['GET'])
def list_webhooks():
    return jsonify({'items': webhook_service.list_all()}), 200


@bp.route('/webhooks', methods=['POST'])
def create_webhook():
    """A subscription to this workspace's event log, POSTed to `url`. The response's `secret` - what each POST is
    signed with - is the only time it is ever shown: store it now."""
    return _webhook_response(webhook_service.create(get_json_body(), caller_key_name()), 201)


@bp.route('/webhooks/<name>', methods=['GET'])
def get_webhook(name):
    return _webhook_response(webhook_service.load(name))


@bp.route('/webhooks/<name>', methods=['PATCH'])
def update_webhook(name):
    """Change `url`, `types`, `filters`, `active`, `as_key` or `description`. The secret isn't a field: rotate it."""
    _check_webhook_if_match(name)
    webhook_service.update(name, get_json_body(), caller_key_name())
    return _webhook_response(webhook_service.load(name))


@bp.route('/webhooks/<name>/rotate', methods=['POST'])
def rotate_webhook(name):
    """A new secret, shown this once - the old one signs too for `grace_minutes` (default a day, 0 stops it at once),
    so the receiver can roll over without refusing a POST."""
    return _webhook_response(webhook_service.rotate(name, _grace_minutes(), caller_key_name()))


@bp.route('/webhooks/<name>/previous', methods=['DELETE'])
def end_webhook_previous_secret(name):
    """Stop signing with the webhook's old secret now, before its grace period ends."""
    return _webhook_response(webhook_service.end_previous(name, caller_key_name()))


@bp.route('/webhooks/<name>/test', methods=['POST'])
def test_webhook(name):
    """POST a `webhook.test` event to it now, under the same rules as any delivery: the answer's status, or why there
    was none."""
    _webhooks_on()
    return jsonify(webhook_service.test(name, caller_key_name())), 200


@bp.route('/webhooks/<name>', methods=['DELETE'])
def delete_webhook(name):
    _check_webhook_if_match(name)
    webhook_service.delete(name, caller_key_name())
    return '', 204


# --------------------------------------------------------------------------------------
# Exports: a saved query delivered to a destination (ADR 0004)
# --------------------------------------------------------------------------------------

def _export_etag(export):
    return export_service.etag({k: v for k, v in export.items() if k not in ('updated_at', 'running')})


def _export_response(name, status=200):
    export = export_service.load(name)
    response = jsonify(export)
    response.headers['ETag'] = _export_etag(export)
    return response, status


def _check_export_if_match(name):
    expected = request.headers.get('If-Match')
    if expected and not compression.etag_matches(expected, _export_etag(export_service.load(name))):
        raise ApiError('This export changed since you loaded it - reload it and try again', 412,
                       code='precondition_failed')


@bp.route('/exports', methods=['GET'])
def list_exports():
    return jsonify({'items': export_service.list_all()}), 200


@bp.route('/exports', methods=['POST'])
def create_export():
    """A saved query delivered to a destination: parameters, format, object path, optionally incremental."""
    return _export_response(export_service.create(get_json_body(), caller_key_name()), 201)


@bp.route('/exports/<name>', methods=['GET'])
def get_export(name):
    return _export_response(name)


@bp.route('/exports/<name>', methods=['PATCH'])
def update_export(name):
    """Change some fields; null removes an optional one; `watermark` sets or (null) resets the incremental position."""
    _check_export_if_match(name)
    export_service.update(name, get_json_body(), caller_key_name())
    return _export_response(name)


@bp.route('/exports/<name>', methods=['DELETE'])
def delete_export(name):
    _check_export_if_match(name)
    export_service.delete(name, caller_key_name())
    return '', 204


@bp.route('/exports/<name>/runs', methods=['POST'])
def run_export(name):
    """Run it now, and answer when the object is written - for a scheduler that calls HTTP."""
    return jsonify(export_service.run(name, caller_key_name())), 201


@bp.route('/exports/<name>/runs', methods=['GET'])
def list_export_runs(name):
    limit = get_int(request.args.get('limit'), 'limit', 'invalid_filter') or 50
    return jsonify({'items': export_service.runs(name, limit=limit)}), 200


# --------------------------------------------------------------------------------------
# Administrators and their admin tokens (ADR 0003)
# --------------------------------------------------------------------------------------

def _admin_etag(admin):
    # what an edit can change - not last_seen_at, which moves whenever they sign in
    return administrators.etag({k: admin[k] for k in ('name', 'role', 'email', 'active')})


def _admin_response(name, status=200):
    admin = administrators.load(name)
    response = jsonify(admin)
    response.headers['ETag'] = _admin_etag(admin)
    return response, status


def _check_admin_if_match(name):
    expected = request.headers.get('If-Match')
    if expected and not compression.etag_matches(expected, _admin_etag(administrators.load(name))):
        raise ApiError('This administrator changed since you loaded it - reload it and try again', 412,
                       code='precondition_failed')


@bp.route('/administrators', methods=['GET'])
def list_administrators():
    return jsonify({'items': administrators.list_admins()}), 200


@bp.route('/administrators', methods=['POST'])
def create_administrator():
    """A new administrator. It signs in with a token issued next (POST .../tokens), shown once."""
    return _admin_response(administrators.create(get_json_body(), caller_key_name()), 201)


@bp.route('/administrators/<name>', methods=['GET'])
def get_administrator(name):
    return _admin_response(name)


@bp.route('/administrators/<name>', methods=['PATCH'])
def update_administrator(name):
    """Change the role, email or `active` (false stops every one of their tokens at once)."""
    _check_admin_if_match(name)
    administrators.update(name, get_json_body(), caller_key_name())
    return _admin_response(name)


@bp.route('/administrators/<name>', methods=['DELETE'])
def delete_administrator(name):
    """Remove them and every token they hold. Their name stays in the audit log."""
    _check_admin_if_match(name)
    administrators.delete(name, caller_key_name())
    return '', 204


# --------------------------------------------------------------------------------------
# Workspaces and their members (ADR 0023)
# --------------------------------------------------------------------------------------

def _workspace_response(workspace, status=200):
    response = jsonify(workspace)
    response.headers['ETag'] = access.etag({k: workspace[k] for k in ('name', 'description')})
    return response, status


@bp.route('/workspaces', methods=['GET'])
def list_workspaces():
    """Every workspace for a server-wide owner, admin or auditor; the ones they belong to for anyone else."""
    return jsonify({'items': workspace_service.list_visible(g.permission)}), 200


@bp.route('/workspaces', methods=['POST'])
def create_workspace():
    return _workspace_response(workspace_service.create(get_json_body(), caller_key_name()), 201)


@bp.route('/workspaces/<name>', methods=['GET'])
def get_workspace(name):
    return _workspace_response(workspace_service.load(g.permission, name))


@bp.route('/workspaces/<name>', methods=['PATCH'])
def update_workspace(name):
    return _workspace_response(workspace_service.update(name, get_json_body(), caller_key_name()))


@bp.route('/workspaces/<name>', methods=['DELETE'])
def delete_workspace(name):
    """Only an empty one - what it owns is never deleted with it - and never `default`."""
    workspace_service.delete(name, caller_key_name())
    return '', 204


@bp.route('/workspaces/<name>/members', methods=['GET'])
def list_workspace_members(name):
    return jsonify({'items': workspace_service.list_members(g.permission, name)}), 200


@bp.route('/workspaces/<name>/members/<admin_name>', methods=['PUT'])
def set_workspace_member(name, admin_name):
    """Give an administrator a role in the workspace, or change it."""
    return jsonify(workspace_service.set_member(g.permission, name, admin_name, get_json_body(),
                                                caller_key_name())), 200


@bp.route('/workspaces/<name>/members/<admin_name>', methods=['DELETE'])
def remove_workspace_member(name, admin_name):
    workspace_service.remove_member(g.permission, name, admin_name, caller_key_name())
    return '', 204


@bp.route('/administrators/<name>/tokens', methods=['GET'])
def list_admin_tokens(name):
    administrators.require_self_or(g.permission, name, 'admins.read')
    return jsonify({'items': administrators.list_tokens(name)}), 200


@bp.route('/administrators/<name>/tokens', methods=['POST'])
def issue_admin_token(name):
    """A new token; the response's `secret` is the only time it is shown. Your own, or - as an owner - anyone's."""
    administrators.require_self_or(g.permission, name, 'admins.write')
    response = jsonify(administrators.issue_token(name, get_json_body(required=False), caller_key_name()))
    response.headers['Cache-Control'] = 'no-store'
    compression.never(response)
    return response, 201


@bp.route('/administrators/<name>/tokens/<token_id>', methods=['DELETE'])
def revoke_admin_token(name, token_id):
    administrators.require_self_or(g.permission, name, 'admins.write')
    administrators.revoke_token(name, token_id, caller_key_name())
    return '', 204


# --------------------------------------------------------------------------------------
# History and audit
# --------------------------------------------------------------------------------------

@bp.route('/alerts', methods=['GET'])
def list_alerts():
    """What needs an admin's attention now (alerts.py), worked out afresh each time."""
    return jsonify({'items': alerts.collect(server_wide=g.permission.server_wide), 'checked_at': store.now()}), 200


@bp.route('/security/posture', methods=['GET'])
def security_posture():
    """What could be safer, check by check, with what to change (posture.py) - this workspace's keys, roles, queries
    and connections, and, for a server-wide role, the server's own settings and administrators. Worked out afresh
    each time, from what the server holds: no database is read."""
    from . import posture
    return jsonify(posture.assess(server_wide=g.permission.server_wide)), 200


@bp.route('/write-requests', methods=['GET'])
def list_write_requests():
    """Writes AI agents asked to make over MCP (agentwrites.py), newest first; `?status=pending` for those
    waiting."""
    from . import agentwrites
    found, next_cursor = agentwrites.list_requests(request.args.get('status'), request.args.get('limit'),
                                                   request.args.get('cursor'))
    return jsonify({'items': [agentwrites.public(r) for r in found], 'next_cursor': next_cursor,
                    'counts': agentwrites.counts()}), 200


@bp.route('/write-requests/<request_id>', methods=['GET'])
def get_write_request(request_id):
    from . import agentwrites
    return jsonify(agentwrites.public(agentwrites.get(request_id))), 200


@bp.route('/write-requests/<request_id>/approve', methods=['POST'])
def approve_write_request(request_id):
    """Let it run: the agent may now call the tool again, with the same arguments, before it expires."""
    from . import agentwrites
    decided = agentwrites.decide(request_id, True, caller_key_name(), g.permission.via)
    return jsonify(agentwrites.public(decided)), 200


@bp.route('/write-requests/<request_id>/reject', methods=['POST'])
def reject_write_request(request_id):
    """Refuse it, with an optional `reason` the agent is told."""
    from . import agentwrites
    data = get_json_body(required=False) or {}
    decided = agentwrites.decide(request_id, False, caller_key_name(), g.permission.via, reason=data.get('reason'))
    return jsonify(agentwrites.public(decided)), 200


@bp.route('/usage/agents', methods=['GET'])
def agent_usage():
    """What each AI agent did over MCP (usage.py), from run history."""
    return jsonify(usage.agents(request.args.get('since'), request.args.get('until'), request.args.get('hours'))), 200


@bp.route('/instances', methods=['GET'])
def list_instances():
    """The processes using this store right now (instances.py) - and what looks wrong about them."""
    _require_server_wide("see the server's instances")
    return jsonify({'items': instances.alive(),
                    'problems': [{'kind': kind, 'message': message} for kind, message in instances.problems()]}), 200


@bp.route('/history', methods=['GET'])
def search_history():
    """Every run - of a saved query, or ad-hoc SQL - newest first, paged with a cursor. Filters: kind (saved or
    adhoc), query, version, status, key, since (inclusive) and until (exclusive) - a date or a time."""
    args = request.args
    limit = get_int(args.get('limit'), 'limit', 'invalid_filter')
    entries, next_cursor = history.search(
        query=args.get('query'), version=get_int(args.get('version'), 'version', 'invalid_filter'),
        status=args.get('status'),
        key=args.get('key'), since=args.get('since'), until=args.get('until'),
        limit=100 if limit is None else limit, cursor=args.get('cursor'), kind=args.get('kind'))
    return jsonify({'items': entries, 'next_cursor': next_cursor}), 200


@bp.route('/history', methods=['DELETE'])
def forget_history():
    """Delete every run by `caller` - a person, jwt:<subject>, or a key - and its usage counts (ADR 0016). Recorded in
    the audit log by the caller's hash, not its name."""
    caller = request.args.get('caller')
    # true or false, else 400 - never "anything but true": ?dry_run=1 meant to count must not erase
    return jsonify(history.forget(caller, caller_key_name(), dry_run=_flag('dry_run'))), 200


@bp.route('/audit', methods=['GET'])
def list_audit():
    """Administrative changes, newest first. `q` matches the time, actor or target."""
    args = request.args
    # A server-wide role reads the whole log (or one workspace's, ?workspace=); a member, their workspace's entries.
    if g.permission.server_wide:
        workspace = args.get('workspace') or audit.ALL
    else:
        workspace = g.permission.workspace
    return jsonify(audit.listing(action=args.get('action'), actor=args.get('actor'), target=args.get('target'),
                                 text=args.get('q'), workspace=workspace, limit=args.get('limit'),
                                 cursor=args.get('cursor'))), 200


@bp.route('/audit/delivery', methods=['GET'])
def audit_delivery():
    """Each SIEM output's progress: delivered up to which entry, how far behind, its last error (ADR 0012)."""
    _require_server_wide('see where the audit log is delivered')
    from . import auditstream
    return jsonify({'items': auditstream.status()}), 200


@bp.route('/audit/verify', methods=['GET'])
def verify_audit():
    """Walk the audit log's hash chain (ADR 0012) from its anchor: intact, or the first entry that isn't."""
    _require_server_wide("verify the whole server's audit log")
    from . import auditchain, db
    return jsonify(auditchain.verify(db.connection())), 200


# --------------------------------------------------------------------------------------
# Settings and MCP
# --------------------------------------------------------------------------------------

@bp.route('/settings', methods=['GET'])
def get_settings():
    """The server's effective configuration, by section. Read-only: settings are environment variables, changed
    by restarting the server. A secret is shown only as configured or not, and never in `env_value`."""
    return jsonify({'items': config.describe_settings()}), 200


@bp.route('/usage/quotas', methods=['GET'])
def quota_usage():
    """Every caller's calls and rows this day and this month - what their usage quotas count (ADR 0011), for metering
    of your own."""
    from . import quotas
    return jsonify({'items': quotas.current_counters()}), 200


@bp.route('/settings/rekey', methods=['POST'])
def rekey():
    """Re-encrypt every stored password under QUERYAPIGATE_ENCRYPTION_KEY's first key (ADR 0009) - or, with `check`,
    only report which key each is under."""
    from . import rekey as rekeying
    check = get_json_body(required=False).get('check', False)
    if not isinstance(check, bool):
        raise ApiError('check is true or false', code='invalid_body')
    if check:
        return jsonify(rekeying.check()), 200
    return jsonify(rekeying.rekey(caller_key_name(), g.permission.via)), 200


def _config_document():
    """The configuration file a request carries: as JSON, or as YAML with a YAML Content-Type (ADR 0014)."""
    from . import configcode
    if request.mimetype in ('application/yaml', 'application/x-yaml', 'text/yaml'):
        return _of_this_workspace(configcode.load(request.get_data(as_text=True)))
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ApiError('The body is a configuration file: a JSON object, or YAML sent as application/yaml',
                       code='invalid_config')
    return _of_this_workspace(configcode.load(json.dumps(data)))


def _of_this_workspace(doc):
    """A file is applied to the workspace it describes, and this call acts in one: they must be the same, so a file is
    never applied anywhere it doesn't say (ADR 0023 §6) - and a member applies only their own workspace's."""
    from . import configcode
    described = configcode.workspace_of(doc)
    if described != scope.current():
        prefix = '' if described == DEFAULT_WORKSPACE else f'/w/{described}'
        raise ApiError(f"This file describes the workspace '{described}', and this call is for "
                       f"'{scope.current()}' - send it to {prefix}{request.path}", code='invalid_config')
    return doc


def _flag(name):
    value = request.args.get(name, 'false')
    if value not in ('true', 'false'):
        raise ApiError(f'{name} is true or false', code='invalid_body')
    return value == 'true'


@bp.route('/config/diff', methods=['POST'])
def config_diff():
    """What applying the configuration file in the body would change, field by field - nothing is written."""
    from . import configcode
    return jsonify(configcode.diff(_config_document(), prune=_flag('prune'))), 200


@bp.route('/config/export', methods=['GET'])
def config_export():
    """The server - this workspace - as a configuration file (ADR 0014), as `queryapigate config export` writes it:
    passwords as ${VAR} references, keys as their hashes, never a secret. What `config promote` reads from the server
    it promotes from."""
    from . import configcode
    raw = request.args.get('kinds')
    kinds = tuple(k.strip() for k in raw.split(',') if k.strip()) if raw else configcode.KINDS
    doc, variables, skipped = configcode.export(kinds, examples=_flag('examples'))
    return jsonify({'document': doc, 'variables': variables, 'skipped': skipped}), 200


@bp.route('/config/managed', methods=['GET'])
def config_managed():
    """What a configuration file manages, and whether QUERYAPIGATE_CONFIG_LOCKED keeps it to the file."""
    from . import configcode
    return jsonify(configcode.managed_listing()), 200


@bp.route('/config/apply', methods=['POST'])
def config_apply():
    """Make the server match the configuration file in the body, all or nothing (ADR 0014)."""
    from . import configcode
    doc, prune = _config_document(), _flag('prune')
    if _flag('dry_run'):
        return jsonify({**configcode.diff(doc, prune=prune), 'applied': False}), 200
    return jsonify(configcode.apply(doc, prune=prune, actor=caller_key_name())), 200


@bp.route('/mcp/status', methods=['GET'])
def mcp_status():
    """Whether something answers on the MCP server's port - a plain TCP connect, run only when asked."""
    return jsonify(mcp.status()), 200


@bp.route('/mcp/tools', methods=['GET'])
def mcp_tools():
    """What `tools/list` returns for an unrestricted caller, whether or not the MCP server is running."""
    return jsonify({'items': mcp.tools()}), 200


@bp.route('/mcp/server', methods=['GET'])
def mcp_server_settings():
    """How the MCP server is set up - port, public URL, how agents sign in, its row cap - never a secret."""
    return jsonify(mcp.server()), 200


@bp.route('/api-keys/<name>/mcp-tools', methods=['GET'])
def api_key_mcp_tools(name):
    """What `tools/list` returns to an agent using this key, by its grants."""
    return jsonify({'items': mcp.tools_for_key(name)}), 200


@bp.route('/roles/<name>/mcp-tools', methods=['GET'])
def role_mcp_tools(name):
    """What `tools/list` returns to an agent signed in with this role."""
    return jsonify({'items': mcp.tools_for_role(name)}), 200


# --------------------------------------------------------------------------------------
# The response cache
# --------------------------------------------------------------------------------------

def _cache():
    return current_app.extensions['queryapigate_cache']


def _require_server_wide(what):
    """For what is the server's, not one workspace's (ADR 0023): a server-wide role only."""
    if not g.permission.server_wide:
        raise ApiError(f'Only a server-wide role may {what} - a role in a workspace administers that workspace', 403,
                       code='role_forbidden', capability='observe', role=g.permission.role)


def _workspace_entries():
    """The cache's entries of the workspace this call acts in (ADR 0023) - one cache serves every workspace, and an
    entry's body is a workspace's data. An entry from before workspaces, with none in its meta, is `default`'s."""
    workspace = scope.current()
    return [e for e in _cache().list_entries()
            if ((e.get('meta') or {}).get('workspace') or DEFAULT_WORKSPACE) == workspace]


def _require_entry(key):
    if key not in {e['key'] for e in _workspace_entries()}:
        raise ApiError('Cache entry not found (missing, expired, or already evicted)', 404,
                       code='cache_entry_not_found')


@bp.route('/cache/entries', methods=['GET'])
def list_cache_entries():
    """What is cached right now (in-process or Redis), soonest to expire first - each entry's query, version,
    connection, format, content type, size and time left; never the body."""
    entries = _workspace_entries()
    entries.sort(key=lambda e: e['ttl_remaining_s'])
    return jsonify({'items': entries}), 200


@bp.route('/cache/entries', methods=['DELETE'])
def clear_cache():
    """Evict everything this workspace has cached: the next call to each query runs it for real. Not audited -
    housekeeping, not a change."""
    for entry in _workspace_entries():
        _cache().delete(entry['key'])
    return '', 204


@bp.route('/cache/entries/<key>', methods=['GET'])
def get_cache_entry(key):
    """The cached body itself, with its real content type - what a caller receives on a hit."""
    _require_entry(key)
    hit = _cache().get_body(key)
    if hit is None:
        raise ApiError('Cache entry not found (missing, expired, or already evicted)', 404,
                       code='cache_entry_not_found')
    body, content_type = hit
    return Response(body, content_type=content_type)


@bp.route('/cache/entries/<key>', methods=['DELETE'])
def delete_cache_entry(key):
    """Evict one entry early - a no-op for one that's gone, or another workspace's."""
    if key in {e['key'] for e in _workspace_entries()}:
        _cache().delete(key)
    return '', 204


# --------------------------------------------------------------------------------------
# Collections and the example APIs
# --------------------------------------------------------------------------------------

@bp.route('/collections', methods=['GET'])
def list_collections():
    """Every collection with its queries and the keys and roles that reach it, and the queries in none. Move a query
    with PATCH /api/v1/queries/{name}."""
    return jsonify(collections.listing()), 200


@bp.route('/collections/import', methods=['POST'])
def import_collection():
    """A collection bundle - `{"bundle": {...}, "on_conflict": "fail" | "skip" | "new-version", "collection": null,
    "dry_run": false}` - imported as `queryapigate collection import` does: checked whole, then all or nothing.
    `dry_run` answers what would happen to each query, conflicts included, writing nothing."""
    return jsonify(collections.import_collection(get_json_body(), caller_key_name(), g.permission)), 200


@bp.route('/collections/<name>', methods=['PATCH'])
def rename_collection(name):
    """Rename it: `{"name": "new"}`; into an existing collection only with `"merge": true`. Grants follow, and
    nobody's access narrows part-way."""
    return jsonify(collections.rename(name, get_json_body(), caller_key_name(), g.permission)), 200


@bp.route('/collections/<name>/postman', methods=['GET'])
def collection_postman(name):
    """The collection as a Postman Collection v2.1 file - its base URL is the one this request came in on; it holds
    no key."""
    response = jsonify(collections.postman_export(name, request.host_url))
    response.headers['Content-Disposition'] = f'attachment; filename="{name}.postman_collection.json"'
    return response, 200


@bp.route('/examples', methods=['GET'])
def examples_status():
    """Whether the example APIs are installed: `loaded` (all of them), `partial` (an interrupted load), and what. The
    examples are the server's - default's collections and the example workspace's members among them - so a server-wide
    role's to see, as to load and remove (review of 2026-12-11)."""
    _require_server_wide("see the server's examples")
    return jsonify(collections.examples_status()), 200


@bp.route('/examples', methods=['POST'])
def load_examples():
    """Install the example APIs - all of them, or the `scenarios` named. Idempotent; 409 `examples_conflict`, changing
    nothing, if something that isn't an example holds one of their names. The example keys' secrets are in the
    response, shown this once."""
    body = get_json_body(required=False) or {}
    scenarios = body.get('scenarios')
    if scenarios is not None and (not isinstance(scenarios, list) or not all(isinstance(s, str) for s in scenarios)):
        raise ApiError('scenarios must be a list of scenario names', 400, code='invalid_body')
    response = jsonify(collections.load_examples(caller_key_name(), scenarios))
    response.headers['Cache-Control'] = 'no-store'
    compression.never(response)
    return response, 200


@bp.route('/examples', methods=['DELETE'])
def unload_examples():
    """Remove exactly what is marked as an example - nothing else."""
    return jsonify(collections.unload_examples(caller_key_name())), 200
