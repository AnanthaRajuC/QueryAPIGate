"""Connections as the Management API presents them (/api/v1/connections, BACKLOG #72).

A connection is stored as its database type, active flag and a details object (host, port, user, password,
database, plus any driver option the runner passes through - sslmode, jdbc_url, jar, ...). Passwords never leave
the server: responses mask a literal or encrypted one, and echoing the mask back keeps the stored value - and the same
goes for a secret in any other field, such as a JDBC URL's (connsecrets.py). Every change is audited exactly as the
legacy routes audit theirs (the password only ever as "changed").
"""
import hashlib
import json
import re

from flask import g, has_request_context

from .. import config, connsecrets, duckfiles, engine, masking, metrics, pool, schema, scope, secretrefs, store
from ..db import DEFAULT_WORKSPACE
from ..errors import ApiError

# Fields the server owns or computes; never stored from a request.
_SERVER_FIELDS = ('name', 'created_at', 'updated_at', 'usage', 'example')
# A connection's own fields; every other one is a driver option, given under `options` (rc1, B8: a field the API
# didn't know became one, so a typo - `hots` - was saved as an option and `bogus` answered 201).
TOP_FIELDS = ('db', 'active', 'host', 'port', 'user', 'password', 'database', 'credentials', 'max_connections')
_NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$')
# What may change on an H2 or JDBC connection without choosing what it opens: everything else - a URL, a jar, a
# driver option - can name a file, or code, on this server.
_NOT_OPENING = ('active', 'password', 'created_at', 'updated_at', 'example')


def _local_files(details):
    """What decides which files on this server a connection opens, comparable between two versions of it - or None
    for one that opens none: a server database, or DuckDB in memory reading only remote storage."""
    if not isinstance(details, dict):
        return None
    db = details.get('db')
    if db in store.SERVER_DB_TYPES:
        return None
    if db == 'sqlite':
        return json.dumps([db, details.get('database')], default=str)
    if db == 'duckdb':
        database = details.get('database') or ':memory:'
        local = sorted(str(p) for p in details.get('allowed_paths') or ()
                       if not (isinstance(p, str) and p.startswith(duckfiles.REMOTE_SCHEMES)))
        if database == ':memory:' and not local:
            return None
        return json.dumps([db, database, local], default=str)
    # H2, JDBC, and a type this list doesn't know: all of it but what can't name a file
    return json.dumps({k: v for k, v in details.items() if k not in _NOT_OPENING}, sort_keys=True, default=str)


def refuse_local_files(after, before=None):
    """Setting up or changing what a connection opens on this server's disk - a SQLite, H2 or JDBC connection, a
    DuckDB file or local `allowed_paths` - takes a server-wide role. Whoever chooses the path reads any file the
    server can: another workspace's database, a secret's file. A role from a workspace membership still runs these
    connections, and changes what doesn't choose a file (its name in queries, `active`, a password); outside a
    request - the CLI, startup - it is the server's own doing."""
    opens = _local_files(after)
    if opens is None or (before is not None and opens == _local_files(before)) or not has_request_context():
        return
    permission = getattr(g, 'permission', None)
    if permission is None or getattr(permission, 'server_wide', True):
        return
    raise ApiError('A connection that opens files on this server - SQLite, H2, JDBC, a DuckDB file or local '
                   'allowed_paths - is set up by a server-wide role: a role in a workspace could otherwise read any '
                   "file the server can. Ask a server administrator, or use remote storage (s3://, https://...)",
                   403, code='role_forbidden', capability='connections.write', role=permission.role)


def audit_changes(before, after):
    """A connection's changed fields for the audit log: the password only ever as 'changed', and the store's own
    updated_at left out (it differs whenever two saves fall in different seconds)."""
    keys = set(before or {}) | set(after or {})
    diff = {k: {'from': (before or {}).get(k), 'to': (after or {}).get(k)} for k in sorted(keys)
            if (before or {}).get(k) != (after or {}).get(k)}
    diff.pop('updated_at', None)
    for key, change in diff.items():
        shown = {way: connsecrets.mask_details({key: value})[key] for way, value in change.items()}
        diff[key] = 'changed' if key == 'password' or shown['from'] == shown['to'] else shown
    return diff


def _masked(name, details):
    return connsecrets.mask_details(store.mask_passwords({name: details})[name])


def to_item(name, details):
    """The list shape: what identifies a connection and its live usage - never credentials or driver options."""
    usage = metrics.summary_for_connection(name)
    details = connsecrets.mask_details(details)
    return {
        'name': name, 'db': details.get('db'), 'active': bool(details.get('active', True)),
        'host': details.get('host') or None, 'port': details.get('port') or None,
        'database': details.get('database') if isinstance(details.get('database'), str) else None,
        'user': details.get('user') or None, 'example': details.get('example') is True,
        'max_connections': details.get('max_connections') if isinstance(details.get('max_connections'), int)
        and not isinstance(details.get('max_connections'), bool) else None,
        'created_at': details.get('created_at'), 'updated_at': details.get('updated_at'),
        'usage': {'queries': usage.get('queries', 0), 'errors': usage.get('errors', 0), 'rows': usage.get('rows', 0),
                  'avg_duration_ms': usage.get('avg_duration_ms')},
    }


def to_detail(name, details):
    """One connection with every field, the password masked; driver options under `options`."""
    masked = _masked(name, details)
    known = (*TOP_FIELDS, 'created_at', 'updated_at', 'example')
    return {**to_item(name, details), 'password': masked.get('password'),
            'options': {k: v for k, v in masked.items() if k not in known}}


def etag(details):
    state = json.dumps({k: v for k, v in details.items()}, sort_keys=True, default=str)
    return '"' + hashlib.sha256(state.encode()).hexdigest()[:32] + '"'


def load(name):
    details = store.read_connections().get(name) if isinstance(name, str) else None
    if details is None:
        raise ApiError(f"Connection '{name}' not found", 404, code='connection_not_found')
    return details


def list_items():
    return [to_item(name, details) for name, details in sorted(store.read_connections().items())]


def _fields(data):
    """A request body's connection fields: everything but the server-owned ones, with `options` flattened in."""
    if not isinstance(data, dict):
        raise ApiError('The request body must be a JSON object', code='invalid_body')
    options = data.get('options') or {}
    if not isinstance(options, dict):
        raise ApiError('options must be a JSON object', code='invalid_body')
    unknown = sorted(set(data) - {*_SERVER_FIELDS, *TOP_FIELDS, 'options'})
    if unknown:
        raise ApiError(f"Unknown field(s): {', '.join(unknown)} - a driver option goes under options, as "
                       f'{{"options": {{"{unknown[0]}": ...}}}}', code='unknown_field')
    fields = {k: v for k, v in data.items() if k not in (*_SERVER_FIELDS, 'options')}
    clash = sorted(set(options) & set(fields))
    if clash:
        raise ApiError(f"Set {', '.join(clash)} directly, not inside options", code='invalid_body')
    if 'active' in fields and not isinstance(fields['active'], bool):
        raise ApiError('active must be true or false', code='invalid_body')
    cap = fields.get('max_connections')
    if 'max_connections' in fields and cap is not None and (not isinstance(cap, int) or isinstance(cap, bool)
                                                            or not 1 <= cap <= 100000):
        raise ApiError('max_connections must be an integer from 1 to 100000, or null for no limit',
                       code='invalid_body')
    if 'db' in fields and fields['db'] not in config.SUPPORTED_DB_TYPES:
        raise ApiError(f"db must be one of: {', '.join(config.SUPPORTED_DB_TYPES)}", code='invalid_body')
    return {**options, **fields}


def create(data, actor):
    name = data.get('name') if isinstance(data, dict) else None
    if not isinstance(name, str) or not _NAME_RE.match(name):
        raise ApiError("A connection name is 1-100 letters, digits, spaces, '.', '_' or '-', starting with a letter or "
                       'digit', code='invalid_name')
    if name in store.read_connections():
        raise ApiError(f"A connection named '{name}' already exists", 409, code='connection_exists')
    fields = _fields(data)
    if 'db' not in fields:
        raise ApiError(f"db is required - one of: {', '.join(config.SUPPORTED_DB_TYPES)}", code='invalid_body')
    fields.setdefault('active', True)
    connsecrets.refuse_masks(fields)
    refuse_local_files(fields)
    secretrefs.refuse_member_references(fields)
    store.update_connections({name: fields})
    after = store.read_connections()[name]
    store.record_audit(actor, 'create_connection', name, _masked(name, after))
    pool.close_pooled_connections()  # a name used before (deleted, then re-created) must not reuse its old sockets
    return name


def update(name, data, actor):
    """Merge the given fields into the stored connection - anything not mentioned (driver options included) is
    kept; a field set to null is removed; a mask - the password's, or a secret's in another field sent back as it was
    shown - keeps what is stored."""
    masking.forget_schema(name)  # its tables may differ now: masking traces against a fresh schema
    before = load(name)
    fields = _fields(data)
    merged = {k: v for k, v in before.items() if k not in ('created_at', 'updated_at')}
    for key, value in fields.items():
        if value is None and key not in ('db', 'active'):
            merged.pop(key, None)
        else:
            merged[key] = connsecrets.restore(key, value, before.get(key))
    connsecrets.refuse_masks({key: merged[key] for key in fields if key in merged})
    if 'password' not in fields and 'password' in before:
        merged['password'] = config.PASSWORD_MASK  # keep the stored (possibly encrypted) value as it is
    refuse_local_files(merged, before)
    secretrefs.refuse_member_references(merged, before)
    store.update_connections({name: merged})
    after = store.read_connections()[name]
    changes = audit_changes(before, after)
    if changes:
        store.record_audit(actor, 'update_connection', name, changes)
    pool.close_pooled_connections()  # new settings or credentials must not be served by old connections


def delete(name, reason, actor):
    masking.forget_schema(name)  # its tables may differ now: masking traces against a fresh schema
    before = load(name)
    if not isinstance(reason, str) or not reason.strip():
        raise ApiError('A reason is required to delete a connection', code='reason_required')
    store.delete_connection(name)
    store.record_audit(actor, 'delete_connection', name, {**_masked(name, before), 'deleted_reason': reason.strip()})
    pool.close_pooled_connections()  # a removed connection must not keep serving from idle sockets


def _probe_details(data):
    """Connection fields to try: given directly (a form not saved yet), or a saved connection's own when only its
    name is given - with a masked password, or a masked secret in another field, resolved to the stored one."""
    if not isinstance(data, dict):
        raise ApiError('The request body must be a JSON object', code='invalid_body')
    name = data.get('name')
    if name and not data.get('db'):
        return None, name
    fields = _fields(data)
    if fields.get('db') not in config.SUPPORTED_DB_TYPES:
        raise ApiError(f"db must be one of: {', '.join(config.SUPPORTED_DB_TYPES)}", code='invalid_body')
    if fields.get('password') == config.PASSWORD_MASK:
        fields['password'] = store.read_connections().get(name or '', {}).get('password', '')
    saved = store.read_connections().get(name) if name else None
    fields = {key: connsecrets.restore(key, value, (saved or {}).get(key)) for key, value in fields.items()}
    connsecrets.refuse_masks(fields)
    refuse_local_files(fields, saved)  # a probe opens it too
    secretrefs.refuse_member_references(fields, saved, probe=True)  # and sends its secret to the host it names
    return store.resolve_ad_hoc(fields), None


def _unreachable(error):
    """A probe that could not reach the database (502): the same error, with a stable code for the Management API."""
    if error.status == 502:
        return ApiError(error.message, 502, code='connection_failed', **error.extra)
    return error


def test(data):
    details, name = _probe_details(data)
    if details is None:
        details = store.resolve_ad_hoc(load(name))
    elif details.get('db') == 'duckdb':
        duckfiles.validate(details)
    try:
        return engine.test_connection(details)
    except ApiError as error:
        raise _unreachable(error) from error


def databases(data):
    details, name = _probe_details(data)
    try:
        return schema.list_databases(name) if details is None else engine.list_databases(details)
    except ApiError as error:
        raise _unreachable(error) from error


def deleted():
    """Every connection deleted in this workspace, newest first - from the audit log, the only record of one (there is
    no separate deleted-connections store). The log is the whole server's: an entry from before workspaces names none,
    and was the default workspace's."""
    workspace = scope.current()
    out = []
    for entry in reversed(store.read_audit_log()):
        if entry.get('action') != 'delete_connection':
            continue
        if (entry.get('workspace') or DEFAULT_WORKSPACE) != workspace:
            continue
        c = connsecrets.mask_details(entry.get('changes') or {})  # an entry written before secrets were masked, too
        out.append({'name': entry.get('target'), 'db': c.get('db'), 'host': c.get('host') or None,
                    'port': c.get('port') or None, 'database': c.get('database') if isinstance(c.get('database'), str)
                    else None, 'deleted_at': entry.get('timestamp'), 'deleted_by': entry.get('actor'),
                    'reason': c.get('deleted_reason')})
    return out
