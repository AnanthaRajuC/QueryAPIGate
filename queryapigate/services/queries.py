"""Saved queries as the Management API presents them (/api/v1/queries, BACKLOG #72).

The store keeps a saved query in the shape its JSON files used to have (store.load_versions()); this module turns
that into the v1 resource shapes - a query, its versions and their parameter rules - and implements the v1
operations on top of the store: create a query, add a draft version, publish, unpublish, delete, and validate a
definition without saving it. Every change is audited the same way the legacy routes audit theirs.

v1 names fields for what they are, not for the file-based store they came from: `sql` (not `sql_query`),
`parameters` (not `query_parameters`), and no `filename` - `name` is the identity.
"""
import hashlib
import json

from .. import (
    adminroles,
    collection_admin,
    definitions,
    history,
    lifecycle,
    mongotools,
    sqlflow,
    sqltools,
    steps,
    store,
)
from .. import params as param_rules
from ..errors import ApiError

ENDPOINT_PREFIX = '/q/'
_MONGO_FIELDS = ('mongo_collection', 'mongo_filter', 'mongo_projection', 'mongo_sort')
# A saved query's own limits (limits.QueryLimits): a version's fields, kept by a new version that leaves them out
QUERY_LIMIT_FIELDS = ('max_concurrent', 'rate_limit', 'rate_limit_burst')
# A query on its way out (lifecycle.py): kept the same way, so a new version doesn't undeprecate it
LIFECYCLE_FIELDS = lifecycle.FIELDS
_OPTIONAL_RULES = ('enum', 'min', 'max', 'min_length', 'max_length', 'pattern', 'description', 'from_claim')


# --------------------------------------------------------------------------------------
# Shapes
# --------------------------------------------------------------------------------------

def parameter_rule(spec):
    return _rule_out(param_rules.read_definition(spec))


def _rule_out(rule):
    """A stored parameter definition (a type name or an object of rules, as saved) as the v1 rule object: `type`
    and `required` always, every other rule only when set. Type names are the JSON ones (integer, number, string,
    boolean, array - a list, with its `items`, `min_items` and `max_items`), which v1 also accepts on input."""
    out = {'type': rule['type'], 'required': rule['required']}
    if rule['type'] == 'array':
        # a list of objects' items are its fields' rules (ADR 0040)
        items = {name: _rule_out(field) for name, field in rule['fields'].items()} if rule['items'] == 'object' \
            else rule['items']
        out.update(items=items, min_items=rule['min_items'], max_items=rule['max_items'])
    if rule['has_default']:
        out['default'] = list(rule['default']) if isinstance(rule['default'], tuple) else rule['default']
    for key in _OPTIONAL_RULES:
        if rule[key] is not None:
            out[key] = rule[key]
    # example and embed too, so a definition read back and saved again - by a client, config export or diff, or a
    # bundle - keeps every rule it had. An example has its own flag: it may be any value, null among them.
    if rule['has_example']:
        out['example'] = list(rule['example']) if isinstance(rule['example'], tuple) else rule['example']
    if rule['embed']:
        out['embed'] = True
    return out


def _placeholders(data):
    if data.get('query_type') == 'mongo':
        return list(mongotools.placeholder_names(data.get('mongo_filter') or {}))
    if data.get('steps'):
        return steps.used_parameters(data['steps'])
    sql = data.get('sql_query')
    return list(sqltools.placeholder_names(sql)) if isinstance(sql, str) else []


def version_status(content, number):
    published = store.read_published(content)
    if published == number:
        return 'published'
    return 'draft' if store.is_draft(content, number) else 'previous'


def to_version(content, number, data):
    query_type = 'mongo' if data.get('query_type') == 'mongo' else 'sql'
    stored = data.get('query_parameters')
    return {
        'version': number,
        'status': version_status(content, number),
        'uuid': data.get('uuid'),
        'author': data.get('author'),
        'description': data.get('description') or '',
        'tags': _tags(data.get('tags')),
        'query_type': query_type,
        'sql': data.get('sql_query') if query_type == 'sql' else None,
        # a steps version's statements, run in one transaction (ADR 0040), and the step it answers with - or null
        'steps': data.get('steps'),
        'result': steps.result_step(data) if data.get('steps') else None,
        'mongo': {k: data[k] for k in _MONGO_FIELDS if data.get(k) is not None} if query_type == 'mongo' else None,
        'connection_name': data.get('connection_name'),
        'parameters': {name: parameter_rule(spec) for name, spec in stored.items()} if isinstance(stored, dict)
        else {},
        'placeholders': _placeholders(data),
        'cache_ttl': data.get('cache_ttl') or None,
        'columns': data.get('column_descriptions') or {},
        'column_types': data.get('column_types') or {},
        'agent_writes': data.get('agent_writes'),
        'max_affected_rows': data.get('max_affected_rows'),
        'mask': data.get('mask') or [],
        'mcp': data.get('mcp', True),
        # whether run history keeps each run's parameter values - off unless asked (DATA_PROTECTION.md)
        'record_parameters': bool(data.get('record_parameters')),
        'keyset': data.get('keyset'),  # cursor pagination's columns (keyset.py), or null
        # the query's own limits, for every caller (limits.QueryLimits) - null for none
        'max_concurrent': data.get('max_concurrent'),
        'rate_limit': data.get('rate_limit'),
        'rate_limit_burst': data.get('rate_limit_burst'),
        # on its way out (lifecycle.py) - null for none
        'deprecated': data.get('deprecated'),
        'sunset': data.get('sunset'),
        'successor': data.get('successor'),
        'created_at': data.get('created_at'),
        'last_modified_at': data.get('last_modified_at'),
    }


def _tags(value):
    if isinstance(value, str):
        return [t.strip() for t in value.split(',') if t.strip()]
    return [t for t in value if isinstance(t, str)] if isinstance(value, list) else []


def _versions(content):
    return sorted((int(k), v) for k, v in content.items() if k.isdigit() and isinstance(v, dict))


def to_summary(name, content, last_runs=None):
    """`last_runs` is history.last_run_times() for a whole list; left out, this query's own is read."""
    versions = _versions(content)
    latest_number, latest = versions[-1]
    published = store.read_published(content)
    shown = dict(versions).get(published, latest)  # what callers get, or the newest draft when nothing is live
    return {
        'name': name,
        'description': shown.get('description') or '',
        'query_type': 'mongo' if shown.get('query_type') == 'mongo' else 'sql',
        'connection_name': shown.get('connection_name'),
        'collection': store.read_collection(content),
        'tags': _tags(shown.get('tags')),
        'published_version': published,
        'latest_version': latest_number,
        'has_draft': latest_number > (published or 0),
        'version_count': len(versions),
        'example': store.read_example(content),
        'endpoint': ENDPOINT_PREFIX + name,
        'updated_at': max((v.get('last_modified_at') or '' for _, v in versions), default=None) or None,
        'created_at': min((v.get('created_at') for _, v in versions if v.get('created_at')), default=None),
        'last_used_at': (history.last_run_times(name) if last_runs is None else last_runs).get(name),
        'cache_ttl': shown.get('cache_ttl') or None,
    }


def to_detail(name, content):
    from .. import resultcolumns
    counts = history.run_counts(name)
    described = {version: record for (query, version), record in resultcolumns.load_all().items() if query == name}
    published = store.read_published(content)
    on_its_way_out = lifecycle.of(content.get(str(published))) if published is not None else None
    return {**to_summary(name, content),
            'versions': [{**to_version(content, number, data), 'run_count': counts.get(number, 0),
                          'result_columns': described.get(number)}
                         for number, data in _versions(content)],
            # who to tell before it stops answering (lifecycle.py)
            'lifecycle': {**on_its_way_out, 'callers': resultcolumns.recent_callers(name)} if on_its_way_out else None}


def etag(content):
    """A validator for a query's whole state - which version is published, its collection, and every version's
    identity and last change. Any edit through any route changes it, so If-Match catches edits made elsewhere."""
    state = {'published': store.read_published(content), 'collection': store.read_collection(content),
             'versions': [(n, v.get('uuid'), v.get('last_modified_at'), v.get('cache_ttl'),
                           # changed in place too: a query's own limits, its lifecycle, whether history keeps values
                           *(v.get(field) for field in (*QUERY_LIMIT_FIELDS, *LIFECYCLE_FIELDS)),
                           bool(v.get('record_parameters')))
                          for n, v in _versions(content)]}
    return '"' + hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()[:32] + '"'


# --------------------------------------------------------------------------------------
# Reads
# --------------------------------------------------------------------------------------

def load(name):
    """(canonical name, content) for an existing query, or a 404 with code query_not_found."""
    if not isinstance(name, str) or not store.saved_query_exists(name):
        raise ApiError(f"Saved query '{name}' not found", 404, code='query_not_found')
    return name, store.load_versions(name, with_history=False)


def list_queries(collection=None, connection=None, search=None, status=None):
    """Every query's summary, by name, filtered. ``status``: published (has a published version), unpublished
    (has none) or draft (has a version newer than the published one)."""
    if status not in (None, '', 'published', 'unpublished', 'draft'):
        raise ApiError("status must be 'published', 'unpublished' or 'draft'", code='invalid_filter')
    needle = (search or '').strip().lower()
    found = []
    last_runs = history.last_run_times()
    for name, content in store.iter_saved():
        try:
            summary = to_summary(name, content, last_runs)
        except (ValueError, IndexError):  # a query with no readable version
            continue
        if collection and summary['collection'] != collection:
            continue
        if connection and summary['connection_name'] != connection:
            continue
        if needle and needle not in name.lower() and needle not in summary['description'].lower() \
                and not any(needle in t.lower() for t in summary['tags']):
            continue
        if status == 'published' and summary['published_version'] is None:
            continue
        if status == 'unpublished' and summary['published_version'] is not None:
            continue
        if status == 'draft' and not summary['has_draft']:
            continue
        found.append(summary)
    return sorted(found, key=lambda s: s['name'])


# --------------------------------------------------------------------------------------
# Writes
# --------------------------------------------------------------------------------------

def _legacy_body(data, name, caller):
    """A v1 version body as the shape definitions.validate_definition() checks - the one set of saving rules
    shared with the legacy route and collection import."""
    if not isinstance(data, dict):
        raise ApiError('The request body must be a JSON object', code='invalid_body')
    unknown = sorted(set(data) - {'name', 'description', 'author', 'tags', 'query_type', 'sql', 'connection_name',
                                  'parameters', 'cache_ttl', 'columns', 'column_types', 'agent_writes',
                                  'max_affected_rows',
                                  'mask', 'mcp', 'record_parameters', 'collection', 'publish', 'keyset',
                                  'steps', 'result',
                                  *QUERY_LIMIT_FIELDS,
                                  *LIFECYCLE_FIELDS,
                                  *_MONGO_FIELDS})
    if unknown:
        raise ApiError(f"Unknown field(s): {', '.join(unknown)}", code='unknown_field')
    # caller_key_name() is '-' on a server with no keys at all - which is the admin acting, so name them that way
    body = {'filename': name, 'author': data.get('author') or (caller if caller not in (None, '', '-') else 'admin'),
            'description': data.get('description'), 'tags': data.get('tags', []),
            'query_type': data.get('query_type', 'sql'), 'query_parameters': data.get('parameters') or {},
            'connection_name': data.get('connection_name'), 'cache_ttl': data.get('cache_ttl'),
            'column_descriptions': data.get('columns'), 'column_types': data.get('column_types'),
            'agent_writes': data.get('agent_writes'),
            'max_affected_rows': data.get('max_affected_rows'), 'mask': data.get('mask'), 'keyset': data.get('keyset'),
            'mcp': data.get('mcp', True), 'record_parameters': data.get('record_parameters'),
            **{field: data.get(field) for field in (*QUERY_LIMIT_FIELDS, *LIFECYCLE_FIELDS)}}
    if body['query_type'] == 'sql':
        body['sql_query'] = data.get('sql')
    for key in ('steps', 'result'):  # ADR 0040: statements in one transaction, in place of sql
        if data.get(key) is not None:
            body[key] = data[key]
    for key in _MONGO_FIELDS:
        if key in data:
            body[key] = data[key]
    if 'collection' in data:
        body['collection'] = data['collection']
    return body


def _publish_flag(data):
    value = data.get('publish', False)
    if not isinstance(value, bool):
        raise ApiError('publish must be true or false', code='invalid_body')
    return value


def _record(fields, describe):
    """A new version's result columns (ADR 0034), described before it's saved - so a declared type the database
    contradicts refuses the save - or None when this save doesn't describe (configuration as code: a server applying
    many queries at start must not wait on their databases). A keyset naming a column its result doesn't have is
    refused here too."""
    from .. import keyset, resultcolumns
    record = resultcolumns.record_for(fields) if describe else None
    if fields.get('keyset') and record and record.get('columns'):
        keyset.check_columns(keyset.parse(fields['keyset']), [column['name'] for column in record['columns']])
    return record


def create(data, caller, describe=True, permission=None):
    """A new saved query with its first version - a draft unless ``publish`` is true. 409 if the name is taken. In a
    collection that keys or roles are granted it is reach they didn't have, so ``permission`` needs access.write, as for
    moving one there; left out, the caller has decided that (a configuration file's, which is an owner's)."""
    name = data.get('name') if isinstance(data, dict) else None
    store.saved_path_for_name(name)
    if store.saved_query_exists(name):
        raise ApiError(f"A saved query named '{name}' already exists - add a version to it instead", 409,
                       code='query_exists')
    publish = _publish_flag(data)
    fields, collection = definitions.validate_definition(_legacy_body(data, name, caller))
    gained = {'keys': [], 'roles': []}
    if collection is not definitions.NO_COLLECTION_GIVEN:
        gained = {k: v['gain'] for k, v in collection_admin.access_change(None, collection).items()}
        if permission is not None:
            adminroles.require_to_widen_access(permission, gained, f"Creating '{name}' in collection '{collection}'")
    record = _record(fields, describe)
    _, number = store.save_version(name, fields, collection, publish=publish)
    if record is not None:
        from .. import resultcolumns
        resultcolumns.save(name, number, record)
    changes = {'version': number, 'connection_name': fields.get('connection_name'), 'published': publish}
    if collection is not definitions.NO_COLLECTION_GIVEN:
        changes.update(collection=collection, keys_gaining_access=gained['keys'],
                       roles_gaining_access=gained['roles'])
    store.record_audit(caller, 'save_query', name, changes)
    return number


def _base_version(content):
    """The version a new one is written over: the published one, or else the newest."""
    number = store.read_published(content)
    if number is None:
        numbers = store.version_numbers(content)
        number = max(numbers) if numbers else None
    return content.get(str(number)) or {} if number is not None else {}


def add_version(name, data, caller, keep=('mcp', 'record_parameters', *QUERY_LIMIT_FIELDS, *LIFECYCLE_FIELDS),
                describe=True):
    """The next version of an existing query - a draft unless ``publish`` is true. Its collection is the query's,
    changed through update() rather than here.

    A field in ``keep`` that the body leaves out is the query's own - its published version's, or else its newest
    one's - not the default. `mcp` is by default: it's switched in place (PATCH .../versions/{n}), not with the
    definition, so a new version that doesn't name it - the Console's editor never does - mustn't put a query an
    administrator took off MCP back on. Configuration as code keeps `mask` the same way. A query's own limits are kept
    too: a client saving new SQL mustn't lift the limits protecting the database behind it - null clears one. And its
    lifecycle (lifecycle.py): a new version of a deprecated query is deprecated, unless it says otherwise. And whether
    run history keeps parameter values: a new version doesn't start keeping, or stop keeping, them unasked."""
    name, content = load(name)
    if isinstance(data, dict) and ('name' in data or 'collection' in data):
        raise ApiError("A new version can't change the query's name or collection - PATCH the query for its "
                       'collection', code='invalid_body')
    publish = _publish_flag(data)
    body = _legacy_body(data, name, caller)
    base = _base_version(content)
    for field in keep:
        if field not in data:
            body[field] = base.get(field, True) if field == 'mcp' else base.get(field)
    fields, _ = definitions.validate_definition(body)
    record = _record(fields, describe)
    from .. import resultcolumns
    report = resultcolumns.change_report(name, record) if record is not None else None
    _, number = store.save_version(name, fields, publish=publish)
    if record is not None:
        resultcolumns.save(name, number, record)
    audited = {'version': number, 'connection_name': fields.get('connection_name'), 'published': publish}
    breaking = [c for c in (report or {}).get('changes', []) if c['breaking']]
    if breaking:  # what it changes for callers, against the published version - and who ran that lately
        audited['result_columns'] = {'against': report['against'], 'breaking': breaking, 'callers': report['callers']}
    store.record_audit(caller, 'save_query', name, audited)
    return number


def publish(name, version, caller):
    name, _ = load(name)
    if not isinstance(version, int) or isinstance(version, bool):
        raise ApiError('version must be an integer', code='invalid_body')
    previous = store.publish_version(name, version)
    if previous != version:
        from .. import resultcolumns
        audited = {'version': {'from': previous, 'to': version}}
        breaking = [c for c in resultcolumns.compare(resultcolumns.load(name, previous) if previous else None,
                                                     resultcolumns.load(name, version)) if c['breaking']]
        if breaking:
            audited['result_columns'] = {'breaking': breaking}
        store.record_audit(caller, 'publish_query', name, audited)


def unpublish(name, caller):
    name, _ = load(name)
    previous = store.unpublish(name)
    if previous is not None:
        store.record_audit(caller, 'unpublish_query', name, {'version': previous})


def validate(data, caller):
    """Check a definition without saving it - the editor's Validate button. Never raises for a problem with the
    definition itself: every problem found is returned, alongside what the SQL uses (placeholders, tables)."""
    errors = []
    sql = data.get('sql') if isinstance(data, dict) else None
    fields = None
    try:
        fields, _ = definitions.validate_definition(_legacy_body(data, 'draft', caller))
    except ApiError as error:
        errors.append({'message': error.message, **({'parameters': error.extra['errors']}
                                                     if isinstance(error.extra.get('errors'), dict) else {})})
    dialect, details = None, {}
    connection_name = data.get('connection_name') if isinstance(data, dict) else None
    if isinstance(connection_name, str) and connection_name:
        try:
            details = store.get_connection(connection_name)
            dialect = details['db']
        except ApiError:
            errors.append({'message': f"Connection '{connection_name}' not found", 'field': 'connection_name'})
    tables = []
    if isinstance(sql, str) and sql.strip():
        try:
            sqltools.validate_sql(sql, dialect=dialect, jdbc_url=details.get('jdbc_url'))
        except ApiError as error:
            errors.append({'message': error.message, 'field': 'sql'})
        flow = sqlflow.extract_flow(sql, dialect)
        tables = flow.get('tables') or []
    # Its result columns (ADR 0034), described as a save would - and, for a new version of a query that has a
    # published one, what that changes for its callers: the editor warns before publishing a breaking change
    record = report = None
    if not errors and fields is not None:
        from .. import resultcolumns
        try:
            record = resultcolumns.record_for(fields)
        except ApiError as error:
            errors.append({'message': error.message, 'field': 'column_types'})
        name = data.get('name') if isinstance(data, dict) else None
        if record is not None and isinstance(name, str) and store.saved_query_exists(name):
            report = resultcolumns.change_report(name, record)
    return {'valid': not errors, 'errors': errors,
            'placeholders': list(sqltools.placeholder_names(sql)) if isinstance(sql, str) else [],
            'tables': tables, 'result_columns': record, 'changes': report}
