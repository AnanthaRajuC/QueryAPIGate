"""Configuration as code (ADR 0014, BACKLOG #97): one file describing what a server holds - connections, destinations,
roles, saved queries, API keys' grants, descriptions, exports and webhooks - read, checked and compared with the store
here,
and the store written out as one.

The file's objects take the Management API's own fields (`POST /api/v1/connections` and so on), checked by the
functions the API uses, so a file can't declare what the API would refuse. Two differences, both because a file is
a declaration rather than a request:

- **Nothing in it is a secret.** A connection's or destination's `password`, and a webhook's `secret`, must be a
  `${VAR}` reference, expanded by the server where it runs, as today - a webhook may leave its out, and the server
  makes one (rotate it to see it). An API key carries `secret_sha256`, the hash the store keeps, never the secret.
- **A key's `role` stays live.** Through the API a role is a template a key copies once; in a file, `role: partner`
  means "this key's grants are `partner`'s", so changing the role changes its keys at the next apply.

Here: `load()` reads a file, `desired()` checks it and normalises every object, `current()` reads the store in the
same shape, `diff()` compares the two and `export()` writes the store out. Nothing in this module writes the store.

Checking happens in two layers. Everything that depends only on the file - each field, each secret, each reference
to something that must exist (in the file or in the store) - is checked by `desired()`, and every problem is reported
at once. What also depends on the store as it will be - an export against the published query it names - is checked
again when it's applied, by the same validation the API runs.
"""
import difflib
import hashlib
import json
import re

import yaml

from . import apikeys, connsecrets, db, definitions, descriptions, destinations, exports, scope, store, webhooks
from . import params as param_rules
from .errors import ApiError
from .services import access
from .services import queries as query_service

FORMAT = 'queryapigate-config'
FORMAT_VERSION = 1
# Every kind, in the order apply writes them: each only refers to kinds before it.
KINDS = ('connections', 'destinations', 'queries', 'roles', 'api_keys', 'descriptions', 'exports', 'webhooks')
SECRET = '<stored secret>'  # a password the store holds as a value (literal or encrypted): compared, never shown
CHANGED = '<changed>'  # how a diff shows a key's secret hash changing
MAX_PROBLEMS = 50
_FAILED = object()  # what _Problems.check() returns for a check that raised
_NOT_GIVEN = object()  # a query file shape's mask or mcp the file left out (_KEPT_UNLESS_GIVEN)

_HASH_RE = re.compile(r'^[0-9a-f]{64}$')
_VAR_UNSAFE_RE = re.compile(r'[^A-Z0-9]+')
# The fields an object of each kind may carry in a file - the API's create fields, less what a file can't hold.
_QUERY_FIELDS = frozenset({'name', 'description', 'author', 'tags', 'query_type', 'sql', 'connection_name',
                           'parameters', 'cache_ttl', 'columns', 'agent_writes', 'max_affected_rows', 'collection',
                           'mask', 'mcp', 'record_parameters', 'mongo_collection', 'mongo_filter', 'mongo_projection',
                           'mongo_sort', 'column_types', 'keyset', 'steps', 'result', *query_service.QUERY_LIMIT_FIELDS,
                           *query_service.LIFECYCLE_FIELDS})
# What a saved query's definition is compared on - its v1 shape (query_service.to_version()), less what isn't its
# definition (version, status, timestamps) and `author`, compared only when the file gives one - as `mask` and `mcp`
# are: a file that leaves them out keeps the query's own (_KEPT_UNLESS_GIVEN), so a file written before it could hold
# them never takes a query's masking off or puts it back on MCP. A query's own limits likewise: a file that leaves them
# out never lifts the limits protecting a database (null clears one).
_QUERY_COMPARED = ('description', 'tags', 'query_type', 'sql', 'steps', 'result', 'mongo', 'connection_name',
                   'parameters', 'cache_ttl',
                   'columns', 'column_types', 'agent_writes', 'max_affected_rows', 'mask', 'mcp', 'keyset',
                   'record_parameters', *query_service.QUERY_LIMIT_FIELDS, *query_service.LIFECYCLE_FIELDS)
# whether history keeps parameter values too: a file written before it existed never switches it off
_KEPT_UNLESS_GIVEN = ('mask', 'mcp', 'record_parameters', *query_service.QUERY_LIMIT_FIELDS,
                      *query_service.LIFECYCLE_FIELDS)
_KEY_FIELDS = frozenset({'name', 'role', 'active', 'expires_at', 'secret_sha256', *access.GRANT_FIELDS})
_ROLE_FIELDS = frozenset({'name', *access.GRANT_FIELDS, *access.ROLE_ONLY_FIELDS})


class ConfigInvalid(ApiError):
    """A file that can't be applied, with every problem found: each names the object and the field."""

    def __init__(self, problems):
        shown = '; '.join(problems[:3]) + (f' (and {len(problems) - 3} more)' if len(problems) > 3 else '')
        super().__init__(f'The configuration file has {len(problems)} problem(s): {shown}', code='invalid_config',
                         problems=problems)
        self.problems = problems


def _env_ref(value):
    return store._is_env_ref(value)


# --------------------------------------------------------------------------------------
# Reading a file
# --------------------------------------------------------------------------------------

MAX_NODES = 1_000_000  # values in a document, aliases counted each time they're used


def _check_size(doc):
    """Refuse a document of more than MAX_NODES values. YAML's aliases let a small file name a huge one (the
    "billion laughs"): counted as they expand, with a stop at the limit, before anything else walks it."""
    count, stack = 0, [doc]
    while stack:
        node = stack.pop()
        count += 1
        if count > MAX_NODES:
            raise ConfigInvalid([f'The file holds more than {MAX_NODES:,} values - with YAML aliases expanded'])
        if isinstance(node, dict):
            stack.extend(node.keys())
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)


def load(text):
    """A file's text (YAML, or JSON - which YAML reads too) as the decoded document, its format checked."""
    try:
        doc = yaml.safe_load(text)
    except yaml.YAMLError as error:
        raise ConfigInvalid([f'Not valid YAML or JSON: {error}']) from None
    except RecursionError:
        raise ConfigInvalid(['Not a configuration file: it is nested too deeply']) from None
    _check_size(doc)
    if definitions.deeper_than(doc, 100):
        raise ConfigInvalid(['Not a configuration file: it is nested too deeply'])
    if not isinstance(doc, dict) or doc.get('format') != FORMAT:
        raise ConfigInvalid([f"Not a QueryAPIGate configuration file (expected format: {FORMAT})"])
    if doc.get('format_version') != FORMAT_VERSION:
        raise ConfigInvalid([f"Unsupported format_version {doc.get('format_version')!r} - this version reads "
                             f'{FORMAT_VERSION}'])
    unknown = sorted(set(doc) - {'format', 'format_version', 'workspace', *KINDS})
    if unknown:
        raise ConfigInvalid([f"Unknown section(s): {', '.join(map(str, unknown))} (known: {', '.join(KINDS)})"])
    if 'workspace' in doc and (not isinstance(doc['workspace'], str) or not scope.PREFIX_RE.match(
            f"/w/{doc['workspace']}")):
        raise ConfigInvalid(["workspace is a workspace's name: 1-100 letters, digits, '.', '_' or '-'"])
    return doc


def workspace_of(doc):
    """The workspace a file describes (ADR 0023 §6): its `workspace`, or `default` - as every file before them."""
    return doc.get('workspace') or db.DEFAULT_WORKSPACE


def _in_its_workspace(doc):
    """Act in the workspace `doc` describes - which must exist: a file fills a workspace, it doesn't make one."""
    from . import workspaces
    name = workspace_of(doc)
    if not workspaces.exists(name):
        raise ConfigInvalid([f"workspace: no workspace named '{name}' - create it first (POST /api/v1/workspaces)"])
    return scope.using(name)


class _Problems:
    """Collects every problem in a file, each with where it is, so one run reports all of them."""

    def __init__(self):
        self.items = []

    def add(self, where, message):
        if len(self.items) < MAX_PROBLEMS:
            self.items.append(f'{where}: {message}')

    def check(self, where, check, *args, **kwargs):
        """check(*args, **kwargs), recording an ApiError it raises; its result, or _FAILED after a problem."""
        try:
            return check(*args, **kwargs)
        except ApiError as error:
            self.add(where, error.message)
            return _FAILED


def _objects(doc, kind, problems):
    """{name: object} for one list section, each a mapping with a name, none twice."""
    found = {}
    entries = doc[kind]
    if not isinstance(entries, list):
        problems.add(kind, 'must be a list of objects, each with a name')
        return found
    for position, entry in enumerate(entries, 1):
        name = entry.get('name') if isinstance(entry, dict) else None
        if not isinstance(name, str) or not name:
            problems.add(f'{kind}[{position}]', 'must be an object with a name')
        elif name in found:
            problems.add(f'{kind}[{name}]', 'is listed twice')
        else:
            found[name] = entry
    return found


def _refuse_unknown(where, entry, allowed, problems):
    unknown = sorted(set(entry) - allowed)
    if unknown:
        problems.add(where, f"unknown field(s): {', '.join(unknown)}")
    return not unknown


def _check_password(where, value, problems):
    """A secret in a file is a ${VAR} reference, never a value."""
    if value in (None, ''):
        return
    if not _env_ref(value):
        problems.add(where, 'password must be a ${VAR} reference, set where the server runs, or one to a secret '
                            "provider (${file:...}) - a configuration file never holds a secret")
        return
    problems.check(where, store.refuse_server_settings, {'password': value})


# --------------------------------------------------------------------------------------
# Normalised objects - the same shape from a file and from the store, so they compare
# --------------------------------------------------------------------------------------

def _connection_from_file(where, entry, problems):
    from .services import connections
    name = entry['name']
    if not connections._NAME_RE.match(name):
        problems.add(where, "a connection name is 1-100 letters, digits, spaces, '.', '_' or '-'")
        return None
    fields = problems.check(where, connections._fields, entry)  # driver options under `options`, as the API takes them
    if fields is _FAILED:
        return None
    if 'db' not in fields:
        problems.add(where, 'db is required')
        return None
    _check_password(where, fields.get('password'), problems)
    fields.setdefault('active', True)
    problems.check(where, store.refuse_server_settings, fields)
    problems.check(where, store.refuse_store_access, fields)
    problems.check(where, connsecrets.refuse_masks, fields)
    return {k: v for k, v in fields.items() if v is not None}


def _connection_from_store(details):
    out = {k: v for k, v in details.items() if k not in ('created_at', 'updated_at', 'example')}
    if out.get('password') not in (None, '') and not _env_ref(out['password']):
        out['password'] = SECRET
    return out


def _destination_from_file(where, entry, problems):
    if problems.check(where, destinations._check_name, entry['name']) is _FAILED:
        return None
    fields = problems.check(where, destinations.validate, {k: v for k, v in entry.items() if k != 'name'})
    if fields is _FAILED:
        return None
    _check_password(where, fields.get('password'), problems)
    return fields


def _webhook_from_file(where, entry, problems):
    """A webhook (ADR 0035): the API's fields, its `as_key` checked against the file and the store
    (_check_references()), its `secret` - if the file gives one - a ${VAR} reference."""
    if problems.check(where, webhooks._check_name, entry['name']) is _FAILED:
        return None
    fields = problems.check(where, webhooks.validate,
                            {k: v for k, v in entry.items() if k not in ('name', 'secret', 'as_key')})
    if fields is _FAILED:
        return None
    as_key = entry.get('as_key')
    if as_key is not None:
        if not isinstance(as_key, str):
            problems.add(where, "as_key is an API key's name")
        fields['as_key'] = as_key
    if fields.get('description') is None:
        fields.pop('description', None)
    if 'secret' in entry:
        if not _env_ref(entry['secret']):
            problems.add(where, 'secret must be a ${VAR} reference, set where the server runs - or left out, for the '
                                'server to make one - a configuration file never holds a secret')
        else:
            problems.check(where, store.refuse_server_settings, {'password': entry['secret']})
        fields['secret'] = entry['secret']
    return fields


def _webhook_from_store(details):
    out = {k: details[k] for k in ('url', 'types', 'filters', 'active') if k in details}
    out.setdefault('filters', {})
    out.setdefault('active', True)
    for field in ('as_key', 'description'):
        if details.get(field) is not None:
            out[field] = details[field]
    secret = details.get('secret')
    out['secret'] = secret if _env_ref(secret) else SECRET
    return out


def _destination_from_store(destination):
    out = {k: destination[k] for k in destinations.FIELDS if k in destination}
    if out.get('password') not in (None, '') and not _env_ref(out['password']):
        out['password'] = SECRET
    return out


def _grants_from_file(where, entry, problems):
    named = problems.check(where, apikeys.require_connections, entry.get('connections'))
    fields = {field: entry.get(field) for field in access.GRANT_FIELDS}
    grants = problems.check(where, apikeys.normalize_grants, **fields)  # the rest checked too: every problem at once
    return None if grants is _FAILED or named is _FAILED else access._grants(grants)


def _role_from_file(where, entry, problems):
    if not _refuse_unknown(where, entry, _ROLE_FIELDS, problems):
        return None
    if not apikeys._NAME_RE.match(entry['name']):
        problems.add(where, "a role name is 1-100 letters, digits, spaces, '.', '_' or '-'")
        return None
    bound = problems.check(where, apikeys._validate_claim_binding, entry.get('require_claim_binding'))
    if bound is _FAILED:
        return None
    if bound and 'connections' not in entry:
        entry = {**entry, 'connections': []}  # as through the API: a claim-bound role reaches no connection
    grants = _grants_from_file(where, entry, problems)
    if grants is None:
        return None
    role = {**grants, 'require_claim_binding': bound}
    if problems.check(where, apikeys._check_claim_bound_role, role) is _FAILED:
        return None
    return role


def _key_from_file(where, entry, problems):
    """A key as {'grants', 'role', 'active', 'expires_at', 'secret_sha256'}; its grants resolved from its role later
    (_resolve_roles()), when every role is known."""
    if not _refuse_unknown(where, entry, _KEY_FIELDS, problems):
        return None
    if not apikeys._NAME_RE.match(entry['name']):
        problems.add(where, "a key name is 1-100 letters, digits, spaces, '.', '_' or '-'")
        return None
    secret_hash = entry.get('secret_sha256')
    if secret_hash is not None and (not isinstance(secret_hash, str) or not _HASH_RE.match(secret_hash)):
        problems.add(where, 'secret_sha256 must be the SHA-256 of the secret, as 64 lowercase hex digits - '
                            '`queryapigate config new-key` makes a secret and prints both')
    active = entry.get('active', True)
    if not isinstance(active, bool):
        problems.add(where, 'active must be true or false')
    expires_at = problems.check(where, apikeys._validate_expiry, entry.get('expires_at'))
    expires_at = None if expires_at is _FAILED else expires_at
    role = entry.get('role')
    if role is not None:
        given = sorted(field for field in access.GRANT_FIELDS if field in entry)
        if not isinstance(role, str):
            problems.add(where, 'role must be the name of a role')
        elif given:
            problems.add(where, f"a key with a role takes its grants from it - leave out {', '.join(given)}, or the "
                                'role')
        grants = None
    else:
        grants = _grants_from_file(where, entry, problems)
    return {'grants': grants, 'role': role, 'active': active, 'expires_at': expires_at,
            'secret_sha256': secret_hash}


def _key_from_store(entry, secret_hash):
    return {'grants': access._grants(entry), 'role': entry.get('created_from_role'),
            'active': entry.get('active', True) is not False, 'expires_at': entry.get('expires_at'),
            'secret_sha256': secret_hash}


def _query_shape(fields, collection):
    """A saved query's definition as compared and shown: its v1 fields, and its collection."""
    version = query_service.to_version({}, 0, fields)
    shape = {field: version[field] for field in _QUERY_COMPARED}
    shape['author'] = fields.get('author')
    shape['collection'] = collection
    return shape


def _query_from_file(where, entry, problems):
    if not _refuse_unknown(where, entry, _QUERY_FIELDS, problems):
        return None
    name = entry['name']
    if problems.check(where, store.saved_path_for_name, name) is _FAILED:
        return None
    body = problems.check(where, query_service._legacy_body, {**entry, 'author': entry.get('author') or 'config'},
                          name, 'config')
    if body is _FAILED:
        return None
    validated = problems.check(where, definitions.validate_definition, body)
    if validated is _FAILED:
        return None
    fields, collection = validated
    shape = _query_shape(fields, None if collection is definitions.NO_COLLECTION_GIVEN else collection)
    if 'author' not in entry:
        shape['author'] = None  # not compared: an apply records 'config' as the author of what it writes
    for field in _KEPT_UNLESS_GIVEN:
        if field not in entry:
            shape[field] = _NOT_GIVEN  # not compared: an apply keeps the query's own
    return shape


def _query_from_store(content):
    """The published definition, or None for a query with only drafts; and whether there's a newer draft."""
    published = store.read_published(content)
    numbers = store.version_numbers(content)
    latest = max(numbers) if numbers else None
    if published is None:
        return None, latest
    return (_query_shape(content[str(published)], store.read_collection(content)),
            latest if latest is not None and latest > published else None)


def _descriptions_from_file(where, items, problems):
    if not isinstance(items, list):
        problems.add(where, 'must be a list of {table, column, description}')
        return None
    validated = problems.check(where, descriptions.validate_items, items)
    if validated is _FAILED:
        return None
    return {(table, column): text for table, column, text in validated}


def _descriptions_from_store(connection_name):
    return {(item['table'] or '', item['column'] or ''): item['description']
            for item in descriptions.list_for(connection_name)}


def _export_from_file(where, entry, problems):
    from .exports import _NAME_RE
    if not _NAME_RE.match(entry['name']):
        problems.add(where, "an export's name is 1-100 letters, digits, '.', '_' or '-'")
        return None
    fields = problems.check(where, exports.check_fields, {k: v for k, v in entry.items() if k != 'name'})
    return None if fields is _FAILED else fields


def _export_from_store(export):
    return {k: export[k] for k in exports.FIELDS if k in export}


# --------------------------------------------------------------------------------------
# The file, checked; the store, read
# --------------------------------------------------------------------------------------

def desired(doc):
    """{kind: {name: normalised object}} for every kind the file has; ConfigInvalid listing every problem.

    `descriptions` is keyed by connection name, each a {(table, column): description} map."""
    problems = _Problems()
    out = {}
    readers = {'connections': _connection_from_file, 'destinations': _destination_from_file,
               'roles': _role_from_file, 'queries': _query_from_file, 'api_keys': _key_from_file,
               'exports': _export_from_file, 'webhooks': _webhook_from_file}
    for kind in KINDS:
        if kind not in doc:
            continue
        if kind == 'descriptions':
            section = doc[kind]
            if not isinstance(section, dict):
                problems.add(kind, 'must map each connection name to a list of {table, column, description}')
                continue
            out[kind] = {name: _descriptions_from_file(f'descriptions[{name}]', items, problems)
                         for name, items in section.items()}
            continue
        out[kind] = {name: readers[kind](f'{kind}[{name}]', entry, problems)
                     for name, entry in _objects(doc, kind, problems).items()}
    if not problems.items:
        _check_references(out, problems)
    if problems.items:
        raise ConfigInvalid(problems.items)
    _resolve_roles(out)
    return out


def _check_references(wanted, problems):
    """Everything an object names must exist: in the file, or in the store already."""
    def names(kind, stored):
        return set(wanted.get(kind, {})) | set(stored)

    connections = names('connections', store.read_connections())
    roles = names('roles', apikeys.list_roles())
    query_names = names('queries', (row[0] for row in store.latest_versions()))
    destination_names = names('destinations', (d['name'] for d in destinations.list_all()))
    collections = set(store.collection_members())
    collections |= {q['collection'] for q in wanted.get('queries', {}).values() if q and q['collection']}
    for name, query in wanted.get('queries', {}).items():
        if query['connection_name'] and query['connection_name'] not in connections:
            problems.add(f'queries[{name}]', f"connection_name '{query['connection_name']}' is no connection, in the "
                                             'file or on the server')
    for kind in ('roles', 'api_keys'):
        for name, entry in wanted.get(kind, {}).items():
            grants = entry['grants'] if kind == 'api_keys' else entry
            if kind == 'api_keys' and entry['role'] is not None and entry['role'] not in roles:
                problems.add(f'{kind}[{name}]', f"role '{entry['role']}' is no role, in the file or on the server")
            for collection in (grants or {}).get('collections', []):
                if collection not in collections:
                    problems.add(f'{kind}[{name}]', f"collection '{collection}' has no queries, in the file or on the "
                                                    'server')
    stored_keys = apikeys.list_keys()
    for name, entry in wanted.get('api_keys', {}).items():
        if name not in stored_keys and entry['secret_sha256'] is None:
            problems.add(f'api_keys[{name}]', 'a new key needs secret_sha256 - `queryapigate config new-key` makes a '
                                              'secret and prints its hash')
    for name in wanted.get('descriptions', {}):
        if name not in connections:
            problems.add(f'descriptions[{name}]', 'is no connection, in the file or on the server')
    keys = names('api_keys', stored_keys)
    for name, webhook in wanted.get('webhooks', {}).items():
        if webhook.get('as_key') is not None and webhook['as_key'] not in keys:
            problems.add(f'webhooks[{name}]', f"as_key '{webhook['as_key']}' is no API key, in the file or on the "
                                              'server')
    for name, export in wanted.get('exports', {}).items():
        if export['query'] not in query_names:
            problems.add(f'exports[{name}]', f"query '{export['query']}' is no saved query, in the file or on the "
                                             'server')
        if export['destination'] not in destination_names:
            problems.add(f'exports[{name}]', f"destination '{export['destination']}' is no destination, in the file or "
                                             'on the server')


def _resolve_roles(wanted):
    """A key with a role has that role's grants: as the file declares the role, or else as the store holds it."""
    stored = None
    for entry in wanted.get('api_keys', {}).values():
        if entry['role'] is None:
            continue
        role = wanted.get('roles', {}).get(entry['role'])
        if role is None:
            stored = apikeys.list_roles() if stored is None else stored
            role = access.role_fields(stored[entry['role']])
        entry['grants'] = {k: v for k, v in role.items() if k not in access.ROLE_ONLY_FIELDS}  # a key's grants only


def current(kinds=KINDS, examples=False):
    """{kind: {name: normalised object}} as the store holds them now. The bundled examples (`queryapigate examples
    load`) are left out unless `examples`. Queries carry a third element: (shape, newer draft)."""
    out = {}
    if 'connections' in kinds:
        out['connections'] = {name: _connection_from_store(details)
                              for name, details in sorted(store.read_connections().items())
                              if examples or details.get('example') is not True}
    if 'destinations' in kinds:
        out['destinations'] = {d['name']: _destination_from_store(d) for d in destinations.list_all()}
    if 'roles' in kinds:
        out['roles'] = {name: access.role_fields(entry) for name, entry in sorted(apikeys.list_roles().items())
                        if examples or entry.get('example') is not True}
    if 'queries' in kinds:
        out['queries'] = {}
        for name, content in store.iter_saved():
            if examples or not store.read_example(content):
                out['queries'][name] = _query_from_store(content)
    if 'api_keys' in kinds:
        hashes = apikeys.secret_hashes()
        out['api_keys'] = {name: _key_from_store(entry, hashes[name])
                           for name, entry in sorted(apikeys.list_keys().items())
                           if examples or entry.get('example') is not True}
    if 'descriptions' in kinds:
        out['descriptions'] = {name: found for name in sorted(store.read_connections())
                               if (found := _descriptions_from_store(name))}
    if 'exports' in kinds:
        out['exports'] = {e['name']: _export_from_store(e) for e in exports.list_all()}
    if 'webhooks' in kinds:
        out['webhooks'] = {name: _webhook_from_store(details) for name, details in webhooks.stored_all()}
    return out


# --------------------------------------------------------------------------------------
# What applying the file would change
# --------------------------------------------------------------------------------------

def _not_given(query):
    """The fields of a query's file shape that the file left out, and so aren't compared."""
    return (*(('author',) if query['author'] is None else ()),
            *(field for field in _KEPT_UNLESS_GIVEN if query[field] is _NOT_GIVEN))


def _changes(before, after, ignore=()):
    """{field: {'from', 'to'}} for every field that differs."""
    fields = (set(before) | set(after)) - set(ignore)
    return {field: {'from': before.get(field), 'to': after.get(field)} for field in sorted(fields)
            if before.get(field) != after.get(field)}


def _without_secrets(changes):
    """A connection's changes with a secret in one hidden - a JDBC URL's password, say - as everywhere it's shown."""
    out = {}
    for field, change in changes.items():
        shown = {way: connsecrets.mask_details({field: value})[field] for way, value in change.items()}
        out[field] = shown if shown['from'] != shown['to'] else {'from': CHANGED, 'to': CHANGED}
    return out


def _key_fields(key):
    """A key flattened for comparing: its grants, `active`, `expires_at` and whether its secret changes."""
    return {**(key['grants'] or {}), 'active': key['active'], 'expires_at': key['expires_at']}


def _managed():
    """{(kind, name)} for every object a configuration file manages (ADR 0014)."""
    return {(row[0], row[1]) for row in db.connection().execute(
        'SELECT kind, name FROM config_managed WHERE workspace = ?', (scope.current(),)).fetchall()}


def diff(doc, prune=False):
    """What applying `doc` would do: {'changes': [...], 'not_in_file': [...]}.

    Each change is {'kind', 'name', 'action': 'create' | 'update' | 'delete', 'fields': {field: {'from', 'to'}},
    'notes'}. A saved query's update is a new version (published) when its definition changes, and a move when only
    its collection does. With `prune`, what a file manages (it created, changed or named it) and this one doesn't
    have is deleted - and a managed connection's descriptions this one doesn't list. `not_in_file` names the rest of
    what the server holds, of the kinds the file has, that the file doesn't: applying leaves it alone. All of it in
    the file's workspace (workspace_of())."""
    with _in_its_workspace(doc):
        return _plan(desired(doc), prune)['result']


def _plan(wanted, prune):
    have = current(tuple(wanted), examples=True)  # a file may name the bundled examples too
    ours = current(tuple(wanted))  # but one that doesn't hasn't left them out: they're not listed below
    managed = _managed() if prune else set()
    changes, deletes, not_in_file = [], [], []
    for kind in KINDS:
        if kind not in wanted:
            continue
        for name, after in wanted[kind].items():
            change = _change(kind, name, have[kind].get(name), after, prune and (kind, name) in managed)
            if change is not None:
                changes.append(change)
        for name in ours[kind]:
            if name in wanted[kind]:
                continue
            if (kind, name) in managed:
                deletes.append({'kind': kind, 'name': name, 'action': 'delete', 'fields': {},
                                'notes': _delete_notes(kind, name)})
            else:
                not_in_file.append({'kind': kind, 'name': name})
    # deletes last, and in reverse: an export before the destination it writes to
    order = {kind: i for i, kind in enumerate(KINDS)}
    deletes.sort(key=lambda c: -order[c['kind']])
    return {'result': {'changes': changes + deletes, 'not_in_file': not_in_file}, 'wanted': wanted, 'have': have}


def _delete_notes(kind, name):
    if kind == 'connections':
        users = sorted(q for q, _, data, _ in store.latest_versions() if data.get('connection_name') == name)
        if users:
            return [f"saved queries still use it: {', '.join(users)} - they stop working"]
    return []


def _change(kind, name, before, after, prune_items=False):
    notes = []
    if kind == 'queries':
        stored, draft = before if before is not None else (None, None)
        if draft is not None:
            notes.append(f'has a newer draft, version {draft} - the file\'s definition is published as a version '
                         'above it')
        if before is not None and stored is None:
            return {'kind': kind, 'name': name, 'action': 'update', 'notes': notes + ['has no published version'],
                    'fields': _changes({}, after, ignore=_not_given(after))}
        before = stored
        ignore = _not_given(after)
    elif kind == 'webhooks':
        ignore = () if 'secret' in after else ('secret',)  # left out: the server's own stays
        if before is None and 'secret' not in after:
            notes.append('its secret is made by the server: rotate it (POST /api/v1/webhooks/{name}/rotate) to see it, '
                         'or give one as a ${VAR}')
    elif kind == 'api_keys':
        fields = _key_fields(after)
        if before is None:
            return {'kind': kind, 'name': name, 'action': 'create', 'notes': notes,
                    'fields': {**_changes({}, fields), 'secret': {'from': None, 'to': CHANGED}}}
        found = _changes(_key_fields(before), fields)
        if after['secret_sha256'] is not None and after['secret_sha256'] != before['secret_sha256']:
            found['secret'] = {'from': CHANGED, 'to': CHANGED}
            notes.append(f'a new secret: the old one keeps working for {apikeys.DEFAULT_GRACE_MINUTES} minutes, as a '
                         'rotation does')
        return {'kind': kind, 'name': name, 'action': 'update', 'fields': found, 'notes': notes} if found else None
    else:
        ignore = ()
    if kind == 'descriptions':
        before = {_label(*k): v for k, v in (before or {}).items()}
        after = {_label(*k): v for k, v in after.items()}
        found = {label: {'from': before.get(label), 'to': text} for label, text in sorted(after.items())
                 if before.get(label) != text}
        if prune_items:  # the file lists this connection's descriptions in full: the rest go
            found.update({label: {'from': text, 'to': None} for label, text in sorted(before.items())
                          if label not in after})
        if not found:
            return None
        return {'kind': kind, 'name': name, 'action': 'update' if before else 'create', 'fields': found,
                'notes': notes}
    if before is None:
        found = _changes({}, after, ignore=ignore)
        return {'kind': kind, 'name': name, 'action': 'create', 'notes': notes,
                'fields': _without_secrets(found) if kind == 'connections' else found}
    found = _changes(before, after, ignore=ignore)
    if not found:
        return None
    if kind == 'connections':
        found = _without_secrets(found)
    if found.get('password', {}).get('from') == SECRET and _env_ref(found['password']['to']):
        notes.append(f"the password moves out of the store: set {found['password']['to'][2:-1]} where the server "
                     'runs first')
    if kind == 'queries':
        definition = sorted(set(found) - {'collection'})
        notes.insert(0, 'a new version, published' if definition else 'moved to another collection')
    return {'kind': kind, 'name': name, 'action': 'update', 'fields': found, 'notes': notes}


def _label(table, column):
    return (table or '(connection)') + (f'.{column}' if column else '')


def _unlabel(label):
    table, _, column = label.partition('.')
    return (None if table == '(connection)' else table), (column or None)


def _shown(value):
    if value is None:
        return '(none)'
    if value in (SECRET, CHANGED):
        return value
    return json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)


def _long(value):
    return isinstance(value, str) and ('\n' in value or len(value) > 60)


def render(result):
    """The diff as a reviewer reads it: + for created, ~ for changed, - for deleted, each field's old and new value -
    long text as a line diff."""
    lines = []
    for change in result['changes']:
        mark = {'create': '+', 'update': '~', 'delete': '-'}[change['action']]
        lines.append(f"{mark} {change['kind']}[{change['name']}]")
        for note in change['notes']:
            lines.append(f'    ({note})')
        for field, values in change['fields'].items():
            old, new = values['from'], values['to']
            if change['action'] == 'create':
                if new in (None, [], {}, False, ''):
                    continue  # the default: nothing to review
                if _long(new):
                    lines.append(f'    {field}:')
                    lines += [f'      {line}' for line in new.splitlines()]
                else:
                    lines.append(f'    {field}: {_shown(new)}')
            elif _long(old) or _long(new):
                lines.append(f'    {field}:')
                for line in difflib.unified_diff((old or '').splitlines(), (new or '').splitlines(), lineterm='',
                                                 n=2):
                    if not line.startswith(('---', '+++')):
                        lines.append(f'      {line}')
            else:
                lines.append(f'    {field}: {_shown(old)} -> {_shown(new)}')
    counts = {action: sum(1 for c in result['changes'] if c['action'] == action)
              for action in ('create', 'update', 'delete')}
    if result['not_in_file']:
        lines.append('')
        lines.append('On the server but not in the file - applying leaves them alone:')
        for item in result['not_in_file']:
            lines.append(f"    {item['kind']}[{item['name']}]")
    if lines:
        lines.append('')
    if result['changes']:
        lines.append(f"{counts['create']} to create, {counts['update']} to change"
                     + (f", {counts['delete']} to delete." if counts['delete'] else '.'))
    else:
        lines.append('No changes: the server matches the file.')
    return '\n'.join(lines)


# --------------------------------------------------------------------------------------
# Applying a file
# --------------------------------------------------------------------------------------

def file_hash(doc):
    """The SHA-256 of a document, as its canonical JSON - what the audit log and the managed marks name it by."""
    canonical = json.dumps(doc, sort_keys=True, separators=(',', ':'), ensure_ascii=False, default=str)
    return hashlib.sha256(canonical.encode()).hexdigest()


def apply(doc, prune=False, actor='cli', once=False):
    """Make the store match `doc`, all or nothing, and return what changed (diff()'s shape) with `applied`.

    Everything happens in one transaction, holding the store's write lock: the file is checked and compared against
    the store as it is then, every change is made through the functions the API uses - each audited, `via: config`
    - and the objects the file names are marked managed. Any problem, at any step, rolls all of it back; the error
    names the object. One `config_applied` entry, by `actor`, records the file's hash and the counts. A file that
    changes nothing writes nothing.

    With `once` - QUERYAPIGATE_CONFIG_FILE at startup - a file already applied, by this instance or another, is left
    alone (`already_applied`): several instances starting together apply it once, and a change made since in the
    Console isn't undone at every restart. All of it in the file's workspace (workspace_of())."""
    with _in_its_workspace(doc):
        return _apply(doc, prune, actor, once)


def _apply(doc, prune, actor, once):
    digest = file_hash(doc)
    with db.transaction() as conn:
        seen = conn.execute('SELECT 1 FROM config_applied WHERE file_hash = ?', (digest,)).fetchone() is not None
        if once and seen:
            return {'changes': [], 'not_in_file': [], 'applied': False, 'already_applied': True, 'file_sha256': digest}
        if not seen:
            conn.execute('INSERT INTO config_applied (file_hash, applied_at, actor) VALUES (?, ?, ?)',
                         (digest, store.now(), actor))
        plan = _plan(desired(doc), prune)
        result, wanted, have = plan['result'], plan['wanted'], plan['have']
        entries = {kind: _objects(doc, kind, _Problems()) for kind in wanted if kind != 'descriptions'}
        managed = _managed()
        unmarked = [(kind, name) for kind in wanted for name in wanted[kind] if (kind, name) not in managed]
        if not result['changes'] and not unmarked:
            return {**result, 'applied': False, 'file_sha256': digest}
        with store.audit_via('config'):
            for change in result['changes']:
                kind, name = change['kind'], change['name']
                try:
                    _APPLY[kind](change, entries.get(kind, {}).get(name), wanted[kind].get(name),
                                 have[kind].get(name), actor, digest)
                except ApiError as error:
                    raise ConfigInvalid([f'{kind}[{name}]: {error.message}']) from None
        conn = db.connection()
        timestamp = store.now()
        for change in result['changes']:
            if change['action'] == 'delete':
                conn.execute('DELETE FROM config_managed WHERE workspace = ? AND kind = ? AND name = ?',
                             (scope.current(), change['kind'], change['name']))
        for kind in wanted:
            for name in wanted[kind]:
                conn.execute('INSERT INTO config_managed (workspace, kind, name, applied_at, file_hash) '
                             'VALUES (?, ?, ?, ?, ?) '
                             'ON CONFLICT(workspace, kind, name) DO UPDATE SET applied_at = excluded.applied_at, '
                             'file_hash = excluded.file_hash', (scope.current(), kind, name, timestamp, digest))
        counts = {action: sum(1 for c in result['changes'] if c['action'] == action)
                  for action in ('create', 'update', 'delete')}
        store.record_audit(actor, 'config_applied', digest[:12], {
            'file_sha256': digest, 'created': counts['create'], 'changed': counts['update'],
            'deleted': counts['delete'], 'newly_managed': len(unmarked), 'pruned': prune})
    return {**result, 'applied': True, 'file_sha256': digest}


def _cleared(after, before, keep=()):
    """An update's body: every field the file sets, and None for each it no longer has - which the API removes."""
    return {**after, **{k: None for k in (before or {}) if k not in after and k not in keep}}


def _apply_connection(change, entry, after, before, actor, digest):
    from .services import connections
    if change['action'] == 'create':
        connections.create(entry, actor)
    elif change['action'] == 'update':
        body = _cleared(after, before, keep=('db', 'active'))
        if body.get('password') == SECRET:
            del body['password']
        connections.update(change['name'], body, actor)
    else:
        connections.delete(change['name'], f'removed by configuration file {digest[:12]}', actor)


def _apply_destination(change, entry, after, before, actor, digest):
    from .services import destinations as destination_service
    if change['action'] == 'create':
        destination_service.create(entry, actor)
    elif change['action'] == 'update':
        body = _cleared(after, before, keep=('storage',))
        if body.get('password') == SECRET:
            del body['password']
        destination_service.update(change['name'], body, actor)
    else:
        destination_service.delete(change['name'], actor, used_by=exports.using_destination(change['name']))


def _apply_query(change, entry, after, before, actor, digest):
    from . import collection_admin
    name = change['name']
    if change['action'] == 'delete':
        store.delete_saved(name)
        store.record_audit(actor, 'delete_query', name, None)
        return
    body = {k: v for k, v in entry.items() if k != 'collection'}
    if change['action'] == 'create':
        query_service.create({**body, 'collection': after['collection'], 'publish': True}, actor, describe=False)
        return
    if set(change['fields']) - {'collection'}:
        query_service.add_version(name, {**{k: v for k, v in body.items() if k != 'name'}, 'publish': True}, actor,
                                  keep=_KEPT_UNLESS_GIVEN, describe=False)
    stored = store.read_collection(store.load_versions(name, with_history=False))
    if after['collection'] != stored:
        access_change = collection_admin.access_change(stored, after['collection'])
        previous = store.set_collection(name, after['collection'])
        store.record_audit(actor, 'move_query', name, {
            'collection': {'from': previous, 'to': after['collection']},
            **collection_admin.audited_access(access_change)})


def _apply_role(change, entry, after, before, actor, digest):
    if change['action'] == 'create':
        access.create_role(entry, actor)
    elif change['action'] == 'update':
        access.update_role(change['name'], after, actor)
    else:
        access.delete_role(change['name'], actor)


def _apply_key(change, entry, after, before, actor, digest):
    name = change['name']
    if change['action'] == 'delete':
        access.delete_key(name, actor)
        return
    if change['action'] == 'create':
        body = {'name': name, 'expires_at': after['expires_at']}
        body.update({'role': after['role']} if after['role'] else after['grants'])
        access.create_key(body, actor)  # with a random secret, replaced at once: it never works
        apikeys.set_secret_hash(name, after['secret_sha256'], grace_minutes=0)
        if not after['active']:
            access.update_key(name, {'active': False}, actor)
        store.record_audit(actor, 'set_key_secret', name, {'grace_minutes': 0})
        return
    fields = set(change['fields']) - {'secret'}
    if fields:
        access.update_key(name, {**after['grants'], 'active': after['active'], 'expires_at': after['expires_at']},
                          actor)
    if 'secret' in change['fields']:
        until = apikeys.set_secret_hash(name, after['secret_sha256'])
        store.record_audit(actor, 'set_key_secret', name, {'grace_minutes': apikeys.DEFAULT_GRACE_MINUTES,
                                                           'previous_expires_at': until})


def _apply_descriptions(change, entry, after, before, actor, digest):
    from .services import descriptions as description_service
    if change['action'] == 'delete':
        fields = {label: None for label in (_label(*k) for k in before)}
    else:
        fields = {label: values['to'] for label, values in change['fields'].items()}
    items = [{'table': table, 'column': column, 'description': text}
             for (table, column), text in ((_unlabel(label), text) for label, text in fields.items())]
    description_service.update(change['name'], {'items': items}, actor)


def _apply_webhook(change, entry, after, before, actor, digest):
    from .services import webhooks as webhook_service
    name = change['name']
    if change['action'] == 'delete':
        webhook_service.delete(name, actor)
        return
    fields = {k: v for k, v in after.items() if k != 'secret'}
    if change['action'] == 'create':
        webhook_service.create({'name': name, **fields}, actor, secret=after.get('secret'))
        return
    body = _cleared(fields, {k: v for k, v in (before or {}).items() if k != 'secret'}, keep=('active',))
    if set(change['fields']) - {'secret'}:
        webhook_service.update(name, body, actor)
    if 'secret' in change['fields']:
        webhooks.set_secret(name, after['secret'])
        store.record_audit(actor, 'set_webhook_secret', name, {'secret': after['secret']})


def _apply_export(change, entry, after, before, actor, digest):
    from .services import exports as export_service
    if change['action'] == 'create':
        export_service.create(entry, actor)
    elif change['action'] == 'update':
        export_service.update(change['name'], _cleared(after, before), actor)
    else:
        export_service.delete(change['name'], actor)


# --------------------------------------------------------------------------------------
# QUERYAPIGATE_CONFIG_LOCKED: what a file manages changes only through a file
# --------------------------------------------------------------------------------------

# The /api/v1 operations that change one named object, by the kind they change. Creating isn't here: what doesn't
# exist yet isn't managed. Running an export is: it changes nothing a file describes.
_CHANGES = {
    'connections': ('update_connection', 'delete_connection'),
    'descriptions': ('update_descriptions', 'import_descriptions'),
    'queries': ('update_query', 'delete_query', 'add_version', 'update_version', 'delete_version', 'publish',
                'unpublish'),
    'api_keys': ('update_api_key', 'delete_api_key', 'rotate_api_key', 'end_previous_secret'),
    'roles': ('update_role', 'delete_role'),
    'destinations': ('update_destination', 'delete_destination'),
    'exports': ('update_export', 'delete_export'),
    'webhooks': ('update_webhook', 'delete_webhook', 'rotate_webhook', 'end_webhook_previous_secret'),
}
_KIND_OF = {f'v1.{operation}': kind for kind, operations in _CHANGES.items() for operation in operations}


def managed_listing():
    """What GET /api/v1/config/managed answers: whether the lock is on, and every managed object."""
    from . import config
    rows = db.connection().execute(
        'SELECT kind, name, applied_at, file_hash FROM config_managed WHERE workspace = ? ORDER BY kind, name',
        (scope.current(),)).fetchall()
    return {'locked': config.config_locked(),
            'items': [{'kind': r[0], 'name': r[1], 'applied_at': r[2], 'file_sha256': r[3]} for r in rows]}


def refuse_if_locked(endpoint, view_args, body=None):
    """409 config_managed when QUERYAPIGATE_CONFIG_LOCKED is on and this request would change what a file manages - a
    managed object, or a collection a managed query is in or a managed key or role is granted (renaming it moves
    both). An export's watermark alone is no file's: moving it stays allowed."""
    from . import config
    if not config.config_locked():
        return
    name = (view_args or {}).get('name')
    if endpoint == 'v1.update_export' and isinstance(body, dict) and set(body) == {'watermark'}:
        return
    if endpoint == 'v1.rename_collection':
        managed = _managed()
        touched = [('queries', q) for q in store.collection_members().get(name, [])]
        grants = apikeys.collection_grants().get(name, {})
        touched += [('api_keys', k) for k in grants.get('keys', [])] + [('roles', r) for r in grants.get('roles', [])]
        held = [f'{kind}[{n}]' for kind, n in touched if (kind, n) in managed]
        if held:
            raise ApiError(f"Collection '{name}' holds what a configuration file manages ({', '.join(held)}) - rename "
                           'it in the file (QUERYAPIGATE_CONFIG_LOCKED)', 409, code='config_managed')
        return
    kind = _KIND_OF.get(endpoint)
    if kind is None or name is None:
        return
    if (kind, name) in _managed():
        raise ApiError(f'{kind}[{name}] is managed by a configuration file - change it there; this server takes '
                       'changes to it only from a file (QUERYAPIGATE_CONFIG_LOCKED)', 409, code='config_managed')


_DELETES = {'v1.delete_connection': 'connections', 'v1.delete_query': 'queries', 'v1.delete_version': 'queries',
            'v1.delete_api_key': 'api_keys', 'v1.delete_role': 'roles', 'v1.delete_destination': 'destinations',
            'v1.delete_export': 'exports', 'v1.delete_webhook': 'webhooks'}


def forget_deleted(endpoint, view_args):
    """After the API deleted something: no file manages it any more. Left marked, a later one of the same name made in
    the Console would be pruned as if a file had made it."""
    kind, name = _DELETES.get(endpoint), (view_args or {}).get('name')
    if kind is None or name is None or (kind == 'queries' and store.saved_query_exists(name)):
        return  # a version deleted, and the query still there
    db.connection().execute('DELETE FROM config_managed WHERE workspace = ? AND kind = ? AND name = ?',
                            (scope.current(), kind, name))


_APPLY = {'connections': _apply_connection, 'destinations': _apply_destination, 'queries': _apply_query,
          'roles': _apply_role, 'api_keys': _apply_key, 'descriptions': _apply_descriptions,
          'exports': _apply_export, 'webhooks': _apply_webhook}


# --------------------------------------------------------------------------------------
# The store, as a file
# --------------------------------------------------------------------------------------

def _variable(*parts):
    return 'QAG_' + _VAR_UNSAFE_RE.sub('_', '_'.join(parts).upper()).strip('_')


def _secret(value, owner, variable, variables):
    """A stored password as the file holds it: a ${VAR} reference as it is; a value, as a reference to a variable
    named for it, which the export lists - a value never leaves the store."""
    if value in (None, '') or _env_ref(value):
        return value
    variables.append({'name': variable, 'for': owner,
                      'stored': 'encrypted' if store._is_encrypted(value) else 'as plain text'})
    return '${' + variable + '}'


def _without_secret(field, value, connection, variables):
    """A connection's field or option as the file holds it: a secret in it - a JDBC URL's password - becomes a reference
    too, as _secret() makes one of a password. Only in text: a reference inside a list or an object isn't expanded."""
    if not isinstance(value, str) or field in ('name', 'db', 'password'):
        return value
    made = []

    def reference(secret):
        made.append(secret)
        number = (str(len(made)),) if len(made) > 1 else ()
        return _secret(secret, f'connection {connection}', _variable(connection, field, *number), variables)

    return connsecrets.mask(field, value, reference)


def _without_defaults(grants):
    """A grant as written in a file: every field left at the API's default dropped - but `connections`, whose
    default is every connection, always kept."""
    return {k: v for k, v in grants.items() if k == 'connections' or v not in (None, [], False)}


def _parameter(spec):
    rule = query_service.parameter_rule(spec)
    if rule.get('required') is True:
        del rule['required']
    if rule.get('type') is None:
        del rule['type']
    for key, default in (('min_items', 1), ('max_items', param_rules.MAX_LIST_ITEMS)):
        if rule.get(key) == default:
            del rule[key]
    return rule['type'] if set(rule) == {'type'} else rule


def _query_entry(name, content):
    version = store.read_published(content)
    data = content[str(version)]
    shape = query_service.to_version(content, version, data)
    entry = {'name': name}
    if store.read_collection(content) is not None:
        entry['collection'] = store.read_collection(content)
    for field in ('connection_name', 'description', 'author', 'tags'):
        if shape.get(field) not in (None, '', []):
            entry[field] = shape[field]
    if shape['query_type'] == 'mongo':
        entry['query_type'] = 'mongo'
        entry.update(shape['mongo'])
    elif shape['steps']:  # ADR 0040
        entry['steps'] = shape['steps']
        if data.get('result'):
            entry['result'] = data['result']
    else:
        entry['sql'] = shape['sql']
    if data.get('query_parameters'):
        entry['parameters'] = {param: _parameter(spec) for param, spec in data['query_parameters'].items()}
    for field in ('cache_ttl', 'columns', 'column_types', 'agent_writes', 'max_affected_rows', 'mask', 'keyset',
                  *query_service.QUERY_LIMIT_FIELDS, *query_service.LIFECYCLE_FIELDS):
        if shape.get(field) not in (None, {}, []):
            entry[field] = shape[field]
    if shape['mcp'] is False:
        entry['mcp'] = False
    if shape.get('record_parameters'):
        entry['record_parameters'] = True
    return entry


def export(kinds=KINDS, examples=False):
    """The store as a configuration file: (document, variables, skipped). `variables` lists every ${VAR} the file
    names for a password the store held as a value - set each where the server runs before applying the file
    elsewhere. `skipped` names the saved queries with no published version, which a file can't describe."""
    unknown = sorted(set(kinds) - set(KINDS))
    if unknown:
        raise ApiError(f"Unknown kind(s): {', '.join(unknown)} (known: {', '.join(KINDS)})", code='invalid_config')
    doc = {'format': FORMAT, 'format_version': FORMAT_VERSION}
    if scope.current() != db.DEFAULT_WORKSPACE:  # the workspace it was exported from, and is applied to
        doc['workspace'] = scope.current()
    variables, skipped = [], []
    if 'connections' in kinds:
        doc['connections'] = []
        for name, details in sorted(store.read_connections().items()):
            if details.get('example') is True and not examples:
                continue
            entry = {'name': name, 'db': details['db'], 'active': details['active']}
            for field in ('host', 'port', 'user', 'password', 'database'):
                if details.get(field) not in (None, ''):
                    entry[field] = details[field]
            if 'password' in entry:
                entry['password'] = _secret(entry['password'], f'connection {name}', _variable(name, 'password'),
                                            variables)
            from .services import connections
            entry.update({k: details[k] for k in connections.TOP_FIELDS if k not in entry and k in details
                          and k != 'password'})
            options = {k: v for k, v in sorted(details.items())
                       if k not in (*entry, *connections.TOP_FIELDS, 'created_at', 'updated_at', 'example')}
            for fields in (entry, options):
                fields.update({k: _without_secret(k, v, name, variables) for k, v in fields.items()})
            if options:
                entry['options'] = options
            doc['connections'].append(entry)
    if 'destinations' in kinds:
        doc['destinations'] = []
        for destination in destinations.list_all():
            entry = {'name': destination['name'],
                     **{k: destination[k] for k in destinations.FIELDS if destination.get(k) is not None}}
            if 'password' in entry:
                entry['password'] = _secret(entry['password'], f"destination {entry['name']}",
                                            _variable('destination', entry['name'], 'password'), variables)
            doc['destinations'].append(entry)
    roles = apikeys.list_roles()
    if 'roles' in kinds:
        doc['roles'] = [{'name': name, **_without_defaults(access.role_fields(entry))}
                        for name, entry in sorted(roles.items()) if examples or entry.get('example') is not True]
    if 'queries' in kinds:
        doc['queries'] = []
        for name, content in store.iter_saved():
            if store.read_example(content) and not examples:
                continue
            if store.read_published(content) is None:
                skipped.append(name)
                continue
            doc['queries'].append(_query_entry(name, content))
    if 'api_keys' in kinds:
        doc['api_keys'] = []
        hashes = apikeys.secret_hashes()
        for name, entry in sorted(apikeys.list_keys().items()):
            if entry.get('example') is True and not examples:
                continue
            grants = access._grants(entry)
            role = entry.get('created_from_role')
            out = {'name': name}
            if role in roles and access._grants(roles[role]) == grants:
                out['role'] = role  # still exactly the role's grants: say so, and it follows the role from now on
            else:
                out.update(_without_defaults(grants))
            if entry.get('active') is False:
                out['active'] = False
            if entry.get('expires_at'):
                out['expires_at'] = entry['expires_at']
            out['secret_sha256'] = hashes[name]
            doc['api_keys'].append(out)
    if 'descriptions' in kinds:
        doc['descriptions'] = {}
        for name in sorted(store.read_connections()):
            items = [{'table': item['table'], **({'column': item['column']} if item['column'] else {}),
                      'description': item['description']} for item in descriptions.list_for(name)]
            if items:
                doc['descriptions'][name] = items
    if 'exports' in kinds:
        doc['exports'] = [{'name': e['name'], **_export_from_store(e)} for e in exports.list_all()]
    if 'webhooks' in kinds:
        doc['webhooks'] = []
        for name, details in webhooks.stored_all():
            entry = {'name': name, **{k: v for k, v in _webhook_from_store(details).items() if k != 'secret'}}
            if not entry['filters']:
                del entry['filters']
            if entry['active']:
                del entry['active']
            entry['secret'] = _secret(details.get('secret'), f'webhook {name}', _variable('webhook', name, 'secret'),
                                      variables)
            doc['webhooks'].append(entry)
    return doc, variables, skipped


class _Dumper(yaml.SafeDumper):
    """YAML a person reads in a review: SQL and other text over several lines as a block, keys in the order given."""


def _text(dumper, value):
    style = '|' if '\n' in value else None
    return dumper.represent_scalar('tag:yaml.org,2002:str', value, style=style)


_Dumper.add_representer(str, _text)


def dump(doc, variables=()):
    """The document as YAML, with the variables it names listed in a comment at the top."""
    header = [f'# QueryAPIGate configuration ({FORMAT} {FORMAT_VERSION}) - see ADR 0014.']
    if variables:
        header.append('# Set these where the server runs - passwords the store held as values, never written here:')
        header += [f"#   {v['name']}: {v['for']} (stored {v['stored']})" for v in variables]
    body = yaml.dump(doc, Dumper=_Dumper, sort_keys=False, allow_unicode=True, width=120, default_flow_style=False)
    return '\n'.join(header) + '\n' + body
